// Кто пришёл: ключ базы, установка модуля и счётчик обмена (seq).
// Правила — общий документ, раздел «Отпечаток установки и защита от копий».
const crypto = require('crypto');
const { err, HttpError } = require('./http');

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const FINGERPRINT = /^[0-9a-f]{64}$/;

const sha256 = (s) => crypto.createHash('sha256').update(String(s), 'utf8').digest('hex');
const newKey = () => 'k1_' + crypto.randomBytes(32).toString('base64url');
// Код подключения: 8 знаков без похожих (0/O, 1/I/L), показываем как XXXX-XXXX.
const CODE_ABC = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const newPairCode = () => Array.from({ length: 8 }, () => CODE_ABC[crypto.randomInt(CODE_ABC.length)]).join('');

function cleanDetails(details) {
  if (!details || typeof details !== 'object' || Array.isArray(details)) return null;
  const out = {};
  for (const [k, v] of Object.entries(details).slice(0, 20)) {
    if (v === null || ['string', 'number', 'boolean'].includes(typeof v)) {
      out[String(k).slice(0, 40)] = typeof v === 'string' ? v.slice(0, 300) : v;
    }
  }
  return out;
}

function parseHeaders(headers) {
  const m = /^Bearer\s+(\S+)$/i.exec(String(headers.authorization || ''));
  if (!m) throw err.badKey();
  const guid = String(headers['x-1c-instance'] || '').trim().toLowerCase();
  const fingerprint = String(headers['x-1c-fingerprint'] || '').trim().toLowerCase();
  const seqText = String(headers['x-1c-seq'] ?? '').trim();
  if (!GUID.test(guid)) throw err.badRequest('X-1C-Instance must be a GUID');
  if (!FINGERPRINT.test(fingerprint)) throw err.badRequest('X-1C-Fingerprint must be 64 hex characters');
  if (!/^\d{1,15}$/.test(seqText)) throw err.badRequest('X-1C-Seq must be a non-negative integer');
  return {
    key: m[1],
    guid,
    fingerprint,
    seq: Number(seqText),
    build: String(headers['x-1c-build'] || '').trim().slice(0, 40),
  };
}

// Разбор запроса. Возвращает { base, instance, build }; при отказе бросает HttpError.
// onAlert({ kind, base, instanceId, details }) — уведомить суперадмина.
async function authenticate(db, headers, { details, onAlert }) {
  const h = parseHeaders(headers);
  const bases = await db.query(
    `UPDATE "1c_bases" SET last_seen = now()
      WHERE key_hash = $1
      RETURNING id, title, hosting, transport, state, module_build`,
    [sha256(h.key)],
  );
  const base = bases.rows[0];
  if (!base) throw err.badKey();

  const found = await db.query(
    `SELECT id, status, seq, seq_resync FROM "1c_instances"
      WHERE base_id = $1 AND instance_guid = $2 AND fingerprint = $3`,
    [base.id, h.guid, h.fingerprint],
  );
  const inst = found.rows[0];

  if (inst && inst.status === 'active') {
    // После решения в приложении (переезд, снятая пауза) один раз принимаем счётчик модуля.
    if (inst.seq_resync) {
      const rs = await db.query(
        `UPDATE "1c_instances" SET seq = $2::bigint, seq_resync = false, last_seen = now()
          WHERE id = $1 AND seq_resync
          RETURNING id, seq`,
        [inst.id, h.seq],
      );
      if (rs.rows[0]) return { base, instance: rs.rows[0], build: h.build };
    }
    // Счётчик сходится или отстаёт на шаг (потерялся прошлый ответ).
    const ok = await db.query(
      `UPDATE "1c_instances" SET last_seen = now()
        WHERE id = $1 AND seq IN ($2::bigint, $2::bigint + 1)
        RETURNING id, seq`,
      [inst.id, h.seq],
    );
    if (ok.rows[0]) return { base, instance: ok.rows[0], build: h.build };

    // Две установки в одном месте (копия рядом, восстановление из бэкапа).
    await db.query(
      `UPDATE "1c_bases" SET state = 'paused' WHERE id = $1 AND state = 'active'`, [base.id]);
    onAlert({ kind: 'seq_mismatch', base, instanceId: inst.id,
      details: { expected: inst.seq, got: h.seq } });
    throw err.conflict('seq_mismatch');
  }

  if (inst && inst.status === 'rejected') {
    await db.query(`UPDATE "1c_instances" SET last_seen = now() WHERE id = $1`, [inst.id]);
    throw err.conflict('rejected');
  }

  // Новая установка, переезд или возврат списанной: ждёт решения суперадмина.
  const clean = cleanDetails(details);
  const up = await db.query(
    `INSERT INTO "1c_instances" (base_id, instance_guid, fingerprint, details, status, last_seen)
     VALUES ($1, $2, $3, $4, 'pending', now())
     ON CONFLICT (base_id, instance_guid, fingerprint) DO UPDATE
        SET last_seen = now(),
            details = COALESCE(EXCLUDED.details, "1c_instances".details),
            status = CASE WHEN "1c_instances".status = 'retired' THEN 'pending' ELSE "1c_instances".status END
     RETURNING id, (xmax = 0) AS inserted, status`,
    [base.id, h.guid, h.fingerprint, clean],
  );
  const row = up.rows[0];
  if (row.inserted || (inst && inst.status === 'retired')) {
    onAlert({ kind: 'pending', base, instanceId: row.id, details: clean });
  }
  throw err.conflict('moved_or_copied');
}

// Следующий seq — только в успешном ответе: ошибка счётчик не двигает.
async function issueSeq(db, instanceId) {
  const r = await db.query(
    `UPDATE "1c_instances" SET seq = seq + 1 WHERE id = $1 RETURNING seq`, [instanceId]);
  return r.rows[0].seq;
}

// POST /1c/pair: код из приложения → ключ базы. Установка с кодом сразу действующая:
// код выдал суперадмин, это и есть его решение. Прежняя действующая — списана.
async function pair(db, body) {
  const code = String(body.code || '').replace(/[\s-]/g, '').toUpperCase();
  const guid = String(body.instance_guid || '').trim().toLowerCase();
  const fingerprint = String(body.fingerprint || '').trim().toLowerCase();
  if (!code) throw err.badRequest('code is required');
  if (!GUID.test(guid)) throw err.badRequest('instance_guid must be a GUID');
  if (!FINGERPRINT.test(fingerprint)) throw err.badRequest('fingerprint must be 64 hex characters');

  const key = newKey();
  const result = await db.tx(async (c) => {
    const codes = await c.query(
      `UPDATE "1c_pair_codes" SET used_at = now()
        WHERE code_hash = $1 AND used_at IS NULL AND expires_at > now()
        RETURNING base_id, created_by`,
      [sha256(code)],
    );
    const pc = codes.rows[0];
    if (!pc) return null;
    // Подключение по коду во время переезда и есть его конец: база снова работает.
    await c.query(
      `UPDATE "1c_bases" SET key_hash = $2, last_seen = now(),
              state = CASE WHEN state = 'migrating' THEN 'active' ELSE state END
        WHERE id = $1`,
      [pc.base_id, sha256(key)]);
    await c.query(
      `UPDATE "1c_instances" SET status = 'retired', decided_by = $2, decided_at = now()
        WHERE base_id = $1 AND status IN ('active', 'pending')`,
      [pc.base_id, pc.created_by]);
    const inst = await c.query(
      `INSERT INTO "1c_instances"
              (base_id, instance_guid, fingerprint, details, status, seq, last_seen, decided_by, decided_at)
       VALUES ($1, $2, $3, $4, 'active', 0, now(), $5, now())
       ON CONFLICT (base_id, instance_guid, fingerprint) DO UPDATE
          SET status = 'active', seq = 0, last_seen = now(),
              details = COALESCE(EXCLUDED.details, "1c_instances".details),
              decided_by = EXCLUDED.decided_by, decided_at = now()
       RETURNING id`,
      [pc.base_id, guid, fingerprint, cleanDetails(body.details), pc.created_by]);
    return { baseId: pc.base_id, instanceId: inst.rows[0].id };
  });
  if (!result) throw new HttpError(400, { error: 'bad_code' });
  return { key, next_seq: 0, ...result };
}

module.exports = { authenticate, issueSeq, pair, parseHeaders, sha256, newKey, newPairCode };
