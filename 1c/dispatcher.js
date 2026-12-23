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

const CONTRACTORS_PATH = 'hs/Contractors/Contractors_Loading';
// post_document     — документы (Purchases_Loading), контрагент из cp — см. prepareDocuments;
// create_contractor — контрагент без документа: payload { cp } или сам cp, режим new;
// advance_settle    — погашение авансового отчёта: payload { action: 'advance_settle', … } как есть,
//                     успех — 200 с settled: true или 409 (уже погашен).
// action            — чтение и служебные действия II_Purchases (check, contracts, receipt_contracts,
//                     month_status, close_month, …): payload { action, … } как есть. Задание выполнено,
//                     если 1С ответила кодом ниже 400; смысл ответа разбирает n8n по http_status и answer.
const ENDPOINTS = {
  post_document: 'hs/Purchases/Purchases_Loading',
  create_contractor: CONTRACTORS_PATH,
  advance_settle: 'hs/Purchases/Purchases_Loading',
  action: 'hs/Purchases/Purchases_Loading',
};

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

  // Задание create_contractor: тело Contractors_Loading из cp.
  // → { payload, created } | { fail, created } | { done } (контрагент уже выбран из 1С)
  function prepareContractor(payload) {
    const created = { contractors: [] };
    let cp;
    try { cp = normalizeCp(payload && payload.cp ? payload.cp : payload); } catch (e) {
      if (e instanceof CpError) return { fail: { message: e.message, detail: 'проверка контрагента' }, created };
      throw e;
    }
    if (cp.mode === 'existing') {
      return { done: { ok: true, document_id: cp.id, message: 'Контрагент уже есть в 1С', transport: 'http', created } };
    }
    if (cp.foreign) {
      return { fail: { message: 'Иностранного контрагента база на старой связи не заводит: выберите его из 1С или заведите в 1С вручную',
        detail: 'диспетчер http' }, created };
    }
    return { payload: contractorsLoadingBody(cp), created, cp };
  }

  // Успех задания по виду: у документа и контрагента — по словам 1С, у погашения — по коду и settled.
  function outcome(kind, a, prep) {
    if (kind === 'advance_settle') {
      const b = a.body && typeof a.body === 'object' ? a.body : {};
      const ok = (a.status === 200 && b.settled === true) || a.status === 409;
      const message = ok ? (a.status === 409 ? 'Авансовый отчёт уже погашен' : 'Авансовый отчёт погашен')
        : String(b.message || '').trim() || a.message;
      return { ok, message };
    }
    if (kind === 'action') {
      const b = a.body && typeof a.body === 'object' ? a.body : {};
      const ok = a.status >= 200 && a.status < 400;
      const text = String(b.message ?? b.Message ?? '').trim();
      return { ok, message: ok ? (text || 'Ответ 1С получен') : (text || a.message) };
    }
    if (kind === 'create_contractor') {
      const ok = a.ok && Boolean(a.document_id);
      if (ok && prep.cp) {
        prep.created.contractors.push({ id: a.document_id, inn: prep.cp.inn, kpp: prep.cp.kpp, name: prep.cp.name_full,
          action: /найден/i.test(a.raw) ? 'found' : 'created' });
      }
      return { ok, message: ok ? 'Контрагент записан в 1С' : 'Контрагент не заведён в 1С: ' + a.message };
    }
    return { ok: a.ok, message: a.message };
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
        let prep;
        if (task.kind === 'post_document') prep = await prepareDocuments(publication, task.payload);
        else if (task.kind === 'create_contractor') prep = prepareContractor(task.payload);
        else if (task.kind === 'action' && !(task.payload && typeof task.payload === 'object'
          && !Array.isArray(task.payload) && String(task.payload.action || '').trim())) {
          prep = { fail: { message: 'Задание action без поля action в payload', detail: 'диспетчер http' }, created: null };
        } else prep = { payload: task.payload, created: null };
        if (prep.done) { await finish(task, prep.done); continue; }
        if (prep.unreachable) { await postpone(task, prep.unreachable); break; }
        if (prep.fail) {
          await finish(task, { ok: false, transport: 'http', created: prep.created, ...prep.fail });
          continue;
        }
        const resp = await call(publication, ENDPOINTS[task.kind], prep.payload);
        const a = parse1cAnswer(resp);
        if (a.unreachable) { await postpone(task, a); break; }  // база лежит — остальные подождут
        const o = outcome(task.kind, a, prep);
        await finish(task, {
          created: prep.created,
          ok: o.ok,
          document_id: a.document_id,
          number: a.number,
          posted: task.kind === 'post_document' ? o.ok : undefined,
          message: o.message,
          detail: a.detail,
          transport: 'http',
          answer_raw: a.raw,
          http_status: a.status,   // код и тело ответа 1С — для «Адаптера записи в 1С» в n8n
          answer: a.body,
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
