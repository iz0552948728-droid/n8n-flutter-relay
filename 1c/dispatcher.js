// Диспетчер http: задания баз с transport = 'http' выполняет сам relay, вызывая HTTP-сервис
// базы (публикацию) так же, как раньше узел «Post to 1C» в n8n. С 009 — и баз hybrid (файловая
// базовая), пока их модуль молчит: база закрыта, а публикация открывает её сама.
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
const { normalizeCp, contractorsLoadingBody, CpError, GUID } = require('./contractor');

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
// payroll           — запись зарплаты (Payroll/Payrolls_Loading): payload — тело как есть (начисление
//                     или отпуск). Выполнено, если код ниже 400; смысл ответа — у n8n.
// read              — чтение HTTP-сервисов зарплаты GET-запросом: payload { path, query }, path — из READ_PATH
//                     (Employees, Payrolls, Payroll, Payroll/<id>). Выполнено, если код ниже 400.
const ENDPOINTS = {
  post_document: 'hs/Purchases/Purchases_Loading',
  create_contractor: CONTRACTORS_PATH,
  advance_settle: 'hs/Purchases/Purchases_Loading',
  action: 'hs/Purchases/Purchases_Loading',
  payroll: 'hs/Payroll/Payrolls_Loading',
  read: 'hs',
};
const READ_PATH = /^(Employees|Payrolls|Payroll)(\/[A-Za-z0-9-]{1,64})?$/;
const READ_KEY = /^[A-Za-z_][A-Za-z0-9_]{0,31}$/;

// post_document из шагов: массив из нескольких документов (поступление и авансовый отчёт) или с действием
// (погашение авансового отчёта). Писатели n8n шлют один документ массивом из одного — это не шаги.
// Все contractorid документа — в шапке и в строках (у авансового отчёта контрагент в Transcript).
function eachContractorRef(value, fn) {
  if (Array.isArray(value)) { value.forEach((v) => eachContractorRef(v, fn)); return; }
  if (!value || typeof value !== 'object') return;
  for (const [k, v] of Object.entries(value)) {
    if (k === 'contractorid' && typeof v === 'string') fn(value, v);
    else if (k !== 'cp' && v && typeof v === 'object') eachContractorRef(v, fn);
  }
}

function isStepsPayload(kind, payload) {
  return kind === 'post_document' && Array.isArray(payload)
    && (payload.length > 1 || payload.some((s) => s && typeof s === 'object' && String(s.action || '').trim()));
}

// Задание read → адрес GET без публикации: hs/<path>?<query>. Неверное — { fail }.
function readTarget(payload) {
  const p = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {};
  const path = String(p.path || '').trim().replace(/^\/+|\/+$/g, '');
  if (!READ_PATH.test(path)) {
    return { fail: { message: `Задание read: путь «${path}» не из разрешённых (Employees, Payrolls, Payroll, Payroll/<id>)`,
      detail: 'диспетчер http' } };
  }
  const q = p.query && typeof p.query === 'object' && !Array.isArray(p.query) ? p.query : {};
  const parts = [];
  for (const [k, v] of Object.entries(q)) {
    if (!READ_KEY.test(k) || (v !== null && typeof v === 'object')) {
      return { fail: { message: `Задание read: параметр «${k}» не подходит`, detail: 'диспетчер http' } };
    }
    if (v === null || v === undefined || v === '') continue;
    parts.push(encodeURIComponent(k) + '=' + encodeURIComponent(String(v)));
  }
  return { path: 'hs/' + path + (parts.length ? '?' + parts.join('&') : '') };
}

function createDispatcher(db, { url, user, password, onResult, log, fetchImpl = fetch, hybridSilentS = 150 }) {
  const base1c = String(url || '').replace(/\/+$/, '');
  const auth = 'Basic ' + Buffer.from(`${user || ''}:${password || ''}`).toString('base64');
  const busy = new Set();
  let httpBases = new Map();   // base_id → publication
  let timer = null;
  let stopped = false;

  // payload === undefined — GET без тела (задание read).
  async function call(publication, path, payload) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), CALL_TIMEOUT_MS);
    const get = payload === undefined;
    try {
      const r = await fetchImpl(`${base1c}/${encodeURIComponent(publication)}/${path}`, {
        method: get ? 'GET' : 'POST',
        headers: {
          Authorization: auth,
          'User-Agent': '1C+Enterprise/8.3',
          Accept: '*/*',
          ...(get ? {} : { 'Content-Type': 'text/plain;charset=UTF-8' }),
        },
        ...(get ? {} : { body: JSON.stringify(payload) }),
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
  // keep — что сохранить до повтора (выполненные шаги задания из шагов).
  async function postpone(task, answer, keep = {}) {
    const n = Number((task.result && task.result.unreachable) || 0) + 1;
    const minutes = Math.min(BACKOFF_MAX_MIN, 2 ** (n - 1));
    await db.query(
      `UPDATE "1c_tasks"
          SET status = 'new', taken_by = NULL, lease_until = NULL,
              available_at = now() + make_interval(mins => $2::int),
              result = $3
        WHERE id = $1 AND status = 'taken'`,
      [task.id, minutes, { unreachable: n, message: answer.message, detail: answer.detail, ...keep }],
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
  // shared — общий учёт на всё задание из шагов: один контрагент в поступлении и авансовом отчёте
  // заводится один раз, а его id из обоих шагов попадают в requested_ids.
  async function prepareDocuments(publication, payload, shared = null) {
    const docs = Array.isArray(payload) ? payload : [payload];
    const state = shared || { created: { contractors: [] }, known: new Map() };
    const { created, known } = state;   // known: ключ реквизитов → запись created, если в пакете один контрагент дважды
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
      let entry = known.get(key);
      if (!entry) {
        const a = parse1cAnswer(await call(publication, CONTRACTORS_PATH, contractorsLoadingBody(cp)));
        if (a.unreachable) return { unreachable: a };
        if (!a.ok || !a.document_id) {
          return { fail: { message: 'Контрагент не заведён в 1С: ' + a.message, detail: a.detail,
            answer_raw: a.raw }, created };
        }
        entry = createdEntry(a, cp);
        known.set(key, entry);
        created.contractors.push(entry);
      } else addRequested(entry, cp.requested_id);
      const id = entry.id;
      out.push({
        ...rest,
        contractorid: id,
        Title_CP: rest.Title_CP || cp.name_full,
        INN_CP: rest.INN_CP || cp.inn,
        KPP_CP: rest.KPP_CP || cp.kpp,
      });
    }
    const ready = structuredClone(out);   // подстановка не трогает payload задания
    await remapContractors(ready, created);
    return { payload: Array.isArray(payload) ? ready : ready[0], created };
  }

  // 29.12.2026: временный id нового контрагента (cp.id, его же n8n ставит в contractorid и в строки
  // авансового отчёта) → настоящий. По http 1С заводит карточку со своим id, поэтому подставляем:
  // из этого задания (created) и из прошлых ("1c_cp_map", 010_cp_apply.sql). Остальные id — как есть.
  async function remapContractors(docs, created) {
    const map = new Map();
    for (const e of created.contractors) {
      for (const r of [e.requested_id, ...(e.requested_ids || [])]) if (r && e.id) map.set(r, String(e.id).toLowerCase());
    }
    const want = new Set();
    eachContractorRef(docs, (_, v) => {
      const id = v.trim().toLowerCase();
      if (GUID.test(id) && !map.has(id)) want.add(id);
    });
    if (want.size) {
      try {
        const r = await db.query(
          `SELECT requested_id::text AS rid, cp_id::text AS id FROM "1c_cp_map" WHERE requested_id = ANY($1::uuid[])`, [[...want]]);
        for (const x of r.rows) map.set(x.rid, x.id);
      } catch (e) {
        if (e.code !== '42P01') throw e;   // таблицы ещё нет (010 не выполнен)
      }
    }
    eachContractorRef(docs, (obj, v) => {
      const id = map.get(v.trim().toLowerCase());
      if (id) obj.contractorid = id;
    });
  }

  // Запись created.contractors в форме модуля b12: requested_id — id, присланный в cp
  // (один контрагент под разными id — все в requested_ids). По http 1С заводит карточку со своим id,
  // поэтому action 'created' здесь не означает, что id и requested_id совпадают.
  function createdEntry(a, cp) {
    const entry = { id: a.document_id, inn: cp.inn, kpp: cp.kpp, name: cp.name_full,
      action: /найден/i.test(a.raw) ? 'found' : 'created' };
    addRequested(entry, cp.requested_id);
    return entry;
  }
  function addRequested(entry, rid) {
    if (!rid) return;
    if (!entry.requested_id) { entry.requested_id = rid; return; }
    const all = entry.requested_ids || [entry.requested_id];
    if (!all.includes(rid)) all.push(rid);
    if (all.length > 1) entry.requested_ids = all;
  }

  // Документ уже был в 1С (b12, записка Яры 28.12): публикация отвечает 409, когда повтор нашёл
  // записанный документ или в выписке часть платежей уже была. Для post_document (и шагов чека)
  // это успех, и проверяется до остальных условий: в теле 409 стоит error: true даже при успехе.
  // У action 409 — отказ (закрытие месяца уже идёт), поэтому только для документов.
  function asDocument(a) {
    if (a.ok || a.status !== 409) return a;
    return { ...a, ok: true, message: 'Документ уже был в 1С' };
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
    if (kind === 'action' || kind === 'payroll' || kind === 'read') {
      const b = a.body && typeof a.body === 'object' ? a.body : {};
      const ok = a.status >= 200 && a.status < 400;
      const text = String(b.message ?? b.Message ?? '').trim();
      return { ok, message: ok ? (text || 'Ответ 1С получен') : (text || a.message) };
    }
    if (kind === 'create_contractor') {
      const ok = a.ok && Boolean(a.document_id);
      if (ok && prep.cp) prep.created.contractors.push(createdEntry(a, prep.cp));
      return { ok, message: ok ? 'Контрагент записан в 1С' : 'Контрагент не заведён в 1С: ' + a.message };
    }
    return { ok: a.ok, message: a.message };
  }

  // Задание из шагов («чек одним заданием», 25.12.2026): post_document, payload — массив по порядку:
  // документы (поступление, авансовый отчёт) и действие { action: 'advance_settle', … }. Модуль (b7+)
  // выполняет шаги одной транзакцией; публикация так не умеет — шаги идут отдельными вызовами по
  // порядку, первый отказ останавливает задание (без отката: так же писала цепочка Paul's 1).
  // 1С не ответила посреди шагов — выполненные сохраняются в result.steps и при повторе пропускаются.
  // → { result } | { unreachable, keep }
  async function runSteps(task, publication) {
    const list = task.payload;
    const before = new Map();
    for (const st of (task.result && Array.isArray(task.result.steps) ? task.result.steps : [])) {
      if (st && st.ok) before.set(Number(st.step), st);
    }
    const steps = [];
    const shared = { created: { contractors: [] }, known: new Map() };
    const { created } = shared;
    const fail = (n, label, message, a, extra = {}) => ({ result: {
      ok: false, transport: 'http', failed_step: n, steps, created,
      message: `Шаг ${n} (${label}): ${message}`,
      detail: (a && a.detail) || extra.detail || '',
      http_status: a ? a.status : undefined, answer: a ? a.body : undefined, answer_raw: a ? a.raw : undefined,
    } });
    for (let i = 0; i < list.length; i++) {
      const n = i + 1;
      const s = list[i];
      if (before.has(n)) { steps.push(before.get(n)); continue; }
      if (!s || typeof s !== 'object' || Array.isArray(s)) return fail(n, 'пустой шаг', 'нет документа', null);
      const action = String(s.action || '').trim();
      if (action) {
        if (action !== 'advance_settle') return fail(n, action, `действие «${action}» в задании из шагов не поддерживается`, null);
        const a = parse1cAnswer(await call(publication, ENDPOINTS.advance_settle, s));
        if (a.unreachable) return { unreachable: a, keep: { steps } };
        const o = outcome('advance_settle', a, null);
        const b = a.body && typeof a.body === 'object' ? a.body : {};
        steps.push({ step: n, action, ok: o.ok, settled: o.ok, rko: b.rko || null, pko: b.pko || null,
          shortage: b.shortage ?? null, message: o.message, http_status: a.status });
        if (!o.ok) return fail(n, 'погашение', o.message, a);
        continue;
      }
      const label = String(s.doc || 'документ');
      const prep = await prepareDocuments(publication, [s], shared);
      if (prep.unreachable) return { unreachable: prep.unreachable, keep: { steps } };
      if (prep.fail) return fail(n, label, prep.fail.message, null, prep.fail);
      const a = asDocument(parse1cAnswer(await call(publication, ENDPOINTS.post_document, prep.payload)));
      if (a.unreachable) return { unreachable: a, keep: { steps } };
      steps.push({ step: n, doc: label, ok: a.ok, document_id: a.document_id, number: a.number,
        posted: a.ok, message: a.message, http_status: a.status });
      if (!a.ok) return fail(n, label, a.message, a);
    }
    const first = steps[0] || {};
    return { result: {
      ok: true, transport: 'http', steps, created,
      document_id: first.document_id || null, number: first.number || null, posted: true,
      message: 'Записан в 1С', http_status: 200, answer: { steps },
    } };
  }

  async function runBase(baseId, publication) {
    if (busy.has(baseId) || stopped) return;
    busy.add(baseId);
    try {
      for (;;) {
        const [task] = await takeTasks(db, { baseId, limit: 1, build: null, takenBy: null, anyBuild: true });
        if (!task) break;
        task.base_id = baseId;
        if (!ENDPOINTS[task.kind]) {
          await finish(task, { ok: false, transport: 'http',
            message: `Задание вида «${task.kind}» выполняет только модуль 1С`, detail: 'диспетчер http' });
          continue;
        }
        if (isStepsPayload(task.kind, task.payload)) {
          const r = await runSteps(task, publication);
          if (r.unreachable) { await postpone(task, r.unreachable, r.keep); break; }
          await finish(task, r.result);
          continue;
        }
        let prep;
        if (task.kind === 'post_document') prep = await prepareDocuments(publication, task.payload);
        else if (task.kind === 'create_contractor') prep = prepareContractor(task.payload);
        else if (task.kind === 'action' && !(task.payload && typeof task.payload === 'object'
          && !Array.isArray(task.payload) && String(task.payload.action || '').trim())) {
          prep = { fail: { message: 'Задание action без поля action в payload', detail: 'диспетчер http' }, created: null };
        } else if (task.kind === 'read') {
          const t = readTarget(task.payload);
          prep = t.fail ? { fail: t.fail, created: null } : { path: t.path, payload: undefined, created: null };
        } else prep = { payload: task.payload, created: null };
        if (prep.done) { await finish(task, prep.done); continue; }
        if (prep.unreachable) { await postpone(task, prep.unreachable); break; }
        if (prep.fail) {
          await finish(task, { ok: false, transport: 'http', created: prep.created, ...prep.fail });
          continue;
        }
        const resp = await call(publication, prep.path || ENDPOINTS[task.kind], prep.payload);
        const parsed = parse1cAnswer(resp);
        const a = task.kind === 'post_document' ? asDocument(parsed) : parsed;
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
          ...(a.code ? { code: a.code } : {}),  // причина отказа от 1С (b12)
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
      // hybrid (009): модуль молчит дольше hybridSilentS (база закрыта) — задания идут по http.
      // Модуль снова на связи — база выпадает из списка на следующем такте; одно задание двоим
      // не выдаётся (FOR UPDATE SKIP LOCKED).
      const r = await db.query(
        `SELECT id, publication FROM "1c_bases"
          WHERE state = 'active' AND COALESCE(publication, '') <> ''
            AND (transport = 'http'
                 OR (transport = 'hybrid'
                     AND (last_seen IS NULL OR last_seen < localtimestamp - make_interval(secs => $1::int))))`,
        [Math.round(hybridSilentS)]);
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

module.exports = { createDispatcher, ENDPOINTS, isStepsPayload };
