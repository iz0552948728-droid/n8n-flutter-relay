// Этап 2: копия справочников 1С (23.12.2026). Формат — записка «Задачи для Яры», раздел 2.
//
// POST /1c/sync {object, mode, sync_id, part, last, rows, removed}
//   mode full    — полная выгрузка: sync_id один на все порции, part с нуля, last у последней.
//                  После last шлюз убирает из копии всё, чего в этой выгрузке не было.
//   mode changes — изменения из «ОчередьВыгрузки»: rows и removed (id удалённых физически).
// Ответ 200 {accepted, removed, next_seq}; 400 bad_sync — порция не по порядку или чужой
// sync_id (начать полную заново с part 0); 413 — тело больше 1 МБ.
//
// Строки ложатся как есть в "1c_catalog", рабочие таблицы обновляет "1c_sync_apply" (008_sync.sql).
// hello: модуль присылает checks [{object, count, hash}], шлюз отвечает sync [{object, mode: 'full'}].
const { HttpError, err } = require('./http');

// Порядок важен: шлюз просит выгрузки в нём, модуль выгружает по очереди.
const OBJECTS = ['counterparties', 'contracts', 'bank_accounts', 'chart', 'orgs', 'nomenclature', 'employees', 'individuals'];
const ORG_BOUND = new Set(['contracts', 'bank_accounts', 'employees']);
const ROWS_MAX = 1000;
const STALE_FULL_MIN = 30;   // полная выгрузка без порций дольше — считаем брошенной и просим заново

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMPTY_REF = '00000000-0000-0000-0000-000000000000';

// Ссылка 1С: {id, name, code} или строка GUID. Пустая — null.
function refId(v) {
  const s = String(v && typeof v === 'object' ? v.id || '' : v || '').trim().toLowerCase();
  return GUID.test(s) && s !== EMPTY_REF ? s : null;
}

function flag(v) {
  return v === true || v === 1 || /^(true|да|1)$/i.test(String(v == null ? '' : v).trim());
}

function badSync(message) {
  return new HttpError(400, { error: 'bad_sync', message });
}

// Строки порции → записи для "1c_catalog". Ошибка в строке — 400 с её номером.
function parseRows(object, rows) {
  const byId = new Map();
  rows.forEach((row, i) => {
    if (!row || typeof row !== 'object' || Array.isArray(row)) throw err.badRequest(`rows[${i}]: не объект`);
    const id = refId(row['Ссылка']);
    if (!id) throw err.badRequest(`rows[${i}]: нет Ссылка`);
    const version = String(row['ВерсияДанных'] == null ? '' : row['ВерсияДанных']).trim();
    if (!version) throw err.badRequest(`rows[${i}]: нет ВерсияДанных`);
    byId.set(id, {
      id_1c: id,
      version: version.slice(0, 200),
      deleted: flag(row['ПометкаУдаления']),
      org_ref: ORG_BOUND.has(object) ? refId(row['Организация']) : null,
      data: row,
    });
  });
  return [...byId.values()];
}

function parseRemoved(removed) {
  if (removed == null) return [];
  if (!Array.isArray(removed)) throw err.badRequest('removed must be an array');
  if (removed.length > ROWS_MAX) throw err.badRequest(`removed: не больше ${ROWS_MAX}`);
  const out = new Set();
  removed.forEach((v, i) => {
    const id = refId(v);
    if (!id) throw err.badRequest(`removed[${i}]: не GUID`);
    out.add(id);
  });
  return [...out];
}

async function upsertRows(c, baseId, object, rows, mark) {
  if (!rows.length) return;
  await c.query(
    `INSERT INTO "1c_catalog" (base_id, object, id_1c, version, deleted, org_ref, data, full_mark, updated_at)
     SELECT $1, $2, x.id_1c, x.version, x.deleted, x.org_ref, x.data, $4, now()
       FROM jsonb_to_recordset($3::jsonb) AS x(id_1c uuid, version text, deleted boolean, org_ref uuid, data jsonb)
     ON CONFLICT (base_id, object, id_1c) DO UPDATE SET
       version = EXCLUDED.version, deleted = EXCLUDED.deleted, org_ref = EXCLUDED.org_ref,
       data = EXCLUDED.data, full_mark = EXCLUDED.full_mark, updated_at = now()`,
    [baseId, object, JSON.stringify(rows), mark]);
}

// Одна порция. Всё в одной транзакции: копия, рабочие таблицы и состояние выгрузки.
async function acceptPart(db, baseId, body) {
  const object = String(body.object || '').trim();
  if (!OBJECTS.includes(object)) throw err.badRequest(`object: один из ${OBJECTS.join(', ')}`);
  const mode = String(body.mode || '').trim();
  if (mode !== 'full' && mode !== 'changes') throw err.badRequest('mode must be full or changes');
  if (!Array.isArray(body.rows || [])) throw err.badRequest('rows must be an array');
  const rawRows = body.rows || [];
  if (rawRows.length > ROWS_MAX) throw new HttpError(413, { error: 'too_many_rows', max_rows: ROWS_MAX });
  const rows = parseRows(object, rawRows);
  const ids = rows.map(r => r.id_1c);

  return db.tx(async (c) => {
    await c.query(
      `INSERT INTO "1c_sync_state" (base_id, org_id, object) VALUES ($1, 0, $2) ON CONFLICT DO NOTHING`,
      [baseId, object]);
    const st = (await c.query(
      `SELECT full_sync_id, full_next_part FROM "1c_sync_state"
        WHERE base_id = $1 AND org_id = 0 AND object = $2 FOR UPDATE`, [baseId, object])).rows[0];

    if (mode === 'changes') {
      const removed = parseRemoved(body.removed);
      // Идёт полная выгрузка: изменённая строка должна пережить её конец.
      await upsertRows(c, baseId, object, rows, st.full_sync_id || null);
      if (removed.length) {
        await c.query(`DELETE FROM "1c_catalog" WHERE base_id = $1 AND object = $2 AND id_1c = ANY($3::uuid[])`,
          [baseId, object, removed]);
      }
      await c.query(`SELECT "1c_sync_apply"($1, $2, $3::uuid[], $4::uuid[])`, [baseId, object, ids, removed]);
      await c.query(
        `UPDATE "1c_sync_state" SET last_change = now() WHERE base_id = $1 AND org_id = 0 AND object = $2`,
        [baseId, object]);
      return { accepted: rows.length, removed: removed.length };
    }

    const syncId = String(body.sync_id || '').trim().toLowerCase();
    if (!GUID.test(syncId)) throw badSync('sync_id must be a GUID');
    const part = Number(body.part);
    if (!Number.isInteger(part) || part < 0) throw badSync('part must be an integer from 0');
    if (body.removed != null && (!Array.isArray(body.removed) || body.removed.length)) {
      throw err.badRequest('removed — только в mode changes');
    }
    let next;
    if (part === 0) {
      next = 1;                                         // новая полная выгрузка (или заново)
    } else if (st.full_sync_id !== syncId) {
      throw badSync('другая полная выгрузка: начните заново с part 0');
    } else if (part === st.full_next_part) {
      next = part + 1;
    } else if (part === st.full_next_part - 1) {
      next = st.full_next_part;                         // повтор порции, ответ на которую потерялся
    } else {
      throw badSync(`ждём part ${st.full_next_part}`);
    }

    await upsertRows(c, baseId, object, rows, syncId);
    await c.query(`SELECT "1c_sync_apply"($1, $2, $3::uuid[], '{}'::uuid[])`, [baseId, object, ids]);

    if (body.last === true) {
      const gone = (await c.query(
        `DELETE FROM "1c_catalog" WHERE base_id = $1 AND object = $2 AND full_mark IS DISTINCT FROM $3
         RETURNING id_1c`, [baseId, object, syncId])).rows.map(r => r.id_1c);
      if (gone.length) {
        await c.query(`SELECT "1c_sync_apply"($1, $2, '{}'::uuid[], $3::uuid[])`, [baseId, object, gone]);
      }
      await c.query(
        `UPDATE "1c_sync_state" s
            SET full_sync_id = NULL, full_next_part = NULL, full_part_at = now(), full_requested = false,
                last_full = now(), rows_count = k.rows_count, checksum = k.checksum
           FROM "1c_sync_check"($1, $2) k
          WHERE s.base_id = $1 AND s.org_id = 0 AND s.object = $2`, [baseId, object]);
      return { accepted: rows.length, removed: gone.length, done: true };
    }
    await c.query(
      `UPDATE "1c_sync_state" SET full_sync_id = $3, full_next_part = $4, full_part_at = now()
        WHERE base_id = $1 AND org_id = 0 AND object = $2`, [baseId, object, syncId, next]);
    return { accepted: rows.length, removed: 0 };
  });
}

// hello: сверка из checks и список полных выгрузок, о которых просим.
async function helloSync(db, baseId, checks) {
  const list = Array.isArray(checks) ? checks.slice(0, OBJECTS.length * 2) : [];
  for (const ch of list) {
    const object = String((ch && ch.object) || '').trim();
    const count = Number(ch && ch.count);
    const hash = String((ch && ch.hash) || '').trim().toLowerCase();
    if (!OBJECTS.includes(object) || !Number.isInteger(count) || count < 0 || !/^[0-9a-f]{32}$/.test(hash)) continue;
    // Пока идёт полная выгрузка объекта, копия неполная — сверку не засчитываем.
    await db.query(
      `INSERT INTO "1c_sync_state" (base_id, org_id, object) VALUES ($1, 0, $2) ON CONFLICT DO NOTHING`,
      [baseId, object]);
    await db.query(
      `UPDATE "1c_sync_state" s
          SET check_at = now(),
              check_ok = (k.rows_count = $3 AND k.checksum = $4),
              full_requested = s.full_requested OR NOT (k.rows_count = $3 AND k.checksum = $4)
         FROM "1c_sync_check"($1, $2) k
        WHERE s.base_id = $1 AND s.org_id = 0 AND s.object = $2 AND s.full_sync_id IS NULL`,
      [baseId, object, count, hash]);
  }
  const r = await db.query(
    `SELECT o.object
       FROM unnest($2::text[]) WITH ORDINALITY AS o(object, n)
       LEFT JOIN "1c_sync_state" s ON s.base_id = $1 AND s.org_id = 0 AND s.object = o.object
      WHERE (s.base_id IS NULL OR s.last_full IS NULL OR s.full_requested)
        AND (s.full_sync_id IS NULL OR s.full_part_at < now() - make_interval(mins => $3))
      ORDER BY o.n`, [baseId, OBJECTS, STALE_FULL_MIN]);
  return r.rows.map(x => ({ object: x.object, mode: 'full' }));
}

module.exports = { OBJECTS, acceptPart, helloSync, refId };
