// Диспетчер http (переходный): задания баз с transport = 'http' выполняет сам relay,
// вызывая HTTP-сервис базы так же, как сейчас узел «Post to 1C» в n8n.
//
// HTTP_1C_URL      — то же, что $vars.SERVER_1C_URL в n8n
// HTTP_1C_USER     — учётка «1C n8n»
// HTTP_1C_PASSWORD
// Без HTTP_1C_URL диспетчер выключен.
//
// Задания одной базы — строго по очереди; разные базы — параллельно.
// Старый сервис флага post не знает и проводит документ сам.
const { takeTasks } = require('./queue');
const { parse1cAnswer } = require('./answer');
const { normalizeCp, contractorsLoadingBody, CpError } = require('./contractor');

const TICK_MS = 5000;
const CALL_TIMEOUT_MS = 60000;
const BACKOFF_MAX_MIN = 30;

const ENDPOINTS = {
  post_document: 'hs/Purchases/Purchases_Loading',
};
const CONTRACTORS_PATH = 'hs/Contractors/Contractors_Loading';

function createDispatcher(db, { url, user, password, onResult, log, fetchImpl = fetch }) {
  const base1c = String(url || '').replace(/\/+$/, '');
  const auth = 'Basic ' + Buffer.from(`${user || ''}:${password || ''}`).toString('base64');
  const busy = new Set();
  let httpBases = new Map();   // base_id → publication
  let timer = null;
  let stopped = false;

  async function call(publication, path, payload) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), CALL_TIMEOUT_MS);
    try {
      const r = await fetchImpl(`${base1c}/${encodeURIComponent(publication)}/${path}`, {
        method: 'POST',
        headers: {
          Authorization: auth,
          'User-Agent': '1C+Enterprise/8.3',
          Accept: '*/*',
          'Content-Type': 'text/plain;charset=UTF-8',
        },
        body: JSON.stringify(payload),
        signal: ctrl.signal,
      });
      return { status: r.status, text: await r.text() };
    } catch (e) {
      return { status: 0, text: '', netError: e.name === 'AbortError' ? 'timeout' : (e.cause && e.cause.code) || e.message };
    } finally {
      clearTimeout(t);
    }
  }

  // 1С не ответила: задание обратно в очередь с паузой 1, 2, 4 … 30 минут.
  // Это не отказ и не попытка: попытки считает только истечение аренды.
  async function postpone(task, answer) {
    const n = Number((task.result && task.result.unreachable) || 0) + 1;
    const minutes = Math.min(BACKOFF_MAX_MIN, 2 ** (n - 1));
    await db.query(
      `UPDATE "1c_tasks"
          SET status = 'new', taken_by = NULL, lease_until = NULL,
              available_at = now() + make_interval(mins => $2::int),
              result = $3
        WHERE id = $1 AND status = 'taken'`,
      [task.id, minutes, { unreachable: n, message: answer.message, detail: answer.detail }],
    );
    log(`dispatcher: base ${task.base_id} task ${task.id}: 1С не ответила (${answer.detail}), повтор через ${minutes} мин`);
  }

  async function finish(task, result) {
    const r = await db.query(
      `UPDATE "1c_tasks"
          SET status = $2, result = $3, done_at = now(), lease_until = NULL
        WHERE id = $1 AND status = 'taken' AND taken_by IS NULL
        RETURNING id, base_id, org_id, kind, result_id, created_by, status`,
      [task.id, result.ok ? 'done' : 'failed', result],
    );
    if (r.rows[0]) onResult(r.rows[0], result);
  }

  // Документы задания перед Purchases_Loading: контрагент из cp → contractorid.
  // Новый контрагент заводится вызовом Contractors_Loading: 1С ищет его по ИНН+КПП,
  // ИНН или наименованию, а не найдя — создаёт. Повтор задания найдёт того же.
  // → { payload, created } | { fail, created } | { unreachable }
  async function prepareDocuments(publication, payload) {
    const docs = Array.isArray(payload) ? payload : [payload];
    const created = { contractors: [] };
    const known = new Map();      // ключ реквизитов → id, если в пакете один контрагент дважды
    const out = [];
    for (const doc of docs) {
      if (!doc || typeof doc !== 'object' || !doc.cp) { out.push(doc); continue; }
      const { cp: rawCp, ...rest } = doc;
      let cp;
      try { cp = normalizeCp(rawCp); } catch (e) {
        if (e instanceof CpError) return { fail: { message: e.message, detail: 'проверка контрагента' }, created };
        throw e;
      }
      if (cp.mode === 'existing') {
        out.push({ ...rest, contractorid: cp.id });
        continue;
      }
      if (cp.foreign) {
        return { fail: { message: 'Иностранного контрагента база на старой связи не заводит: выберите его из 1С или заведите в 1С вручную',
          detail: 'диспетчер http' }, created };
      }
      const key = [cp.inn, cp.kpp, cp.inn ? '' : cp.name_full.toLowerCase()].join('|');
      let id = known.get(key);
      if (!id) {
        const a = parse1cAnswer(await call(publication, CONTRACTORS_PATH, contractorsLoadingBody(cp)));
        if (a.unreachable) return { unreachable: a };
        if (!a.ok || !a.document_id) {
          return { fail: { message: 'Контрагент не заведён в 1С: ' + a.message, detail: a.detail,
            answer_raw: a.raw }, created };
        }
        id = a.document_id;
        known.set(key, id);
        created.contractors.push({ id, inn: cp.inn, kpp: cp.kpp, name: cp.name_full,
          action: /найден/i.test(a.raw) ? 'found' : 'created' });
      }
      out.push({
        ...rest,
        contractorid: id,
        Title_CP: rest.Title_CP || cp.name_full,
        INN_CP: rest.INN_CP || cp.inn,
        KPP_CP: rest.KPP_CP || cp.kpp,
      });
    }
    return { payload: Array.isArray(payload) ? out : out[0], created };
  }

  async function runBase(baseId, publication) {
    if (busy.has(baseId) || stopped) return;
    busy.add(baseId);
    try {
      for (;;) {
        const [task] = await takeTasks(db, { baseId, limit: 1, build: null, takenBy: null });
        if (!task) break;
        task.base_id = baseId;
        if (!ENDPOINTS[task.kind]) {
          await finish(task, { ok: false, transport: 'http',
            message: `Задание вида «${task.kind}» выполняет только модуль 1С`, detail: 'диспетчер http' });
          continue;
        }
        const prep = await prepareDocuments(publication, task.payload);
        if (prep.unreachable) { await postpone(task, prep.unreachable); break; }
        if (prep.fail) {
          await finish(task, { ok: false, transport: 'http', created: prep.created, ...prep.fail });
          continue;
        }
        const resp = await call(publication, ENDPOINTS[task.kind], prep.payload);
        const a = parse1cAnswer(resp);
        if (a.unreachable) { await postpone(task, a); break; }  // база лежит — остальные подождут
        await finish(task, {
          created: prep.created,
          ok: a.ok,
          document_id: a.document_id,
          number: a.number,
          posted: a.ok,
          message: a.message,
          detail: a.detail,
          transport: 'http',
          answer_raw: a.raw,
        });
      }
    } catch (e) {
      log(`dispatcher: base ${baseId}:`, e.message);
    } finally {
      busy.delete(baseId);
    }
  }

  async function tick() {
    try {
      const r = await db.query(
        `SELECT id, publication FROM "1c_bases"
          WHERE transport = 'http' AND state = 'active' AND COALESCE(publication, '') <> ''`);
      httpBases = new Map(r.rows.map(b => [Number(b.id), b.publication]));
      httpBases.forEach((pub, id) => { runBase(id, pub); });
    } catch (e) {
      log('dispatcher tick:', e.message);
    }
  }

  return {
    enabled: Boolean(base1c),
    start() {
      if (!base1c || timer) return;
      stopped = false;
      timer = setInterval(tick, TICK_MS);
      tick();
    },
    stop() { stopped = true; if (timer) clearInterval(timer); timer = null; },
    // NOTIFY по базе: если она на http — не ждать следующего такта.
    wake(baseId) {
      const pub = httpBases.get(Number(baseId));
      if (pub) runBase(Number(baseId), pub);
    },
    isHttpBase: (baseId) => httpBases.has(Number(baseId)),
    busyCount: () => busy.size,
  };
}

module.exports = { createDispatcher, ENDPOINTS };
