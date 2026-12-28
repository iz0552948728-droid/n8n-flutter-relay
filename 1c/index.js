// Шлюз 1С на relay. Модуль 1С сам приходит сюда по HTTPS; relay к 1С не обращается,
// кроме диспетчера http для баз со старой связью. Протокол — общий документ,
// раздел «Протокол модуль ↔ шлюз»; настройка — docs/1c-gateway.md.
//
// Переменные окружения:
//   PG_1C_URL, PG_1C_CA                    — база (1c/db.js); без PG_1C_URL шлюз выключен
//   HTTP_1C_URL, HTTP_1C_USER, HTTP_1C_PASSWORD — диспетчер http (1c/dispatcher.js)
//   MIN_BUILD_1C                           — модуль старше этой сборки заданий не получает (426)
//   N8N_BASE_URL, RELAY_KEY                — вебхуки n8n 1c-task-result и 1c-instance-alert
const crypto = require('crypto');
const { createDb } = require('./db');
const { authenticate, issueSeq, pair, sha256, newPairCode } = require('./auth');
const q = require('./queue');
const { createActive } = require('./active');
const { createDispatcher } = require('./dispatcher');
const { HttpError, err, send, readJson, rateLimiter } = require('./http');
const { answerBody } = require('./answer');
const sync = require('./sync');

const CHANNEL = '1c_tasks';
const POLL_SECONDS = 60;          // обычный ритм модуля между циклами
const WAIT_MAX_S = 25;            // дольше держать GET /1c/tasks нельзя: у модуля таймаут 40 с
const RECHECK_MS = 10000;         // во время ожидания перепроверять очередь (если NOTIFY потерялся)
const BODY_MAX = 1024 * 1024;
const OURS_SILENT_MIN = 5;
// hybrid (009): модуль молчит дольше — задания базы выполняет диспетчер http. Модуль файловой базы
// при неактивной базе опрашивает шлюз раз в минуту, поэтому порог с запасом.
const HYBRID_SILENT_S = 150;
const NOTIFY_GIVE_UP = 10;        // столько раз n8n отказал по одному результату — больше не шлём
const N8N_WAIT_MAX_S = 55;

function log(...a) { console.log('[1c]', ...a); }

function createGateway(opts = {}) {
  const env = opts.env || process.env;
  const url = env.PG_1C_URL;
  if (!url) {
    log('PG_1C_URL не задан — шлюз 1С выключен');
    return {
      enabled: false,
      handle: (req, res) => send(res, 503, { error: 'gateway_disabled' }),
      presence: () => {},
      health: () => 'off',
      stop: async () => {},
    };
  }
  if (!env.PG_1C_CA && !/sslmode=disable/.test(url)) {
    log('PG_1C_CA не задан — соединение с базой шифруется, но сертификат сервера не проверяется');
  }

  const sendToUserId = opts.sendToUserId || (() => []);
  const fetchImpl = opts.fetchImpl || fetch;
  const n8nBase = String(env.N8N_BASE_URL || 'https://babchin.app.n8n.cloud').replace(/\/+$/, '');
  const relayKey = env.RELAY_KEY || '';
  const minBuild = String(env.MIN_BUILD_1C || '').trim();

  const db = opts.db || createDb(url, log);
  const waiters = q.createWaiters();
  const taskWaiters = q.createWaiters();          // n8n ждёт результат задания
  const allowPair = rateLimiter(10, 60000);          // попыток кода с одного адреса в минуту
  const allowKey = rateLimiter(240, 60000);          // запросов одной базы в минуту
  const timers = [];
  let stopped = false;

  // ── вызовы n8n ────────────────────────────────────────────────────────
  async function postN8n(path, body) {
    const r = await fetchImpl(`${n8nBase}/webhook/${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Relay-Key': relayKey },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    });
    if (!r.ok) { const e = new Error(`n8n ${path}: HTTP ${r.status}`); e.status = r.status; throw e; }
  }

  function alert({ kind, base, instanceId, details }) {
    const body = { kind, base_id: base.id, base_title: base.title, hosting: base.hosting,
      instance_id: instanceId || null, details: details || null };
    log(`alert ${kind}: base ${base.id}${instanceId ? ' instance ' + instanceId : ''}`);
    (async () => {
      for (let i = 0; i < 3; i++) {
        try { await postN8n('1c-instance-alert', body); return; } catch (e) {
          if (i === 2) log('alert not delivered:', e.message);
          await new Promise(r => setTimeout(r, 2000 * (i + 1)));
        }
      }
    })();
  }

  // Результаты → n8n. n8n недоступен или вебхук не включён (сеть, 404, 502–504) — ждём минуту.
  // Обработчик падает на одном результате (500) — идём дальше, а после NOTIFY_GIVE_UP отказов
  // этот результат больше не шлём: каждый вызов — запуск в n8n, их число ограничено.
  let notifying = false;
  let lastNotifyError = '';
  const notifyFails = new Map();
  async function notifyResults() {
    if (notifying || stopped) return;
    notifying = true;
    try {
      const rows = await q.unnotified(db);
      for (const row of rows) {
        try {
          // context.notify = false — результат ждёт тот, кто ставил задание (/1c/n8n/wait),
          // вебхук не нужен: не тратим запуск n8n.
          if (!(row.context && row.context.notify === false)) await postN8n('1c-task-result', row);
          await q.markNotified(db, row.task_id);
          notifyFails.delete(row.task_id);
          taskWaiters.wake(row.task_id);
          lastNotifyError = '';
        } catch (e) {
          const perTask = e.status >= 400 && e.status < 500 ? false : e.status >= 500 && ![502, 503, 504].includes(e.status);
          if (!perTask) {
            if (e.message !== lastNotifyError) log(`результаты не переданы в n8n (ждут ${rows.length}):`, e.message);
            lastNotifyError = e.message;
            break;
          }
          const n = (notifyFails.get(row.task_id) || 0) + 1;
          notifyFails.set(row.task_id, n);
          log(`n8n не принял результат задания ${row.task_id} (${n}/${NOTIFY_GIVE_UP}):`, e.message);
          if (n >= NOTIFY_GIVE_UP) {
            await q.markNotified(db, row.task_id);
            notifyFails.delete(row.task_id);
            log(`результат задания ${row.task_id} больше не передаётся в n8n — разобрать вручную`);
          }
        }
      }
    } catch (e) {
      log('notify:', e.message);
    } finally {
      notifying = false;
    }
  }

  // Результат готов: в n8n (с повтором до успеха) и сразу в окно того, кто ставил задание.
  function onResult(row, result) {
    taskWaiters.wake(row.id);
    if (row.created_by) {
      sendToUserId(row.created_by, {
        type: '1c_task_result',
        task_id: row.id,
        result_id: row.result_id,
        org_id: row.org_id,
        kind: row.kind,
        status: row.status,
        ok: result ? result.ok === true : row.status === 'done',
        message: result ? result.message || null : null,
      });
    }
    setImmediate(notifyResults);
  }

  // ── активные базы, диспетчер, NOTIFY ──────────────────────────────────
  const active = createActive(db, { onActivated: baseId => waiters.wake(baseId), log });
  const dispatcher = createDispatcher(db, {
    url: env.HTTP_1C_URL, user: env.HTTP_1C_USER, password: env.HTTP_1C_PASSWORD,
    onResult, log, fetchImpl: opts.dispatcherFetch || fetchImpl,
    hybridSilentS: Number(env.HYBRID_SILENT_S) > 0 ? Number(env.HYBRID_SILENT_S) : HYBRID_SILENT_S,
  });

  const listener = opts.noListen ? { connected: () => true, stop: async () => {} } : db.listen(CHANNEL, payload => {
    if (payload === null) { waiters.wakeAll(); return; } // переподключились — проверить всё
    const baseId = Number(payload);
    waiters.wake(baseId);
    dispatcher.wake(baseId);
  });

  async function isActive(baseId) {
    return active.isActive(baseId) || q.hasUserTasks(db, baseId);
  }

  // ── маршруты ──────────────────────────────────────────────────────────
  async function auth(req, details) {
    const who = await authenticate(db, req.headers, { details, onAlert: alert });
    if (!allowKey(who.base.id)) throw err.tooMany();
    return who;
  }

  // POST /1c/app/decide {jwt, notification_id, action}: решение по тревоге из приложения
  // (переезд или копия, снять паузу). Токен, право и само решение проверяет onec_decide
  // в базе (1c/sql/005_decisions.sql). Получателям закрытых карточек — сигнал обновить список.
  const allowDecide = rateLimiter(30, 60000);
  async function routeAppDecide(req, res) {
    const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
    if (!allowDecide(ip)) throw err.tooMany();
    const body = await readJson(req, 16384);
    const id = Number(body.notification_id);
    const action = String(body.action || '');
    if (typeof body.jwt !== 'string' || !body.jwt) throw new HttpError(401, { error: 'unauthorized' });
    if (!Number.isInteger(id) || id <= 0) throw err.badRequest('notification_id is required');
    if (!['move', 'copy', 'resume'].includes(action)) throw err.badRequest('action must be move, copy or resume');
    const r = await db.query('SELECT onec_decide($1, $2::int, $3) AS r', [body.jwt, id, action]);
    const out = r.rows[0].r || {};
    const recipients = Array.isArray(out.recipients) ? out.recipients : [];
    for (const uid of recipients) sendToUserId(uid, { type: 'trigger!', user_id: uid });
    log(`decide: notification ${id}, ${action} → ${out.status}`);
    // Отказ по праву и «уже решили» — 200 с success: false: приложение считает 403 отказом
    // токена и пошло бы перелогиниваться. 401 — только неверный токен.
    const code = { unauthorized: 401, bad_request: 400 }[out.status] || (out.status ? 200 : 500);
    send(res, code, { success: out.status === 'done', status: out.status,
      error: out.status === 'done' ? undefined : out.status, message: out.message || null,
      answered_name: out.answered_name || null });
  }

  // Статус 1С для приложения: «Ждёт 1С» у документов, «1С не в сети» у организаций,
  // подробности подключения суперадмину (006_app_status.sql).
  const allowStatus = rateLimiter(240, 60000);
  async function routeAppStatus(req, res) {
    const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
    if (!allowStatus(ip)) throw err.tooMany();
    const body = await readJson(req, 16384);
    if (typeof body.jwt !== 'string' || !body.jwt) throw new HttpError(401, { error: 'unauthorized' });
    const r = await db.query('SELECT onec_app_status($1) AS r', [body.jwt]);
    const out = r.rows[0].r || {};
    if (out.status === 'unauthorized') throw new HttpError(401, { error: 'unauthorized' });
    const orgs = (out.orgs || []).map(o => withMinBuild(o, o.waiting));
    const bases = Array.isArray(out.bases) ? out.bases.map(b => withMinBuild(b, b.queued)) : null;
    send(res, 200, { success: true, superadmin: out.superadmin === true, orgs, waiting: out.waiting || [], bases });
  }

  // Общий порог MIN_BUILD_1C: модуль старше него не получает ни одного задания (426), поэтому
  // ждут все задания в очереди. Задания со своим min_build посчитала база (onec_app_status).
  function withMinBuild(x, queued) {
    if (!minBuild || !['module', 'hybrid'].includes(x.transport) || !x.module_build) return x;
    if (q.compareBuild(x.module_build, minBuild) >= 0) return x;
    const needs = x.needs_build && q.compareBuild(x.needs_build, minBuild) > 0 ? x.needs_build : minBuild;
    return { ...x, needs_build: needs, build_waiting: Math.max(Number(x.build_waiting) || 0, Number(queued) || 0) };
  }

  // Кнопки раздела «1С»: код подключения, пауза, переезд, снять паузу, проведение (006_app_status.sql).
  // Код делает relay и отдаёт только в ответе этому пользователю; в базу — sha256.
  const allowManage = rateLimiter(30, 60000);
  async function routeAppManage(req, res) {
    const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
    if (!allowManage(ip)) throw err.tooMany();
    const body = await readJson(req, 16384);
    const org = Number(body.org_id);
    const action = String(body.action || '');
    if (typeof body.jwt !== 'string' || !body.jwt) throw new HttpError(401, { error: 'unauthorized' });
    if (!Number.isInteger(org) || org <= 0) throw err.badRequest('org_id is required');
    if (!['pair_code', 'pause', 'migrate', 'resume', 'post_mode'].includes(action)) {
      throw err.badRequest('action must be pair_code, pause, migrate, resume or post_mode');
    }
    const code = action === 'pair_code' ? newPairCode() : null;
    const opts = code ? { code_hash: sha256(code), hosting: body.hosting === 'ours' ? 'ours' : 'client' }
      : action === 'post_mode' ? { post_mode: String(body.post_mode || '') } : {};
    const r = await db.query('SELECT onec_manage($1, $2::int, $3, $4::jsonb) AS r',
      [body.jwt, org, action, JSON.stringify(opts)]);
    const out = r.rows[0].r || {};
    const recipients = Array.isArray(out.recipients) ? out.recipients : [];
    for (const uid of recipients) sendToUserId(uid, { type: 'trigger!', user_id: uid });
    log(`manage: org ${org}, ${action} → ${out.status}`);
    const done = out.status === 'done';
    // Как у /1c/app/decide: отказ по праву — 200 с success: false, 401 — только неверный токен.
    const codeHttp = { unauthorized: 401, bad_request: 400 }[out.status] || (out.status ? 200 : 500);
    send(res, codeHttp, {
      success: done, status: out.status, error: done ? undefined : out.status,
      message: out.message || null, base_id: out.base_id || null,
      code: done && code ? `${code.slice(0, 4)}-${code.slice(4)}` : undefined,
      expires_in: done && code ? out.expires_in || 600 : undefined,
    });
  }

  async function routePair(req, res) {
    const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
    if (!allowPair(ip)) throw err.tooMany();
    const body = await readJson(req, BODY_MAX);
    const out = await pair(db, body);
    log(`pair: base ${out.baseId}, instance ${out.instanceId}`);
    send(res, 200, { key: out.key, next_seq: out.next_seq });
  }

  async function routeHello(req, res) {
    const body = await readJson(req, BODY_MAX);
    const { base, instance, build } = await auth(req, body.details);
    const moduleBuild = String(body.build || build || '').slice(0, 40) || null;
    await db.query(
      `UPDATE "1c_bases"
          SET module_build = COALESCE($2, module_build),
              platform = COALESCE($3, platform),
              file_mode = COALESCE($4, file_mode)
        WHERE id = $1`,
      [base.id, moduleBuild, body.platform ? String(body.platform).slice(0, 40) : null,
        typeof body.file_mode === 'boolean' ? body.file_mode : null]);

    // Тип базы (009): файловая и редакция (base | prof) → тип и связь. Расходится с карточкой —
    // связь меняется, решающим по базе — уведомление. Без 009 — hello отвечает как раньше.
    let transport = base.transport;
    const edition = ['base', 'prof'].includes(String(body.edition || '').toLowerCase())
      ? String(body.edition).toLowerCase() : null;
    try {
      if (edition) await db.query(`UPDATE "1c_bases" SET edition = $2 WHERE id = $1`, [base.id, edition]);
      const fm = typeof body.file_mode === 'boolean' ? body.file_mode : null;
      if (fm !== null) {
        const r = await db.query(`SELECT "1c_base_mode_report"($1, $2, $3) AS out`, [base.id, fm, edition]);
        const out = (r.rows[0] && r.rows[0].out) || {};
        if (out.transport) transport = out.transport;
        if (out.changed) {
          log(`hello: base ${base.id}: тип ${out.db_mode}, связь ${out.was_transport} → ${out.transport}`);
          for (const uid of Array.isArray(out.recipients) ? out.recipients : []) {
            sendToUserId(uid, { type: 'trigger!', user_id: uid });
          }
        }
      }
    } catch (e) {
      log(`hello mode: base ${base.id}:`, e.message);
    }

    // Организации базы 1С ↔ наши организации этой базы: по ИНН (и КПП, если оба есть).
    const ours = await db.query(
      `SELECT "ID" AS org_id, "INN_ORG" AS inn, "KPP_ORG" AS kpp
         FROM "My Organizations" WHERE base_id = $1`, [base.id]);
    const orgs = [];
    for (const o of Array.isArray(body.orgs) ? body.orgs.slice(0, 200) : []) {
      const inn = String((o && o.inn) || '').trim();
      const kpp = String((o && o.kpp) || '').trim();
      const m = ours.rows.find(x => String(x.inn || '').trim() === inn &&
        (!kpp || !x.kpp || String(x.kpp).trim() === kpp));
      if (inn && m) orgs.push({ inn, kpp: kpp || null, org_id: m.org_id });
    }

    const nextSeq = await issueSeq(db, instance.id);
    send(res, 200, {
      state: base.state,
      transport,
      orgs,
      sync: await sync.helloSync(db, base.id, body.checks).catch((e) => {
        // Нет 008_sync.sql или сбой сверки — hello всё равно отвечает: задания важнее копии.
        log(`hello sync: base ${base.id}:`, e.message);
        return [];
      }),
      poll_seconds: POLL_SECONDS,
      active: await isActive(base.id),
      update_required: Boolean(minBuild && q.compareBuild(moduleBuild, minBuild) < 0),
      next_seq: nextSeq,
    });
  }

  async function routeTasks(req, res, query) {
    const { base, instance, build } = await auth(req);
    if (base.state !== 'active') throw err.paused(base.state, POLL_SECONDS);
    if (minBuild && q.compareBuild(build, minBuild) < 0) throw err.buildTooOld(minBuild);
    const limit = Math.min(10, Math.max(1, parseInt(query.get('limit'), 10) || 10));
    const waitS = Math.min(WAIT_MAX_S, Math.max(0, parseInt(query.get('wait'), 10) || 0));
    const deadline = Date.now() + waitS * 1000;

    // Модуль оборвал соединение (у req событие close в Node приходит по концу тела, не по обрыву).
    let closed = false;
    res.on('close', () => { if (!res.writableEnded) closed = true; });

    let tasks = [];
    const wasActive = await isActive(base.id);
    for (;;) {
      // База на http: задания выполняет диспетчер, модулю — пусто. hybrid — модулю, пока он
      // на связи (диспетчер берёт их, только когда модуль молчит, см. dispatcher.js).
      if (base.transport === 'module' || base.transport === 'hybrid') {
        tasks = await q.takeTasks(db, { baseId: base.id, limit, build, takenBy: instance.id });
      }
      if (tasks.length || closed || stopped) break;
      const left = deadline - Date.now();
      if (left <= 0) break;
      const w = waiters.wait(base.id, Math.min(left, RECHECK_MS));
      const onClose = () => w.cancel();
      res.once('close', onClose);
      await w.promise;
      res.off('close', onClose);
      if (!tasks.length && !wasActive && active.isActive(base.id)) break; // стала активной — сказать сразу
    }

    if (closed) {
      // Модуль ушёл, не дождавшись: взятые задания вернём сразу, не ждать аренды.
      if (tasks.length) {
        await db.query(
          `UPDATE "1c_tasks" SET status = 'new', taken_by = NULL, lease_until = NULL
            WHERE id = ANY($1) AND status = 'taken'`, [tasks.map(t => t.id)]);
      }
      return;
    }
    const nextSeq = await issueSeq(db, instance.id);
    send(res, 200, {
      tasks: tasks.map(q.taskForModule),
      active: await isActive(base.id),
      poll_seconds: POLL_SECONDS,
      next_seq: nextSeq,
    });
  }

  // Ответ модуля в форме HTTP-сервиса (18.12.2026): код и тело, которые вернул бы II_Purchases
  // на тот же запрос. По ним «Адаптер записи в 1С» отдаёт старым узлам n8n тот же ответ, что и у
  // баз на http. Плюс итог погашения авансового отчёта. Чего модуль не прислал — того в result нет.
  function moduleAnswer(body) {
    const out = {};
    const code = Number(body.http_status);
    if (Number.isInteger(code) && code >= 100 && code <= 599) out.http_status = code;
    // Причина отказа (b12): duplicate, period_closed, contractor, changed_in_1c, fill, base_busy.
    const reason = typeof body.code === 'string' ? body.code.trim().toLowerCase() : '';
    if (/^[a-z_]{1,40}$/.test(reason)) out.code = reason;
    if (body.answer !== undefined && body.answer !== null) {
      out.answer = typeof body.answer === 'object'
        ? answerBody(body.answer, JSON.stringify(body.answer))
        : answerBody(null, String(body.answer));
    }
    if (typeof body.settled === 'boolean') out.settled = body.settled;
    for (const k of ['rko', 'pko']) {
      if (body[k] !== undefined && body[k] !== null && body[k] !== '') out[k] = String(body[k]).slice(0, 100);
    }
    const shortage = Number(body.shortage);
    if (body.shortage !== undefined && body.shortage !== null && Number.isFinite(shortage)) out.shortage = shortage;
    return out;
  }

  async function routeResult(req, res, taskId) {
    const body = await readJson(req, BODY_MAX);
    const { base, instance } = await auth(req);
    if (typeof body.ok !== 'boolean') throw err.badRequest('ok must be true or false');
    const result = {
      ok: body.ok,
      document_id: body.document_id || null,
      number: body.number || null,
      posted: body.posted === true,
      message: String(body.message || '').slice(0, 2000) || null,
      detail: String(body.detail || '').slice(0, 2000) || null,
      build: String(body.build || '').slice(0, 40) || null,
      created: body.created && typeof body.created === 'object' ? body.created : null,
      transport: 'module',
      ...moduleAnswer(body),
    };
    const out = await q.saveResult(db, { taskId, baseId: base.id, takenBy: instance.id, result });
    if (out.notFound) throw new HttpError(404, { error: 'task_not_found' });
    if (out.notYours) throw new HttpError(409, { error: 'task_not_yours' });
    if (out.saved) onResult(out.saved, result);
    const nextSeq = await issueSeq(db, instance.id);
    send(res, 200, { ignored: Boolean(out.ignored), next_seq: nextSeq });
  }

  // Порция справочника (этап 2, 1c/sync.js). Пауза и переезд выгрузке не мешают: копия
  // справочников остаётся свежей, задания по-прежнему ждут в очереди.
  async function routeSync(req, res) {
    const body = await readJson(req, BODY_MAX);
    const { base, instance } = await auth(req);
    const out = await sync.acceptPart(db, base.id, body);
    if (out.done) log(`sync: base ${base.id}, ${body.object} — полная выгрузка готова`);
    const nextSeq = await issueSeq(db, instance.id);
    send(res, 200, { accepted: out.accepted, removed: out.removed, next_seq: nextSeq });
  }

  // POST /1c/n8n/wait {task_id, timeout}: n8n ждёт, пока задание закончится и обработчик
  // результата (вебхук 1c-task-result) его примет. Ключ — X-Relay-Key, как у прочих вызовов n8n.
  function relayKeyOk(req) {
    const got = Buffer.from(String(req.headers['x-relay-key'] || ''));
    const want = Buffer.from(relayKey);
    return relayKey.length > 0 && got.length === want.length && crypto.timingSafeEqual(got, want);
  }

  async function routeN8nWait(req, res) {
    if (!relayKeyOk(req)) throw new HttpError(403, { error: 'forbidden' });
    const body = await readJson(req, 4096);
    const taskId = Number(body.task_id);
    if (!Number.isInteger(taskId) || taskId <= 0) throw err.badRequest('task_id is required');
    const timeoutS = Math.min(N8N_WAIT_MAX_S, Math.max(0, Number(body.timeout) || 30));
    const deadline = Date.now() + timeoutS * 1000;
    let closed = false;
    res.on('close', () => { if (!res.writableEnded) closed = true; });
    for (;;) {
      const st = await q.taskState(db, taskId);
      if (!st) throw new HttpError(404, { error: 'task_not_found' });
      const final = ['done', 'failed', 'cancelled'].includes(st.status);
      const left = deadline - Date.now();
      if ((final && st.notified) || left <= 0 || closed || stopped) {
        if (!closed) send(res, 200, { ...st, final, timed_out: !(final && st.notified) });
        return;
      }
      const w = taskWaiters.wait(taskId, Math.min(left, 2000));
      const onClose = () => w.cancel();
      res.once('close', onClose);
      await w.promise;
      res.off('close', onClose);
    }
  }

  async function handle(req, res) {
    const u = new URL(req.url, 'http://relay');
    const path = u.pathname.replace(/\/+$/, '');
    try {
      if (req.method === 'POST' && path === '/1c/pair') return await routePair(req, res);
      if (req.method === 'POST' && path === '/1c/app/decide') return await routeAppDecide(req, res);
      if (req.method === 'POST' && path === '/1c/app/status') return await routeAppStatus(req, res);
      if (req.method === 'POST' && path === '/1c/app/manage') return await routeAppManage(req, res);
      if (req.method === 'POST' && path === '/1c/n8n/wait') return await routeN8nWait(req, res);
      if (req.method === 'POST' && path === '/1c/hello') return await routeHello(req, res);
      if (req.method === 'GET' && path === '/1c/tasks') return await routeTasks(req, res, u.searchParams);
      const m = /^\/1c\/tasks\/(\d{1,15})\/result$/.exec(path);
      if (req.method === 'POST' && m) return await routeResult(req, res, Number(m[1]));
      if (req.method === 'POST' && path === '/1c/sync') return await routeSync(req, res);
      send(res, 404, { error: 'not_found' });
    } catch (e) {
      if (e instanceof HttpError) {
        if (e.status >= 500 && e.status !== 501) log(`${req.method} ${path}: ${e.status}`);
        send(res, e.status, e.body);
      } else {
        log(`${req.method} ${path}:`, e.message);
        send(res, 500, { error: 'internal' });
      }
    }
  }

  // ── таймеры ───────────────────────────────────────────────────────────
  const silent = new Set();
  async function checkOursSilent() {
    try {
      const r = await db.query(
        `SELECT id, title, hosting, (last_seen < now() - make_interval(mins => ${OURS_SILENT_MIN})) AS silent
           FROM "1c_bases"
          WHERE hosting = 'ours' AND transport = 'module' AND state = 'active' AND last_seen IS NOT NULL
            AND file_mode IS NOT TRUE`);  // файловая база на связи, только пока открыта 1С (28.12.2026)
      for (const b of r.rows) {
        if (b.silent && !silent.has(b.id)) { silent.add(b.id); alert({ kind: 'silent', base: b }); }
        if (!b.silent) silent.delete(b.id);
      }
    } catch (e) { log('silent check:', e.message); }
  }

  async function minute() {
    if (stopped) return;
    try {
      const reaped = await q.reapLeases(db);
      reaped.filter(t => t.status === 'failed').forEach(t => onResult(t, null));
      if (reaped.length) log(`аренда истекла: ${reaped.map(t => `${t.id}→${t.status}`).join(', ')}`);
    } catch (e) { log('reap:', e.message); }
    await notifyResults();
    await checkOursSilent();
  }

  if (!opts.noTimers) {
    timers.push(setInterval(minute, 60000));
    setTimeout(minute, 5000);
    dispatcher.start();
    active.loadOrgs();
  }
  log(`шлюз 1С включён${dispatcher.enabled ? ', диспетчер http включён' : ', диспетчер http выключен (нет HTTP_1C_URL)'}`);

  return {
    enabled: true,
    handle,
    // presence от окна: { visible, active_org_id }
    presence(msg) {
      if (msg && msg.visible === true && msg.active_org_id != null) {
        active.touch(msg.active_org_id).catch(e => log('presence:', e.message));
      }
    },
    health: () => (listener.connected() ? 'ok' : 'connecting'),
    stats: () => ({ waiting: waiters.count(), active_bases: active.count(), dispatching: dispatcher.busyCount() }),
    // для тестов
    _minute: minute,
    _notifyResults: notifyResults,
    _dispatcher: dispatcher,
    async stop() {
      stopped = true;
      timers.forEach(clearInterval);
      dispatcher.stop();
      waiters.wakeAll();
      taskWaiters.wakeAll();
      await listener.stop();
      if (!opts.db) await db.end();
    },
  };
}

module.exports = { createGateway };
