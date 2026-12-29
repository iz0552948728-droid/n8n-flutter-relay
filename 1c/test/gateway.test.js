// Тесты шлюза 1С на локальном PostgreSQL. Запуск: 1c/test/run.sh
// (создаёт базу BUH_1c_test, заглушки и все миграции, затем node --test).
// Нужны: PG_1C_URL (роль relay_1c) и ADMIN_PSQL — команда psql от владельца базы.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { createGateway } = require('..');
const { parse1cAnswer } = require('../answer');
const { compareBuild } = require('../queue');

const URL_DB = process.env.PG_1C_URL;
const ADMIN = (process.env.ADMIN_PSQL || '').split(' ').filter(Boolean);
if (!URL_DB || !ADMIN.length) {
  test('gateway', { skip: 'нужны PG_1C_URL и ADMIN_PSQL — запускать через 1c/test/run.sh' }, () => {});
  return;
}

// SQL от владельца базы (заглушки "My Organizations" relay_1c менять не может).
function admin(sql) {
  return execFileSync(ADMIN[0], [...ADMIN.slice(1), '-v', 'ON_ERROR_STOP=1', '-qAt', '-c', sql],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const fp = () => crypto.randomBytes(32).toString('hex');

function listen(handler) {
  return new Promise(resolve => {
    const s = http.createServer(handler);
    s.listen(0, '127.0.0.1', () => resolve({ server: s, url: `http://127.0.0.1:${s.address().port}` }));
  });
}
function readBody(req) {
  return new Promise(r => { let b = ''; req.on('data', d => { b += d; }); req.on('end', () => r(b)); });
}

// ── окружение теста ───────────────────────────────────────────────────
const n8nCalls = [];
let oneCReply = { status: 200, body: '{"response":200,"error":false,"message":"Документ успешно создан; id 11111111-2222-3333-4444-555555555555 number 0001-17"}' };
const oneCCalls = [];
let contractorReply = { status: 200, body: '{"response":200,"error":false,"message":"; id 98e00757-f878-11f1-aa4c-345a60698421 inn 7814146280 результат создан Успешно "}' };
const pushed = [];
let gw; let gwUrl; let srv; let n8n; let oneC;

const ids = {};

test.before(async () => {
  n8n = await listen(async (req, res) => {
    n8nCalls.push({ path: req.url, key: req.headers['x-relay-key'], body: JSON.parse(await readBody(req)) });
    res.end('{}');
  });
  oneC = await listen(async (req, res) => {
    oneCCalls.push({ path: req.url, method: req.method, auth: req.headers.authorization, body: await readBody(req) });
    const body = oneCCalls[oneCCalls.length - 1].body;
    const pick = req.url.includes('Contractors_Loading') ? contractorReply : oneCReply;
    const reply = typeof pick === 'function' ? pick(req, body) : pick;
    res.writeHead(reply.status, { 'Content-Type': 'application/json' });
    res.end(reply.body);
  });

  ids.user = Number(admin(`INSERT INTO "Users"(email) VALUES ('t@example.test') RETURNING id`));
  ids.baseA = Number(admin(`INSERT INTO "1c_bases"(title, hosting, transport) VALUES ('База А', 'ours', 'module') RETURNING id`));
  ids.baseH = Number(admin(`INSERT INTO "1c_bases"(title, hosting, transport, publication) VALUES ('База H', 'ours', 'http', 'pubH') RETURNING id`));
  ids.orgA = Number(admin(`INSERT INTO "My Organizations"("Title_ORG","INN_ORG","KPP_ORG", base_id) VALUES ('ООО А','7700000001','770001001', ${ids.baseA}) RETURNING "ID"`));
  ids.orgA2 = Number(admin(`INSERT INTO "My Organizations"("Title_ORG","INN_ORG", base_id) VALUES ('ИП Б','770000000002', ${ids.baseA}) RETURNING "ID"`));
  ids.orgH = Number(admin(`INSERT INTO "My Organizations"("Title_ORG","INN_ORG", base_id) VALUES ('ООО H','7700000003', ${ids.baseH}) RETURNING "ID"`));
  admin(`INSERT INTO "1c_pair_codes"(code_hash, base_id, created_by, expires_at)
         VALUES ('${sha('ABCD1234')}', ${ids.baseA}, ${ids.user}, now() + interval '10 minutes'),
                ('${sha('OLDCODE1')}', ${ids.baseA}, ${ids.user}, now() - interval '1 minute')`);

  gw = createGateway({
    env: {
      PG_1C_URL: URL_DB,
      HTTP_1C_URL: oneC.url, HTTP_1C_USER: 'u', HTTP_1C_PASSWORD: 'p',
      N8N_BASE_URL: n8n.url, RELAY_KEY: 'rk', MIN_BUILD_1C: '1.0.2',
    },
    sendToUserId: (uid, payload) => { pushed.push({ uid, payload }); return []; },
    noTimers: true,
  });
  srv = await listen((req, res) => gw.handle(req, res));
  gwUrl = srv.url;
  for (let i = 0; i < 50 && gw.health() !== 'ok'; i++) await sleep(100);
});

test.after(async () => {
  await gw.stop();
  for (const s of [srv, n8n, oneC]) s.server.close();
});

// Модуль: ключ, установка и счётчик.
const mod = { guid: crypto.randomUUID(), fp: fp(), key: null, seq: 0, build: '1.0.3' };
async function call(method, path, body, who = mod, extra = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (who.key) {
    Object.assign(headers, {
      Authorization: `Bearer ${who.key}`, 'X-1C-Instance': who.guid,
      'X-1C-Fingerprint': who.fp, 'X-1C-Seq': String(who.seq), 'X-1C-Build': who.build,
    });
  }
  const r = await fetch(gwUrl + path, { method, headers, body: body ? JSON.stringify(body) : undefined, ...extra });
  const json = await r.json();
  if (r.ok && json.next_seq != null && who.key) who.seq = json.next_seq;
  return { status: r.status, body: json };
}
const task = (id) => admin(`SELECT row_to_json(t) FROM "1c_tasks" t WHERE id = ${id}`);
const taskRow = (id) => JSON.parse(task(id));
function addTask(baseId, orgId, { kind = 'post_document', user = true, minBuild = null, payload = { doc: 'x' },
  context = { handler: 'test' } } = {}) {
  const p = JSON.stringify(payload).replace(/'/g, "''");
  const c = JSON.stringify(context).replace(/'/g, "''");
  return Number(admin(`INSERT INTO "1c_tasks"(base_id, org_id, kind, payload, result_id, created_by, min_build, context)
    VALUES (${baseId}, ${orgId}, '${kind}', '${p}', 77, ${user ? ids.user : 'NULL'}, ${minBuild ? `'${minBuild}'` : 'NULL'}, '${c}') RETURNING id`));
}
async function waitStatus(id, not = ['new', 'taken']) {
  for (let i = 0; i < 60 && not.includes(taskRow(id).status); i++) await sleep(100);
  return taskRow(id);
}

// ── тесты ─────────────────────────────────────────────────────────────
test('без ключа и с чужим ключом — 401', async () => {
  const r = await call('POST', '/1c/hello', {}, { key: null });
  assert.equal(r.status, 401);
  const r2 = await call('POST', '/1c/hello', {}, { ...mod, key: 'k1_wrong' });
  assert.equal(r2.status, 401);
  assert.equal(r2.body.error, 'bad_key');
});

test('pair: просроченный и неверный код — 400, верный — ключ, повторно — 400', async () => {
  const body = { instance_guid: mod.guid, fingerprint: mod.fp, details: { computer: 'PC1' } };
  assert.equal((await call('POST', '/1c/pair', { ...body, code: 'OLDCODE1' })).body.error, 'bad_code');
  assert.equal((await call('POST', '/1c/pair', { ...body, code: 'nope' })).status, 400);
  const ok = await call('POST', '/1c/pair', { ...body, code: 'abcd-1234' });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.match(ok.body.key, /^k1_[A-Za-z0-9_-]{43}$/);
  assert.equal(ok.body.next_seq, 0);
  mod.key = ok.body.key; mod.seq = 0;
  assert.equal((await call('POST', '/1c/pair', { ...body, code: 'ABCD1234' })).status, 400);
  assert.equal(admin(`SELECT count(*) FROM "1c_instances" WHERE base_id = ${ids.baseA} AND status = 'active'`), '1');
});

test('hello: организации по ИНН/КПП, seq растёт, отставание на шаг прощается', async () => {
  const r = await call('POST', '/1c/hello', {
    build: '1.0.3', platform: '8.3.25.1445', file_mode: true,
    orgs: [{ inn: '7700000001', kpp: '770001001' }, { inn: '770000000002' }, { inn: '7700000003' }, { inn: '7700000001', kpp: '999' }],
  });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.orgs.map(o => o.org_id), [ids.orgA, ids.orgA2]); // H — чужая база, КПП 999 — не та
  assert.equal(r.body.state, 'active');
  assert.equal(r.body.active, false);
  assert.equal(r.body.update_required, false);
  assert.equal(r.body.next_seq, 1);
  assert.equal(admin(`SELECT module_build || ' ' || platform || ' ' || file_mode FROM "1c_bases" WHERE id = ${ids.baseA}`), '1.0.3 8.3.25.1445 true');
  // Ответ потерялся: модуль повторяет со старым seq.
  mod.seq = 0;
  const again = await call('POST', '/1c/hello', {});
  assert.equal(again.status, 200);
  assert.equal(again.body.next_seq, 2);
});

test('tasks: длинный опрос просыпается от NOTIFY и выдаёт задание', async () => {
  const t0 = Date.now();
  const p = call('GET', '/1c/tasks?wait=10');
  await sleep(300);
  const id = addTask(ids.baseA, ids.orgA);
  const r = await p;
  assert.equal(r.status, 200);
  assert.ok(Date.now() - t0 < 4000, 'ответ не дождался NOTIFY');
  assert.equal(r.body.tasks.length, 1);
  const t = r.body.tasks[0];
  assert.equal(t.id, id);
  assert.equal(t.org_inn, '7700000001');
  assert.equal(t.org_kpp, '770001001');
  assert.ok(t.lease_seconds > 290 && t.lease_seconds <= 300);
  assert.deepEqual(t.payload, { doc: 'x' });
  assert.equal(r.body.active, true); // есть незакрытое задание человека
  ids.taskA = id;
  assert.equal(taskRow(id).status, 'taken');
});

test('result: сохраняется, уходит в окно и в n8n; повтор — ignored', async () => {
  n8nCalls.length = 0; pushed.length = 0;
  const r = await call('POST', `/1c/tasks/${ids.taskA}/result`, { ok: true, document_id: 'd1', number: '17', posted: true, message: 'Записан' });
  assert.equal(r.status, 200);
  assert.equal(r.body.ignored, false);
  const row = taskRow(ids.taskA);
  assert.equal(row.status, 'done');
  assert.equal(row.result.transport, 'module');
  assert.equal(pushed[0].uid, ids.user);
  assert.equal(pushed[0].payload.type, '1c_task_result');
  assert.equal(pushed[0].payload.result_id, 77);
  for (let i = 0; i < 30 && !n8nCalls.length; i++) await sleep(100);
  assert.equal(n8nCalls[0].path, '/webhook/1c-task-result');
  assert.equal(n8nCalls[0].key, 'rk');
  assert.equal(n8nCalls[0].body.task_id, ids.taskA);
  for (let i = 0; i < 30 && !taskRow(ids.taskA).notified_at; i++) await sleep(100);
  assert.ok(taskRow(ids.taskA).notified_at);

  const again = await call('POST', `/1c/tasks/${ids.taskA}/result`, { ok: false });
  assert.equal(again.status, 200);
  assert.equal(again.body.ignored, true);
  assert.equal(taskRow(ids.taskA).status, 'done');
  assert.equal((await call('POST', '/1c/tasks/999999/result', { ok: true })).status, 404);
  assert.equal((await call('POST', `/1c/tasks/${ids.taskA}/result`, { ok: 'yes' })).status, 400);
});

test('result модуля: код и тело ответа, как у HTTP-сервиса, и итог погашения', async () => {
  const id = addTask(ids.baseA, ids.orgA, { user: false });
  const r = await call('GET', '/1c/tasks?wait=0');
  assert.ok(r.body.tasks.some(t => t.id === id));
  const res = await call('POST', `/1c/tasks/${id}/result`, {
    ok: true, document_id: 'ao1', message: 'Отчёт погашен',
    http_status: 409, answer: { settled: true, message: 'Уже погашен' },
    settled: true, rko: '0000-000003', pko: '', shortage: '12.5', extra: 'не сохраняется',
  });
  assert.equal(res.status, 200);
  const row = taskRow(id).result;
  assert.equal(row.http_status, 409);
  assert.deepEqual(row.answer, { settled: true, message: 'Уже погашен' });
  assert.equal(row.settled, true);
  assert.equal(row.rko, '0000-000003');
  assert.equal(row.pko, undefined);
  assert.equal(row.shortage, 12.5);
  assert.equal(row.extra, undefined);

  // Текстом — как тело HTTP-сервиса, BOM убирается; плохой код не сохраняется.
  const id2 = addTask(ids.baseA, ids.orgA, { user: false });
  await call('GET', '/1c/tasks?wait=0');
  await call('POST', `/1c/tasks/${id2}/result`, { ok: true, http_status: 'abc', answer: '\uFEFFid 4f8c403b' });
  const row2 = taskRow(id2).result;
  assert.equal(row2.http_status, undefined);
  assert.equal(row2.answer, 'id 4f8c403b');

  // Большой ответ (check на 1500 операций) доходит объектом, не обрезанной строкой.
  const id3 = addTask(ids.baseA, ids.orgA, { user: false });
  await call('GET', '/1c/tasks?wait=0');
  const items = Array.from({ length: 1500 }, (_, i) => ({ key: 'k' + i, found: 'id', ref: '88888888-2222-3333-4444-555555555555',
    posted: true, deleted: false, number1c: '0000-00' + i, date1c: '2026-12-10', error: '' }));
  assert.ok(JSON.stringify(items).length > 100000);
  await call('POST', `/1c/tasks/${id3}/result`, { ok: true, http_status: 200, answer: { items, response: 200 } });
  assert.equal(taskRow(id3).result.answer.items.length, 1500);
});

test('tasks: задание для новой сборки старой не выдаётся; сборка ниже MIN_BUILD_1C — 426', async () => {
  const id = addTask(ids.baseA, ids.orgA, { minBuild: '1.0.10', user: false });
  const r = await call('GET', '/1c/tasks?wait=0');
  assert.equal(r.status, 200);
  assert.equal(r.body.tasks.length, 0);       // 1.0.3 < 1.0.10
  mod.build = '1.0.10';
  const r2 = await call('GET', '/1c/tasks?wait=0');
  assert.deepEqual(r2.body.tasks.map(t => t.id), [id]);
  await call('POST', `/1c/tasks/${id}/result`, { ok: true });
  mod.build = '1.0.1';
  const old = await call('GET', '/1c/tasks?wait=0');
  assert.equal(old.status, 426);
  assert.equal(old.body.min_build, '1.0.2');
  mod.build = '1.0.3';
});

test('активная база: presence будит длинный опрос и даёт active: true', async () => {
  const t0 = Date.now();
  const p = call('GET', '/1c/tasks?wait=10');
  await sleep(300);
  gw.presence({ visible: true, active_org_id: ids.orgA2 });
  const r = await p;
  assert.ok(Date.now() - t0 < 3000, 'опрос не проснулся от presence');
  assert.equal(r.body.active, true);
  assert.equal(r.body.tasks.length, 0);
  await sleep(200);
  assert.equal(admin(`SELECT active_until > now() FROM "1c_bases" WHERE id = ${ids.baseA}`), 't');
});

test('обрыв длинного опроса: взятое задание возвращается в очередь', async () => {
  const ctrl = new AbortController();
  const p = call('GET', '/1c/tasks?wait=10', null, mod, { signal: ctrl.signal }).catch(e => e);
  await sleep(300);
  ctrl.abort();
  await p;
  await sleep(200);
  const id = addTask(ids.baseA, ids.orgA, { user: false });
  await sleep(800);
  assert.equal(taskRow(id).status, 'new');
  ids.taskB = id;
});

test('аренда истекла: задание снова new, после 5 попыток — failed', async () => {
  const r = await call('GET', '/1c/tasks?wait=0');
  assert.deepEqual(r.body.tasks.map(t => t.id), [ids.taskB]);
  admin(`UPDATE "1c_tasks" SET lease_until = now() - interval '1 second' WHERE id = ${ids.taskB}`);
  await gw._minute();
  let row = taskRow(ids.taskB);
  assert.equal(row.status, 'new');
  assert.equal(row.attempts, 1);
  admin(`UPDATE "1c_tasks" SET status = 'taken', attempts = 4, lease_until = now() - interval '1 second' WHERE id = ${ids.taskB}`);
  await gw._minute();
  row = taskRow(ids.taskB);
  assert.equal(row.status, 'failed');
  assert.match(row.result.message, /5 попыток/);
});

test('копия: другая установка с тем же ключом — 409 moved_or_copied и тревога', async () => {
  n8nCalls.length = 0;
  const copy = { ...mod, guid: crypto.randomUUID(), fp: fp() };
  const r = await call('POST', '/1c/hello', { details: { computer: 'PC2' } }, copy);
  assert.equal(r.status, 409);
  assert.equal(r.body.reason, 'moved_or_copied');
  for (let i = 0; i < 30 && !n8nCalls.length; i++) await sleep(100);
  assert.equal(n8nCalls[0].path, '/webhook/1c-instance-alert');
  assert.equal(n8nCalls[0].body.kind, 'pending');
  assert.equal(admin(`SELECT status FROM "1c_instances" WHERE instance_guid = '${copy.guid}'`), 'pending');
  // Повтор той же копии — без новой тревоги.
  n8nCalls.length = 0;
  assert.equal((await call('POST', '/1c/hello', {}, copy)).status, 409);
  await sleep(300);
  assert.equal(n8nCalls.length, 0);
  // Действующая установка работает дальше.
  assert.equal((await call('POST', '/1c/hello', {})).status, 200);
});

test('seq разошёлся (восстановили из копии): 409, база на паузе, tasks — 423', async () => {
  n8nCalls.length = 0;
  const saved = mod.seq;
  mod.seq = saved + 5;
  const r = await call('POST', '/1c/hello', {});
  assert.equal(r.status, 409);
  assert.equal(r.body.reason, 'seq_mismatch');
  assert.equal(admin(`SELECT state FROM "1c_bases" WHERE id = ${ids.baseA}`), 'paused');
  for (let i = 0; i < 30 && !n8nCalls.length; i++) await sleep(100);
  assert.equal(n8nCalls[0].body.kind, 'seq_mismatch');
  mod.seq = saved;
  const h = await call('POST', '/1c/hello', {});
  assert.equal(h.status, 200);
  assert.equal(h.body.state, 'paused');
  const t = await call('GET', '/1c/tasks?wait=0');
  assert.equal(t.status, 423);
  assert.equal(t.body.error, 'base_paused');
  admin(`UPDATE "1c_bases" SET state = 'active' WHERE id = ${ids.baseA}`);
});

test('решение по тревоге: право, первый ответ закрывает у всех, переезд, копия, пауза', async () => {
  const user = (name, isAdmin) => Number(admin(
    `INSERT INTO "Users"(email, last_name, is_admin) VALUES ('${name}@example.test', '${name}', ${isAdmin}) RETURNING id`));
  const sa = user('Супер', 2); const ad = user('Админов', 1); const sn = user('Старший', 0);
  const pl = user('Простой', 0); const stranger = user('Чужой', 1);
  admin(`INSERT INTO "User_orgs"(user_id, org_id, docs_admin) VALUES
         (${ad}, ${ids.orgA}, false), (${sn}, ${ids.orgA2}, true), (${pl}, ${ids.orgA}, false)`);
  const card = (uid, kind, q) => Number(admin(
    `INSERT INTO "User_notifications"(user_id, admin_message, user_message, kind, question, question_state)
     VALUES (${uid}, 'Тревога', 'Тревога', '${kind}', '${JSON.stringify(q)}', 'open') RETURNING id`));
  const decide = async (uid, id, action) => {
    const r = await fetch(gwUrl + '/1c/app/decide', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jwt: `test-${uid}`, notification_id: id, action }) });
    return { status: r.status, body: await r.json() };
  };

  // Модуль на новом месте → pending и карточки.
  const moved = { ...mod, guid: crypto.randomUUID(), fp: fp(), seq: mod.seq };
  assert.equal((await call('POST', '/1c/hello', { details: { computer: 'NEW' } }, moved)).status, 409);
  const inst = Number(admin(`SELECT id FROM "1c_instances" WHERE instance_guid = '${moved.guid}'`));
  const q = { instance_id: inst, base_id: ids.baseA };
  const cSa = card(sa, '1c_move', q); const cAd = card(ad, '1c_move', q); const cSn = card(sn, '1c_move', q);
  const cPl = card(pl, '1c_move', q); const cSt = card(stranger, '1c_move', q);

  assert.equal((await decide(sn, cSn, 'nope')).status, 400);
  assert.equal((await decide(sn, cSn + 100000, 'move')).body.status, 'forbidden');   // не его карточка
  assert.equal((await decide(pl, cPl, 'move')).body.status, 'forbidden');          // простой пользователь
  assert.equal((await decide(stranger, cSt, 'move')).body.status, 'forbidden');    // админ не этой базы
  const bad = await fetch(gwUrl + '/1c/app/decide', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jwt: 'wrong', notification_id: cSn, action: 'move' }) });
  assert.equal(bad.status, 401);

  // Старший пользователь подтверждает переезд: карточки закрыты у всех, им сигнал.
  pushed.length = 0;
  const ok = await decide(sn, cSn, 'move');
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.status, 'done');
  assert.equal(admin(`SELECT status FROM "1c_instances" WHERE id = ${inst}`), 'active');
  assert.equal(admin(`SELECT count(*) FROM "1c_instances" WHERE base_id = ${ids.baseA} AND status = 'active'`), '1');
  assert.equal(admin(`SELECT decided_by FROM "1c_instances" WHERE id = ${inst}`), String(sn));
  assert.match(admin(`SELECT admin_message FROM "User_notifications" WHERE id = ${cAd}`), /переезд подтвердил Старший/);
  assert.equal(admin(`SELECT count(*) FROM "User_notifications" WHERE question_state = 'open' AND kind = '1c_move'`), '0');
  assert.deepEqual(pushed.map(p => p.uid).sort((a, b) => a - b), [sa, ad, sn, pl, stranger].sort((a, b) => a - b));
  assert.equal(pushed[0].payload.type, 'trigger!');

  // Суперадмин отвечает следом — «уже решил».
  const late = await decide(sa, cSa, 'copy');
  assert.equal(late.status, 200);
  assert.equal(late.body.success, false);
  assert.equal(late.body.status, 'already');
  assert.equal(late.body.answered_name, 'Старший');

  // Модуль на новом месте принимается с любым своим счётчиком один раз, дальше — обычный seq.
  moved.seq = 1000;
  const h = await call('POST', '/1c/hello', {}, moved);
  assert.equal(h.status, 200, JSON.stringify(h.body));
  assert.equal(h.body.next_seq, 1001);
  assert.equal((await call('POST', '/1c/hello', {}, moved)).status, 200);
  const old = { ...mod };
  assert.equal((await call('POST', '/1c/hello', {}, old)).status, 409);               // прежнее место списано
  assert.equal(admin(`SELECT status FROM "1c_instances" WHERE instance_guid = '${mod.guid}'`), 'pending');

  // Копия: прежнее место снова пришло → админ отклоняет его.
  const oldInst = Number(admin(`SELECT id FROM "1c_instances" WHERE instance_guid = '${mod.guid}'`));
  const cCopy = card(ad, '1c_move', { instance_id: oldInst, base_id: ids.baseA });
  assert.equal((await decide(ad, cCopy, 'copy')).body.status, 'done');
  assert.equal(admin(`SELECT status FROM "1c_instances" WHERE id = ${oldInst}`), 'rejected');
  assert.equal((await call('POST', '/1c/hello', {}, old)).body.reason, 'rejected');
  Object.assign(mod, moved);

  // Пауза: админ снимает, установка принимает разошедшийся счётчик один раз.
  admin(`UPDATE "1c_bases" SET state = 'paused' WHERE id = ${ids.baseA}`);
  const cP = card(ad, '1c_pause', { base_id: ids.baseA, instance_id: inst });
  const cP2 = card(sa, '1c_pause', { base_id: ids.baseA, instance_id: inst });
  assert.equal((await decide(ad, cP, 'move')).status, 400);
  assert.equal((await decide(ad, cP, 'resume')).body.status, 'done');
  assert.equal(admin(`SELECT state FROM "1c_bases" WHERE id = ${ids.baseA}`), 'active');
  assert.match(admin(`SELECT admin_message FROM "User_notifications" WHERE id = ${cP2}`), /паузу снял Админов/);
  mod.seq = 5;
  assert.equal((await call('POST', '/1c/hello', {})).status, 200);
  const good = mod.seq;
  mod.seq = 2;
  assert.equal((await call('POST', '/1c/hello', {})).status, 409);                     // второй раз — уже нет
  mod.seq = good;
  admin(`UPDATE "1c_bases" SET state = 'active' WHERE id = ${ids.baseA}`);
  // Карточка закрытой тревоги после смены состояния: решение не нужно.
  const cP3 = card(sa, '1c_pause', { base_id: ids.baseA, instance_id: inst });
  assert.equal((await decide(sa, cP3, 'resume')).body.status, 'stale');
  assert.equal(admin(`SELECT question_state FROM "User_notifications" WHERE id = ${cP3}`), 'stale');
});

test('статус 1С для приложения: свои организации, «Ждёт 1С», подробности суперадмину', async () => {
  const user = (name, isAdmin) => Number(admin(
    `INSERT INTO "Users"(email, last_name, is_admin) VALUES ('${name}@example.test', '${name}', ${isAdmin}) RETURNING id`));
  const member = user('Сотрудник', 0); const sa = user('Главный', 2);
  admin(`INSERT INTO "User_orgs"(user_id, org_id) VALUES (${member}, ${ids.orgA})`);
  const res = Number(admin(`INSERT INTO "Results"("ORG_ID", "RAW_ID") VALUES (${ids.orgA}, 555) RETURNING "Result_ID"`));
  const task = Number(admin(`INSERT INTO "1c_tasks"(base_id, org_id, kind, payload, result_id, status, available_at)
    VALUES (${ids.baseA}, ${ids.orgA}, 'post_document', '{}', ${res}, 'new', now() + interval '1 day') RETURNING id`));
  admin(`UPDATE "1c_bases" SET last_seen = localtimestamp WHERE id = ${ids.baseA}`);
  const status = async jwt => {
    const r = await fetch(gwUrl + '/1c/app/status', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jwt }) });
    return { status: r.status, body: await r.json() };
  };
  try {
    assert.equal((await status('wrong')).status, 401);

    const m = await status(`test-${member}`);
    assert.equal(m.status, 200, JSON.stringify(m.body));
    assert.deepEqual(m.body.orgs.map(o => o.org_id), [ids.orgA]);              // только своя организация
    assert.equal(m.body.orgs[0].online, true);
    assert.equal(m.body.orgs[0].transport, 'module');
    assert.equal(m.body.orgs[0].waiting, 1);
    assert.match(m.body.orgs[0].last_seen, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/);
    assert.deepEqual(m.body.waiting.map(w => [w.task_id, w.raw_id, w.result_id]), [[task, 555, res]]);
    assert.equal(m.body.bases, null);                                          // подробности — не ему
    assert.equal(m.body.superadmin, false);
    assert.equal(m.body.orgs[0].can_manage, false);                            // простой сотрудник

    admin(`UPDATE "1c_bases" SET last_seen = localtimestamp - interval '10 minutes' WHERE id = ${ids.baseA}`);
    assert.equal((await status(`test-${member}`)).body.orgs[0].online, false);

    // «Обновите модуль 1С»: задание ждёт сборку новее установленной (1.0.3).
    assert.equal(m.body.orgs[0].needs_build, null);
    const newer = Number(admin(`INSERT INTO "1c_tasks"(base_id, org_id, kind, payload, min_build, status, available_at)
      VALUES (${ids.baseA}, ${ids.orgA}, 'post_document', '{}', '1.0.10', 'new', now() + interval '1 day') RETURNING id`));
    try {
      const nb = (await status(`test-${member}`)).body.orgs[0];
      assert.equal(nb.module_build, '1.0.3');
      assert.equal(nb.needs_build, '1.0.10');                                  // 1.0.10 новее 1.0.3
      assert.equal(nb.build_waiting, 1);
      // Модуль старше общего порога MIN_BUILD_1C (1.0.2): ждут все задания.
      admin(`UPDATE "1c_bases" SET module_build = '1.0.1' WHERE id = ${ids.baseA}`);
      const old = (await status(`test-${member}`)).body.orgs[0];
      assert.equal(old.needs_build, '1.0.10');
      assert.equal(old.build_waiting, 2);
      admin(`UPDATE "1c_tasks" SET status = 'cancelled' WHERE id = ${newer}`);
      const low = (await status(`test-${member}`)).body.orgs[0];
      assert.equal(low.needs_build, '1.0.2');
      assert.equal(low.build_waiting, 1);
    } finally {
      admin(`UPDATE "1c_tasks" SET status = 'cancelled' WHERE id = ${newer}`);
      admin(`UPDATE "1c_bases" SET module_build = '1.0.3' WHERE id = ${ids.baseA}`);
    }

    const s = await status(`test-${sa}`);
    assert.ok(s.body.orgs.length >= 3);                                        // суперадмин — все с базой
    const a = s.body.bases.find(b => b.base_id === ids.baseA);
    const h = s.body.bases.find(b => b.base_id === ids.baseH);
    assert.equal(a.queued >= 1, true);
    assert.equal(a.online, false);
    assert.ok(a.instance && a.instance.id);
    assert.equal(h.online, null);                                              // у http модуля нет
  } finally {
    admin(`UPDATE "1c_tasks" SET status = 'cancelled' WHERE id = ${task}`);
    admin(`UPDATE "1c_bases" SET last_seen = localtimestamp WHERE id = ${ids.baseA}`);
  }
});

test('раздел «1С»: код подключения создаёт базу, пауза, переезд, проведение, право', async () => {
  const user = (name, isAdmin) => Number(admin(
    `INSERT INTO "Users"(email, last_name, is_admin) VALUES ('${name}@example.test', '${name}', ${isAdmin}) RETURNING id`));
  const ad = user('АдминНовой', 1); const sn = user('СтаршийНовой', 0); const pl = user('ПростойНовой', 0);
  const org = Number(admin(`INSERT INTO "My Organizations"("Title_ORG","INN_ORG") VALUES ('ООО Новая','7700000099') RETURNING "ID"`));
  admin(`INSERT INTO "User_orgs"(user_id, org_id, docs_admin) VALUES (${ad}, ${org}, false), (${sn}, ${org}, true), (${pl}, ${org}, false)`);
  const manage = async (uid, action, extra = {}) => {
    const r = await fetch(gwUrl + '/1c/app/manage', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jwt: `test-${uid}`, org_id: org, action, ...extra }) });
    return { status: r.status, body: await r.json() };
  };
  const st = async uid => {
    const r = await fetch(gwUrl + '/1c/app/status', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jwt: `test-${uid}` }) });
    return (await r.json()).orgs.find(o => o.org_id === org);
  };

  // Без базы: организация в статусе с base_id null, старшему можно управлять, простому — нет.
  assert.equal((await st(sn)).base_id, null);
  assert.equal((await st(sn)).can_manage, true);
  assert.equal((await st(pl)).can_manage, false);
  assert.equal((await manage(pl, 'pair_code')).body.status, 'forbidden');
  assert.equal((await manage(sn, 'pause')).body.status, 'stale');               // базы ещё нет
  assert.equal((await manage(sn, 'nope')).status, 400);

  // Проведение: базы не требует; простой — нельзя; тот же режим — stale; неверный — 400.
  assert.equal((await st(sn)).post_mode, 'always');
  assert.equal((await manage(pl, 'post_mode', { post_mode: 'never' })).body.status, 'forbidden');
  assert.equal((await manage(sn, 'post_mode', { post_mode: 'sometimes' })).status, 400);
  const pm = await manage(sn, 'post_mode', { post_mode: 'clean_only' });
  assert.equal(pm.body.status, 'done', JSON.stringify(pm.body));
  assert.match(pm.body.message, /только документы без замечаний/);
  assert.equal(admin(`SELECT post_mode FROM "My Organizations" WHERE "ID" = ${org}`), 'clean_only');
  assert.equal((await manage(sn, 'post_mode', { post_mode: 'clean_only' })).body.status, 'stale');
  assert.equal((await st(sn)).post_mode, 'clean_only');

  // Код подключения: база создаётся со связью module, код подключает модуль.
  const c = await manage(sn, 'pair_code', { hosting: 'client' });
  assert.equal(c.status, 200, JSON.stringify(c.body));
  assert.match(c.body.code, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  assert.equal(c.body.expires_in, 600);
  const base = c.body.base_id;
  assert.equal(admin(`SELECT transport || ' ' || hosting || ' ' || state FROM "1c_bases" WHERE id = ${base}`), 'module client active');
  assert.equal(admin(`SELECT base_id FROM "My Organizations" WHERE "ID" = ${org}`), String(base));
  assert.equal(admin(`SELECT count(*) FROM "1c_pair_codes" WHERE base_id = ${base} AND code_hash ~ '^[0-9a-f]{64}$'`), '1');
  const nm = { guid: crypto.randomUUID(), fp: fp(), build: '1.0.3' };
  const p = await call('POST', '/1c/pair', { code: c.body.code, instance_guid: nm.guid, fingerprint: nm.fp }, {});
  assert.equal(p.status, 200, JSON.stringify(p.body));
  assert.equal(admin(`SELECT status FROM "1c_instances" WHERE instance_guid = '${nm.guid}'`), 'active');

  // Пауза: админ ставит, остальные (старший, суперадмины) получают уведомление и сигнал.
  pushed.length = 0;
  const pz = await manage(ad, 'pause');
  assert.equal(pz.body.status, 'done', JSON.stringify(pz.body));
  assert.equal(admin(`SELECT state FROM "1c_bases" WHERE id = ${base}`), 'paused');
  assert.match(admin(`SELECT admin_message FROM "User_notifications" WHERE user_id = ${sn} ORDER BY id DESC LIMIT 1`), /Пауза 1С «ООО Новая»: поставил АдминНовой/);
  assert.equal(admin(`SELECT count(*) FROM "User_notifications" WHERE user_id = ${ad} AND admin_message LIKE 'Пауза 1С%'`), '0');
  assert.equal(admin(`SELECT count(*) FROM "User_notifications" WHERE user_id = ${pl}`), '0');
  assert.ok(pushed.some(x => x.uid === sn && x.payload.type === 'trigger!'));
  assert.equal((await manage(ad, 'pause')).body.status, 'stale');

  // Снять паузу: карточки «на паузе» закрываются у всех.
  const card = Number(admin(`INSERT INTO "User_notifications"(user_id, admin_message, user_message, kind, question, question_state)
    VALUES (${ad}, 'Тревога', 'Тревога', '1c_pause', '{"base_id": ${base}}', 'open') RETURNING id`));
  assert.equal((await manage(sn, 'resume')).body.status, 'done');
  assert.equal(admin(`SELECT state FROM "1c_bases" WHERE id = ${base}`), 'active');
  assert.equal(admin(`SELECT question_state FROM "User_notifications" WHERE id = ${card}`), 'stale');
  assert.equal(admin(`SELECT seq_resync FROM "1c_instances" WHERE instance_guid = '${nm.guid}'`), 't');

  // Переезд, затем подключение по новому коду заканчивает его.
  assert.equal((await manage(ad, 'migrate')).body.status, 'done');
  assert.equal(admin(`SELECT state FROM "1c_bases" WHERE id = ${base}`), 'migrating');
  assert.equal((await manage(ad, 'migrate')).body.status, 'stale');
  const c2 = await manage(ad, 'pair_code');
  assert.equal(c2.body.base_id, base);                                          // база та же
  assert.match(admin(`SELECT admin_message FROM "User_notifications" WHERE user_id = ${sn} ORDER BY id DESC LIMIT 1`), /Код подключения 1С «ООО Новая» выдал АдминНовой/);
  const nm2 = { guid: crypto.randomUUID(), fp: fp() };
  assert.equal((await call('POST', '/1c/pair', { code: c2.body.code, instance_guid: nm2.guid, fingerprint: nm2.fp }, {})).status, 200);

  // С базой о смене проведения узнают остальные.
  assert.equal((await manage(ad, 'post_mode', { post_mode: 'never' })).body.status, 'done');
  assert.match(admin(`SELECT admin_message FROM "User_notifications" WHERE user_id = ${sn} ORDER BY id DESC LIMIT 1`), /Проведение в 1С «ООО Новая»: не проводить/);
  assert.equal(admin(`SELECT state FROM "1c_bases" WHERE id = ${base}`), 'active');
  assert.equal(admin(`SELECT status FROM "1c_instances" WHERE instance_guid = '${nm.guid}'`), 'retired');
});

test('диспетчер http: успех → done, ответ 1С разобран', async () => {
  pushed.length = 0;
  oneCReply = { status: 200, body: '{"response":200,"error":false,"message":"Документ успешно создан; id 11111111-2222-3333-4444-555555555555 number 0001-17"}' };
  const id = addTask(ids.baseH, ids.orgH);
  gw._dispatcher.start();
  for (let i = 0; i < 50 && taskRow(id).status !== 'done'; i++) await sleep(100);
  const row = taskRow(id);
  assert.equal(row.status, 'done');
  assert.equal(row.result.document_id, '11111111-2222-3333-4444-555555555555');
  assert.equal(row.result.number, '0001-17');
  assert.equal(row.result.transport, 'http');
  assert.equal(row.taken_by, null);
  const c = oneCCalls.at(-1);
  assert.equal(c.path, '/pubH/hs/Purchases/Purchases_Loading');
  assert.equal(c.auth, 'Basic ' + Buffer.from('u:p').toString('base64'));
  assert.deepEqual(JSON.parse(c.body), { doc: 'x' });
  assert.equal(pushed[0].payload.ok, true);
});

test('диспетчер http: отказ 1С → failed с человеческим текстом', async () => {
  oneCReply = { status: 200, body: JSON.stringify({ response: 400, error: true, message: '; id 00000000-0000-0000-0000-000000000000 number 8 результат не создан Ошибка при заполнении: {II HTTPСервис.II_Purchases.Модуль(4518)}: Не найден контрагент' }) };
  const id = addTask(ids.baseH, ids.orgH);
  gw._dispatcher.wake(ids.baseH);
  for (let i = 0; i < 50 && taskRow(id).status === 'new'; i++) await sleep(100);
  for (let i = 0; i < 20 && taskRow(id).status === 'taken'; i++) await sleep(100);
  const row = taskRow(id);
  assert.equal(row.status, 'failed');
  assert.equal(row.result.message, 'Не найден контрагент');
  assert.equal(row.result.document_id, null);
});

test('диспетчер http: 1С не ответила → задание ждёт, не failed', async () => {
  oneCReply = { status: 503, body: '<html>busy</html>' };
  const id = addTask(ids.baseH, ids.orgH);
  gw._dispatcher.wake(ids.baseH);
  for (let i = 0; i < 50 && !(taskRow(id).result || {}).unreachable; i++) await sleep(100);
  const row = taskRow(id);
  assert.equal(row.status, 'new');
  assert.equal(row.result.unreachable, 1);
  assert.equal(admin(`SELECT available_at > now() FROM "1c_tasks" WHERE id = ${id}`), 't');
  gw._dispatcher.stop();
});

test('диспетчер http: новый контрагент заводится в том же задании', async () => {
  oneCReply = { status: 200, body: '{"response":200,"error":false,"message":"; id 22222222-2222-3333-4444-555555555555 number 18 Успешно"}' };
  oneCCalls.length = 0;
  const doc = { doc: 'ПоступлениеНаРасчетныйСчет', number: '18',
    cp: { mode: 'new', name: 'Ромашка, ООО', name_full: 'ООО «Ромашка»', inn: '7814146280', kpp: '781401001',
      category: 'Юридическое лицо', account: '40702810000000000001', bik: '044030653' } };
  const id = addTask(ids.baseH, ids.orgH, { payload: [doc] });
  gw._dispatcher.start();
  const row = await waitStatus(id);
  assert.equal(row.status, 'done', JSON.stringify(row.result));
  assert.equal(oneCCalls.length, 2);
  assert.equal(oneCCalls[0].path, '/pubH/hs/Contractors/Contractors_Loading');
  const cb = JSON.parse(oneCCalls[0].body)[0];
  assert.deepEqual([cb.id, cb.inn, cb.kpp, cb.rchMainNumber, cb.rchMainBIK, cb.nameFull], ['', '7814146280', '781401001', '40702810000000000001', '044030653', 'ООО «Ромашка»']);
  const sent = JSON.parse(oneCCalls[1].body)[0];
  assert.equal(sent.contractorid, '98e00757-f878-11f1-aa4c-345a60698421');
  assert.equal(sent.cp, undefined);
  assert.equal(sent.INN_CP, '7814146280');
  assert.deepEqual(row.result.created.contractors[0].action, 'created');
  gw._dispatcher.stop();
});

test('диспетчер http: контрагент из 1С — без Contractors_Loading; ошибка заполнения — отказ до 1С', async () => {
  oneCCalls.length = 0;
  gw._dispatcher.start();
  const id = addTask(ids.baseH, ids.orgH, { payload: [{ doc: 'x', contractorid: 'old', cp: { mode: 'existing', id: '33333333-2222-3333-4444-555555555555' } }] });
  assert.equal((await waitStatus(id)).status, 'done');
  assert.equal(oneCCalls.length, 1);
  assert.equal(JSON.parse(oneCCalls[0].body)[0].contractorid, '33333333-2222-3333-4444-555555555555');

  oneCCalls.length = 0;
  const bad = addTask(ids.baseH, ids.orgH, { payload: [{ doc: 'x', cp: { mode: 'new', name_full: 'ИП Иванов', inn: '123', account: '40802810000000000001' } }] });
  const row = await waitStatus(bad);
  assert.equal(row.status, 'failed');
  assert.match(row.result.message, /ИНН контрагента «123»/);
  assert.equal(oneCCalls.length, 0);

  contractorReply = { status: 200, body: '{"response":200,"error":true,"message":"; не заполнен ИНН, контрагент не найден по наименованию, создание пропущено результат не создан"}' };
  const refused = addTask(ids.baseH, ids.orgH, { payload: [{ doc: 'x', cp: { mode: 'new', name_full: 'Неизвестный' } }] });
  const r2 = await waitStatus(refused);
  assert.equal(r2.status, 'failed');
  assert.match(r2.result.message, /^Контрагент не заведён в 1С: /);
  assert.equal(oneCCalls.length, 1);
  gw._dispatcher.stop();
});

test('диспетчер http: в результате код и тело ответа 1С', async () => {
  oneCReply = { status: 200, body: '"{\\"response\\":200,\\"error\\":false,\\"message\\":\\"; id 44444444-2222-3333-4444-555555555555 number 5 Успешно\\"}"' };
  gw._dispatcher.start();
  const id = addTask(ids.baseH, ids.orgH);
  const row = await waitStatus(id);
  assert.equal(row.status, 'done');
  assert.equal(row.result.http_status, 200);
  assert.deepEqual(row.result.answer, { response: 200, error: false, message: '; id 44444444-2222-3333-4444-555555555555 number 5 Успешно' });

  // 409 у документа — «уже был в 1С», успех (записка Яры о b12): в теле error: true, code может не быть
  oneCReply = { status: 409, body: '{"response":409,"error":true,"message":"Часть платежей уже была в базе"}' };
  const dup = addTask(ids.baseH, ids.orgH);
  const r2 = await waitStatus(dup);
  assert.equal(r2.status, 'done', JSON.stringify(r2.result));
  assert.equal(r2.result.message, 'Документ уже был в 1С');
  assert.equal(r2.result.http_status, 409);
  assert.equal(r2.result.answer.error, true);

  // у action 409 — отказ (закрытие месяца уже идёт)
  oneCReply = { status: 409, body: '{"response":409,"error":true,"message":"Закрытие уже идёт"}' };
  const act = addTask(ids.baseH, ids.orgH, { kind: 'action', payload: { action: 'close_month', month: '2026-11' } });
  const r3 = await waitStatus(act);
  assert.equal(r3.status, 'failed');
  assert.equal(r3.result.http_status, 409);
  gw._dispatcher.stop();
});

test('диспетчер http: requested_id нового контрагента — в created.contractors, повтор в пачке — requested_ids', async () => {
  contractorReply = { status: 200, body: '{"response":200,"error":false,"message":"; id 98e00757-f878-11f1-aa4c-345a60698421 inn 7814146280 результат создан Успешно "}' };
  oneCReply = { status: 200, body: '{"response":200,"error":false,"message":"; id 22222222-2222-3333-4444-555555555555 number 18 Успешно"}' };
  oneCCalls.length = 0;
  gw._dispatcher.start();
  const cp = (id) => ({ mode: 'new', id, name: 'Ромашка', name_full: 'ООО «Ромашка»', inn: '7814146280', kpp: '781401001' });
  const r1 = '8f4db934-9de9-53f4-9515-863cbe699e06';
  const r2 = '9f4db934-9de9-53f4-9515-863cbe699e07';
  const id = addTask(ids.baseH, ids.orgH, { payload: [{ doc: 'a', cp: cp(r1.toUpperCase()) }, { doc: 'b', cp: cp(r2) }] });
  const row = await waitStatus(id);
  assert.equal(row.status, 'done', JSON.stringify(row.result));
  assert.equal(row.result.created.contractors.length, 1);
  const c = row.result.created.contractors[0];
  assert.equal(c.id, '98e00757-f878-11f1-aa4c-345a60698421');
  assert.equal(c.requested_id, r1);
  assert.deepEqual(c.requested_ids, [r1, r2]);
  assert.equal(JSON.parse(oneCCalls[0].body)[0].id, '');            // в 1С id по-прежнему не передаём
  // два документа — задание из шагов: контрагент заводится один раз, документы идут по одному
  assert.equal(oneCCalls.filter((x) => /Contractors_Loading/.test(x.path)).length, 1);
  const sent = oneCCalls.filter((x) => /Purchases_Loading/.test(x.path)).map((x) => JSON.parse(x.body)[0]);
  assert.deepEqual(sent.map((d) => d.contractorid), [c.id, c.id]);

  const one = addTask(ids.baseH, ids.orgH, { kind: 'create_contractor', payload: { cp: cp(r1) } });
  const r = await waitStatus(one);
  assert.equal(r.status, 'done');
  assert.equal(r.result.created.contractors[0].requested_id, r1);
  assert.equal(r.result.created.contractors[0].requested_ids, undefined);

  // без id или не GUID — поля нет
  const none = addTask(ids.baseH, ids.orgH, { kind: 'create_contractor', payload: { cp: cp('abc') } });
  assert.equal((await waitStatus(none)).result.created.contractors[0].requested_id, undefined);
  gw._dispatcher.stop();
});

test('010: настоящий id нового контрагента — в CounterParties, Results и счета, и в строки, записанные позже', async () => {
  const real = '7a000000-0000-4000-8000-000000000001';
  contractorReply = { status: 200, body: `{"response":200,"error":false,"message":"; id ${real} inn 7814146281 найден Успешно "}` };
  oneCReply = { status: 200, body: '{"response":200,"error":false,"message":"; id 33333333-2222-3333-4444-555555555555 number 19 Успешно"}' };
  gw._dispatcher.start();
  const rid = 'a1000000-0000-5000-8000-000000000001';
  const before = Number(admin(`INSERT INTO "Results"("ORG_ID", "RAW_ID", status, "CP_ID") VALUES (${ids.orgH}, 9101, 1, '${rid}') RETURNING "Result_ID"`));
  admin(`INSERT INTO "CounterParty_accounts"("ORG_ID", "CP_ID", "BankAccount", "BIC") VALUES (${ids.orgH}, '${rid}', '40702810000000000009', '044525000')`);
  const id = addTask(ids.baseH, ids.orgH, { payload: [{ doc: 'a', contractorid: rid,
    cp: { mode: 'new', id: rid, name: 'Лютик', name_full: 'ООО «Лютик»', inn: '7814146281', kpp: '781401001',
          account: '40702810000000000001', bik: '044525225' } }] });
  const row = await waitStatus(id);
  assert.equal(row.status, 'done', JSON.stringify(row.result));
  assert.equal(row.result.created.contractors[0].action, 'found');
  assert.equal(admin(`SELECT cp_id || ' ' || task_id FROM "1c_cp_map" WHERE requested_id = '${rid}'`), `${real} ${id}`);
  assert.equal(admin(`SELECT "CP_ID" FROM "Results" WHERE "Result_ID" = ${before}`), real);
  assert.equal(admin(`SELECT "INN_CP" || ' ' || "KPP_CP" || ' ' || ("ORG_ID" @> ARRAY['${ids.orgH}']) FROM "CounterParties" WHERE "ID" = '${real}'`), '7814146281 781401001 true');
  assert.equal(admin(`SELECT count(*) FROM "CounterParty_accounts" WHERE "CP_ID" = '${rid}'`), '0');
  assert.equal(admin(`SELECT string_agg("BankAccount", ',' ORDER BY "BankAccount") FROM "CounterParty_accounts" WHERE "CP_ID" = '${real}'`),
    '40702810000000000001,40702810000000000009');
  // n8n дождался ответа и пишет строку уже после него — триггер ставит настоящий id
  const after = Number(admin(`INSERT INTO "Results"("ORG_ID", "RAW_ID", status, "CP_ID") VALUES (${ids.orgH}, 9102, 2, '${rid}') RETURNING "Result_ID"`));
  assert.equal(admin(`SELECT "CP_ID" FROM "Results" WHERE "Result_ID" = ${after}`), real);
  // повтор подстановки ничего не ломает
  assert.equal(admin(`SELECT "1c_cp_apply"(${id})`), '1');
  gw._dispatcher.stop();
});

test('диспетчер http: временный id нового контрагента в строках авансового отчёта — настоящий, и из "1c_cp_map"', async () => {
  const real = '7a000000-0000-4000-8000-000000000002';
  contractorReply = { status: 200, body: `{"response":200,"error":false,"message":"; id ${real} inn 7814146282 результат создан Успешно "}` };
  oneCReply = { status: 200, body: '{"response":200,"error":false,"message":"; id 44444444-2222-3333-4444-555555555555 number 20 Успешно"}' };
  oneCCalls.length = 0;
  gw._dispatcher.start();
  const rid = 'a1000000-0000-5000-8000-000000000002';
  const other = '98e00757-f878-11f1-aa4c-345a60698421';
  const ao = (cid) => ({ doc: 'АвансовыйОтчет', id: '55555555-0000-4000-8000-000000000001',
    Transcript: [{ ts: 'ОплатаПоставщикам', contractorid: cid }, { ts: 'Прочее', contractorid: other }] });
  const id = addTask(ids.baseH, ids.orgH, { payload: [
    { doc: 'Поступление', contractorid: rid, cp: { mode: 'new', id: rid, name: 'Василёк', name_full: 'ООО «Василёк»', inn: '7814146282', kpp: '781401001' } },
    ao(rid)] });
  const row = await waitStatus(id);
  assert.equal(row.status, 'done', JSON.stringify(row.result));
  const sent = oneCCalls.filter((x) => /Purchases_Loading/.test(x.path)).map((x) => JSON.parse(x.body)[0]);
  assert.equal(sent[0].contractorid, real);
  assert.deepEqual(sent[1].Transcript.map((r) => r.contractorid), [real, other]);
  assert.equal(admin(`SELECT payload -> 1 -> 'Transcript' -> 0 ->> 'contractorid' FROM "1c_tasks" WHERE id = ${id}`), rid);
  // отдельное задание позже (старая цепочка: отчёт после поступления) — id из "1c_cp_map"
  oneCCalls.length = 0;
  const r2 = await waitStatus(addTask(ids.baseH, ids.orgH, { payload: ao(rid.toUpperCase()) }));
  assert.equal(r2.status, 'done', JSON.stringify(r2.result));
  const b2 = JSON.parse(oneCCalls[0].body);
  assert.equal((Array.isArray(b2) ? b2[0] : b2).Transcript[0].contractorid, real);
  gw._dispatcher.stop();
});

test('диспетчер http: create_contractor — Contractors_Loading, id контрагента в document_id', async () => {
  contractorReply = { status: 200, body: '{"response":200,"error":false,"message":"; id 98e00757-f878-11f1-aa4c-345a60698421 inn 7814146280 результат создан Успешно "}' };
  oneCCalls.length = 0;
  gw._dispatcher.start();
  const id = addTask(ids.baseH, ids.orgH, { kind: 'create_contractor',
    payload: { cp: { mode: 'new', name: 'Ромашка', name_full: 'ООО «Ромашка»', inn: '7814146280', kpp: '781401001', category: 'Юридическое лицо' } } });
  const row = await waitStatus(id);
  assert.equal(row.status, 'done', JSON.stringify(row.result));
  assert.equal(row.result.document_id, '98e00757-f878-11f1-aa4c-345a60698421');
  assert.equal(row.result.created.contractors[0].action, 'created');
  assert.equal(oneCCalls.length, 1);
  assert.equal(oneCCalls[0].path, '/pubH/hs/Contractors/Contractors_Loading');
  assert.equal(JSON.parse(oneCCalls[0].body)[0].nameFull, 'ООО «Ромашка»');

  oneCCalls.length = 0;
  const bad = addTask(ids.baseH, ids.orgH, { kind: 'create_contractor', payload: { mode: 'new', name_full: 'X', inn: '12' } });
  assert.match((await waitStatus(bad)).result.message, /ИНН контрагента «12»/);
  assert.equal(oneCCalls.length, 0);
  gw._dispatcher.stop();
});

test('диспетчер http: advance_settle — 200 settled и 409 успех, иначе отказ с текстом 1С', async () => {
  oneCCalls.length = 0;
  gw._dispatcher.start();
  const body = { action: 'advance_settle', ao_id: '55555555-2222-3333-4444-555555555555', mode: 'cash', topup: '84.01' };
  oneCReply = { status: 200, body: '{"settled":true,"rko":{"number":"12"},"shortage":0}' };
  const a = await waitStatus(addTask(ids.baseH, ids.orgH, { kind: 'advance_settle', payload: body }));
  assert.equal(a.status, 'done', JSON.stringify(a.result));
  assert.equal(a.result.answer.rko.number, '12');
  assert.equal(oneCCalls[0].path, '/pubH/hs/Purchases/Purchases_Loading');
  assert.deepEqual(JSON.parse(oneCCalls[0].body), body);

  oneCReply = { status: 409, body: '{"settled":true,"rko":{"number":"12"}}' };
  assert.equal((await waitStatus(addTask(ids.baseH, ids.orgH, { kind: 'advance_settle', payload: body }))).status, 'done');

  oneCReply = { status: 200, body: '{"settled":false,"message":"Не хватает наличных: 150,00"}' };
  const c = await waitStatus(addTask(ids.baseH, ids.orgH, { kind: 'advance_settle', payload: body }));
  assert.equal(c.status, 'failed');
  assert.equal(c.result.message, 'Не хватает наличных: 150,00');
  gw._dispatcher.stop();
});

test('диспетчер http: задание из шагов (чек одним заданием) — по шагам, отказ останавливает, обрыв — повтор с места', async () => {
  oneCCalls.length = 0;
  gw._dispatcher.start();
  const ao = '66666666-2222-3333-4444-555555555555';
  const steps = [
    { doc: 'ПоступлениеТоваровУслуг', id: '77777777-2222-3333-4444-555555555555', number: '5', contractorid: '98e00757-f878-11f1-aa4c-345a60698421' },
    { doc: 'АвансовыйОтчет', id: ao, number: '' },
    { action: 'advance_settle', ao_id: ao, mode: 'cash', topup: '84.01' },
  ];
  const ok = (id, n) => ({ status: 200, body: JSON.stringify({ response: 200, error: false, message: `Документ успешно создан; id ${id} number ${n}` }) });
  oneCReply = (req, body) => {
    const b = JSON.parse(body);
    if (!Array.isArray(b)) return { status: 200, body: '{"settled":true,"rko":{"number":"31"},"shortage":0}' };
    return b[0].doc === 'АвансовыйОтчет' ? ok(ao, 'АО-9') : ok(steps[0].id, '0005');
  };
  const a = await waitStatus(addTask(ids.baseH, ids.orgH, { kind: 'post_document', payload: steps }));
  assert.equal(a.status, 'done', JSON.stringify(a.result));
  assert.equal(oneCCalls.length, 3);
  assert.equal(JSON.parse(oneCCalls[1].body)[0].doc, 'АвансовыйОтчет');
  assert.deepEqual(JSON.parse(oneCCalls[2].body), steps[2]);
  assert.equal(a.result.document_id, steps[0].id);
  assert.deepEqual(a.result.steps.map((x) => x.ok), [true, true, true]);
  assert.equal(a.result.steps[1].number, 'АО-9');
  assert.equal(a.result.steps[2].rko.number, '31');

  // Отказ второго шага: третий не вызывается, номер шага в тексте.
  oneCCalls.length = 0;
  oneCReply = (req, body) => {
    const b = JSON.parse(body);
    if (Array.isArray(b) && b[0].doc === 'АвансовыйОтчет') {
      return { status: 200, body: JSON.stringify({ response: 400, error: true, message: 'результат не создан Ошибка: не указано подотчётное лицо' }) };
    }
    return ok(steps[0].id, '0005');
  };
  const f = await waitStatus(addTask(ids.baseH, ids.orgH, { kind: 'post_document', payload: steps }));
  assert.equal(f.status, 'failed');
  assert.equal(f.result.failed_step, 2);
  assert.match(f.result.message, /^Шаг 2 \(АвансовыйОтчет\): .*подотчётное лицо/);
  assert.equal(oneCCalls.length, 2);

  // 1С не ответила на погашении: задание отложено, выполненные шаги сохранены; повтор — только погашение.
  oneCCalls.length = 0;
  let settleDown = true;
  oneCReply = (req, body) => {
    const b = JSON.parse(body);
    if (!Array.isArray(b)) return settleDown ? { status: 503, body: '<html>busy</html>' } : { status: 409, body: '{"settled":true,"rko":{"number":"31"}}' };
    return b[0].doc === 'АвансовыйОтчет' ? ok(ao, 'АО-9') : ok(steps[0].id, '0005');
  };
  const id = addTask(ids.baseH, ids.orgH, { kind: 'post_document', payload: steps });
  for (let i = 0; i < 100 && oneCCalls.length < 3; i++) await new Promise((r) => setTimeout(r, 50));
  await new Promise((r) => setTimeout(r, 200));
  const mid = JSON.parse(admin(`SELECT row_to_json(t) FROM (SELECT status, result FROM "1c_tasks" WHERE id = ${id}) t`));
  assert.equal(mid.status, 'new');
  assert.deepEqual(mid.result.steps.map((x) => x.step), [1, 2]);
  settleDown = false;
  oneCCalls.length = 0;
  admin(`UPDATE "1c_tasks" SET available_at = now() WHERE id = ${id}`);
  const r = await waitStatus(id);
  assert.equal(r.status, 'done', JSON.stringify(r.result));
  assert.equal(oneCCalls.length, 1);
  assert.equal(JSON.parse(oneCCalls[0].body).action, 'advance_settle');
  assert.deepEqual(r.result.steps.map((x) => x.step), [1, 2, 3]);
  gw._dispatcher.stop();
  oneCReply = { status: 200, body: '{"response":200,"error":false,"message":"Документ успешно создан; id 11111111-2222-3333-4444-555555555555 number 0001-17"}' };
});

test('диспетчер http: action — тело как есть, успех по коду ниже 400, без action отказ', async () => {
  oneCCalls.length = 0;
  gw._dispatcher.start();
  const body = { action: 'contracts', contractor_id: '77777777-2222-3333-4444-555555555555', operation: 'credit' };
  oneCReply = { status: 200, body: '{"contracts":[{"id":"c1","number":"12"}],"message":"найдено 1"}' };
  const a = await waitStatus(addTask(ids.baseH, ids.orgH, { kind: 'action', payload: body }));
  assert.equal(a.status, 'done', JSON.stringify(a.result));
  assert.equal(a.result.http_status, 200);
  assert.equal(a.result.answer.contracts[0].number, '12');
  assert.equal(oneCCalls[0].path, '/pubH/hs/Purchases/Purchases_Loading');
  assert.deepEqual(JSON.parse(oneCCalls[0].body), body);

  oneCReply = { status: 400, body: '{"message":"Неизвестное действие"}' };
  const b = await waitStatus(addTask(ids.baseH, ids.orgH, { kind: 'action', payload: body }));
  assert.equal(b.status, 'failed');
  assert.equal(b.result.message, 'Неизвестное действие');
  assert.equal(b.result.http_status, 400);

  oneCCalls.length = 0;
  const c = await waitStatus(addTask(ids.baseH, ids.orgH, { kind: 'action', payload: { contractor_id: 'x' } }));
  assert.equal(c.status, 'failed');
  assert.match(c.result.message, /без поля action/);
  assert.equal(oneCCalls.length, 0);
  gw._dispatcher.stop();
});

test('диспетчер http: payroll — тело как есть в Payrolls_Loading, read — GET по разрешённому пути', async () => {
  oneCCalls.length = 0;
  gw._dispatcher.start();
  const body = [{ doc: 'Отпуск', Employeeid: 'e1', start: '01.12.2026 0:00:00', end: '14.12.2026 0:00:00' }];
  oneCReply = { status: 200, body: '\uFEFF{"message":"; id 88888888-2222-3333-4444-555555555555 number 7 результат создан Успешно","vacation":{"number":"7"}}' };
  const a = await waitStatus(addTask(ids.baseH, ids.orgH, { kind: 'payroll', payload: body }));
  assert.equal(a.status, 'done', JSON.stringify(a.result));
  assert.equal(a.result.answer.vacation.number, '7');
  assert.equal(oneCCalls[0].path, '/pubH/hs/Payroll/Payrolls_Loading');
  assert.equal(oneCCalls[0].method, 'POST');
  assert.deepEqual(JSON.parse(oneCCalls[0].body), body);

  oneCCalls.length = 0;
  oneCReply = { status: 200, body: '{"Employees":[{"id":"e1","name":"Иванов И. И."}]}' };
  const b = await waitStatus(addTask(ids.baseH, ids.orgH, { kind: 'read',
    payload: { path: 'Employees', query: { working: 1, inn: '7700000003', kpp: '' } } }));
  assert.equal(b.status, 'done', JSON.stringify(b.result));
  assert.equal(b.result.answer.Employees[0].id, 'e1');
  assert.equal(oneCCalls[0].method, 'GET');
  // jsonb хранит ключи по-своему — порядок параметров не важен
  assert.equal(oneCCalls[0].path, '/pubH/hs/Employees?inn=7700000003&working=1');
  assert.equal(oneCCalls[0].body, '');

  oneCCalls.length = 0;
  oneCReply = { status: 404, body: '{"message":"Документ не найден"}' };
  const c = await waitStatus(addTask(ids.baseH, ids.orgH, { kind: 'read', payload: { path: 'Payroll/88888888-2222-3333-4444-555555555555' } }));
  assert.equal(c.status, 'failed');
  assert.equal(c.result.http_status, 404);
  assert.equal(oneCCalls[0].path, '/pubH/hs/Payroll/88888888-2222-3333-4444-555555555555');

  oneCCalls.length = 0;
  const d = await waitStatus(addTask(ids.baseH, ids.orgH, { kind: 'read', payload: { path: 'Purchases/../Admin' } }));
  assert.equal(d.status, 'failed');
  assert.match(d.result.message, /не из разрешённых/);
  const e = await waitStatus(addTask(ids.baseH, ids.orgH, { kind: 'read', payload: { path: 'Payrolls', query: { 'a&b': 1 } } }));
  assert.equal(e.status, 'failed');
  assert.equal(oneCCalls.length, 0);

  // Сборка модуля (min_build) диспетчеру http не помеха: в опубликованных сервисах модуля нет.
  oneCReply = { status: 200, body: '[{"Payrolls":[{"id":"p1"}]}]' };
  const f = await waitStatus(addTask(ids.baseH, ids.orgH, { kind: 'read', minBuild: '2026-12-23-b8', payload: { path: 'Payrolls' } }));
  assert.equal(f.status, 'done', JSON.stringify(f.result));
  assert.equal(f.result.answer[0].Payrolls[0].id, 'p1');
  gw._dispatcher.stop();
});

test('hybrid: модуль на связи — задания ему, молчит — диспетчер по публикации', async () => {
  admin(`UPDATE "1c_bases" SET publication = 'pubA', transport = 'hybrid', last_seen = now() WHERE id = ${ids.baseA}`);
  assert.equal(admin(`SELECT transport FROM "1c_bases" WHERE id = ${ids.baseA}`), 'hybrid');
  oneCCalls.length = 0;
  gw._dispatcher.start();
  const a = addTask(ids.baseA, ids.orgA, { user: false });
  await sleep(400);
  assert.equal(taskRow(a).status, 'new', 'модуль на связи — диспетчер не трогает');
  const r = await call('GET', '/1c/tasks?wait=0');
  assert.ok(r.body.tasks.some(t => t.id === a), 'модуль hybrid получает задания');
  await call('POST', `/1c/tasks/${a}/result`, { ok: true, document_id: 'd1', message: 'ok' });
  assert.equal(taskRow(a).result.transport, 'module');

  // База закрыта: модуль молчит дольше порога — задание уходит в публикацию.
  admin(`UPDATE "1c_bases" SET last_seen = now() - interval '10 minutes' WHERE id = ${ids.baseA}`);
  oneCReply = { status: 200, body: '{"response":200,"error":false,"message":"успешно создан; id 22222222-2222-3333-4444-555555555555 number 5"}' };
  const b = addTask(ids.baseA, ids.orgA, { user: false });
  gw._dispatcher.wake(ids.baseA);
  const done = await waitStatus(b);
  gw._dispatcher.stop();
  assert.equal(done.status, 'done', JSON.stringify(done.result));
  assert.equal(done.result.transport, 'http');
  assert.equal(oneCCalls.at(-1).path, '/pubA/hs/Purchases/Purchases_Loading');
  admin(`UPDATE "1c_bases" SET publication = NULL, transport = 'module', last_seen = now() WHERE id = ${ids.baseA}`);
});

test('тип базы: модуль сообщает — связь по типу и уведомление; закреплённая не меняется; карточка', async () => {
  admin(`UPDATE "1c_bases" SET publication = 'pubA' WHERE id = ${ids.baseA}`);
  pushed.length = 0;
  const before = Number(admin(`SELECT count(*) FROM "User_notifications"`));
  // Файловая базовая с публикацией → hybrid.
  let h = await call('POST', '/1c/hello', { build: mod.build, file_mode: true, edition: 'base', orgs: [] });
  assert.equal(h.status, 200);
  assert.equal(h.body.transport, 'hybrid');
  const b = JSON.parse(admin(`SELECT row_to_json(b) FROM "1c_bases" b WHERE id = ${ids.baseA}`));
  assert.equal(b.db_mode, 'file_base');
  assert.equal(b.db_mode_source, 'module');
  assert.equal(b.edition, 'base');
  assert.equal(admin(`SELECT "1C_db_mode" || ':' || "1C_single_user" FROM "My Organizations" WHERE "ID" = ${ids.orgA}`), 'file_base:true');
  assert.ok(Number(admin(`SELECT count(*) FROM "User_notifications"`)) > before, 'уведомление решающим');
  assert.match(admin(`SELECT user_message FROM "User_notifications" ORDER BY id DESC LIMIT 1`), /файловая базовая.*Связь теперь: модуль, а без него публикация/);
  // Тот же тип ещё раз — без уведомления.
  const mid = Number(admin(`SELECT count(*) FROM "User_notifications"`));
  h = await call('POST', '/1c/hello', { build: mod.build, file_mode: true, edition: 'base', orgs: [] });
  assert.equal(Number(admin(`SELECT count(*) FROM "User_notifications"`)), mid);
  // Файловая без редакции — тип не выводится, ничего не меняется.
  h = await call('POST', '/1c/hello', { build: mod.build, file_mode: true, orgs: [] });
  assert.equal(h.body.transport, 'hybrid');

  // Закреплено вручную: тип меняется, связь — нет, в уведомлении расхождение.
  admin(`UPDATE "1c_bases" SET transport = 'module', transport_pinned = true WHERE id = ${ids.baseA}`);
  h = await call('POST', '/1c/hello', { build: mod.build, file_mode: true, edition: 'prof', orgs: [] });
  assert.equal(h.body.transport, 'module');
  assert.equal(admin(`SELECT db_mode FROM "1c_bases" WHERE id = ${ids.baseA}`), 'file_prof');
  assert.match(admin(`SELECT user_message FROM "User_notifications" ORDER BY id DESC LIMIT 1`), /закреплена вручную: модуль, по типу базы нужна: публикация/);
  // Снять закрепление — связь сразу по типу.
  admin(`UPDATE "1c_bases" SET transport_pinned = false WHERE id = ${ids.baseA}`);
  assert.equal(admin(`SELECT transport FROM "1c_bases" WHERE id = ${ids.baseA}`), 'http');

  // Карточка: тип поменяли — база и связь за ним, флаг однопользовательской — по типу.
  admin(`UPDATE "My Organizations" SET "1C_db_mode" = 'server' WHERE "ID" = ${ids.orgA}`);
  assert.equal(admin(`SELECT db_mode || ':' || db_mode_source || ':' || transport FROM "1c_bases" WHERE id = ${ids.baseA}`), 'server:card:module');
  assert.equal(admin(`SELECT "1C_single_user" FROM "My Organizations" WHERE "ID" = ${ids.orgA}`), 'f');
  // Без публикации — только модуль, какой бы ни был тип.
  admin(`UPDATE "My Organizations" SET "1C_db_mode" = 'file_base' WHERE "ID" = ${ids.orgA}`);
  assert.equal(admin(`SELECT transport FROM "1c_bases" WHERE id = ${ids.baseA}`), 'hybrid');
  admin(`UPDATE "1c_bases" SET publication = NULL WHERE id = ${ids.baseA}`);
  assert.equal(admin(`SELECT transport FROM "1c_bases" WHERE id = ${ids.baseA}`), 'module');

  admin(`UPDATE "1c_bases" SET db_mode = NULL, db_mode_source = NULL, edition = NULL, transport = 'module' WHERE id = ${ids.baseA}`);
  admin(`UPDATE "My Organizations" SET "1C_db_mode" = NULL, "1C_single_user" = false WHERE base_id = ${ids.baseA}`);
});

test('ответ 1С b12: base_busy, duplicate, тексты занятой базы до b12', () => {
  const busy = parse1cAnswer({ status: 503, text: JSON.stringify({ message: 'База занята', code: 'base_busy' }) });
  assert.equal(busy.unreachable, true);
  assert.match(busy.message, /база занята/);
  // code: base_busy без 503 — тоже ожидание
  assert.equal(parse1cAnswer({ status: 422, text: '{"message":"x","code":"base_busy"}' }).unreachable, true);
  // a5: 422 «Ограничение базовой версии»
  const a5 = parse1cAnswer({ status: 422, text: '{"message":"Ограничение базовой версии. Базовая версия не поддерживает одновременную работу нескольких пользователей."}' });
  assert.equal(a5.unreachable, true);
  // платформа: 500 простым текстом
  assert.equal(parse1cAnswer({ status: 500, text: 'Ошибка при выполнении файловой операции' }).unreachable, true);
  // duplicate — успех с id документа
  const dup = parse1cAnswer({ status: 409, text: JSON.stringify({ message: 'Документ уже есть', code: 'duplicate',
    document_id: '11111111-2222-3333-4444-555555555555', number: '0001-17' }) });
  assert.equal(dup.ok, true);
  assert.equal(dup.unreachable, false);
  assert.equal(dup.document_id, '11111111-2222-3333-4444-555555555555');
  assert.equal(dup.number, '0001-17');
  assert.equal(dup.code, 'duplicate');
  // period_closed — отказ, code сохраняется
  const pc = parse1cAnswer({ status: 422, text: '{"message":"Ошибка: период закрыт","code":"period_closed"}' });
  assert.equal(pc.ok, false);
  assert.equal(pc.unreachable, false);
  assert.equal(pc.code, 'period_closed');
  // неизвестный code не берём
  assert.equal(parse1cAnswer({ status: 422, text: '{"message":"Ошибка","code":"whatever"}' }).code, '');
});

test('диспетчер http: «база занята» — не отказ, задание ждёт', async () => {
  oneCReply = { status: 500, body: 'Превышено допустимое количество пользователей информационной базы' };
  gw._dispatcher.start();
  const id = addTask(ids.baseH, ids.orgH, { user: false });
  gw._dispatcher.wake(ids.baseH);
  for (let i = 0; i < 50 && !(taskRow(id).result && taskRow(id).result.unreachable); i++) await sleep(100);
  gw._dispatcher.stop();
  const row = taskRow(id);
  assert.equal(row.status, 'new');
  assert.equal(row.result.unreachable, 1);
  assert.match(row.result.message, /база занята/);
  admin(`UPDATE "1c_tasks" SET status = 'cancelled' WHERE id = ${id}`);
});

test('разбор ответа 1С: номер — только слово с цифрой', () => {
  assert.equal(parse1cAnswer({ status: 200, text: '{"message":"; id 11111111-2222-3333-4444-555555555555 number 0001-17 Успешно"}' }).number, '0001-17');
  assert.equal(parse1cAnswer({ status: 200, text: '{"message":"; id 00000000-0000-0000-0000-000000000000 number результат не создан Ошибка"}' }).number, null);
});

test('context.notify = false: результат отмечен без вебхука n8n, ожидание его получает', async () => {
  oneCReply = { status: 200, body: '{"response":200,"error":false,"message":"; id 66666666-2222-3333-4444-555555555555 number 6 Успешно"}' };
  n8nCalls.length = 0;
  const id = addTask(ids.baseH, ids.orgH, { context: { notify: false, adapter: true } });
  gw._dispatcher.start();
  const r = await (await fetch(gwUrl + '/1c/n8n/wait', { method: 'POST', headers: { 'X-Relay-Key': 'rk' },
    body: JSON.stringify({ task_id: id, timeout: 5 }) })).json();
  assert.equal(r.final, true);
  assert.equal(r.timed_out, false);
  assert.equal(r.result.http_status, 200);
  assert.equal(n8nCalls.filter(c => c.body.task_id === id).length, 0);
  gw._dispatcher.stop();
});

test('n8n/wait: ждёт результат и приём обработчиком; без ключа — 403', async () => {
  const id = addTask(ids.baseA, ids.orgA);
  const wait = (key, timeout = 5) => fetch(gwUrl + '/1c/n8n/wait', { method: 'POST',
    headers: { 'X-Relay-Key': key }, body: JSON.stringify({ task_id: id, timeout }) });
  assert.equal((await wait('nope')).status, 403);
  const quick = await (await wait('rk', 0)).json();
  assert.equal(quick.timed_out, true);
  assert.equal(quick.status, 'new');
  const t0 = Date.now();
  const p = wait('rk', 10).then(r => r.json());
  await sleep(300);
  const got = await call('GET', '/1c/tasks?wait=0');
  assert.deepEqual(got.body.tasks.map(t => t.id), [id]);
  await call('POST', `/1c/tasks/${id}/result`, { ok: true, message: 'ok' });
  const r = await p;
  assert.ok(Date.now() - t0 < 4000);
  assert.equal(r.status, 'done');
  assert.equal(r.notified, true);
  assert.equal(r.timed_out, false);
  assert.equal(n8nCalls.at(-1).body.context.handler, 'test');
});

test('модуль у базы на http получает пустой список', async () => {
  // Отдельная установка базы H: привязка через код.
  admin(`INSERT INTO "1c_pair_codes"(code_hash, base_id, created_by, expires_at)
         VALUES ('${sha('HHHH0000')}', ${ids.baseH}, ${ids.user}, now() + interval '10 minutes')`);
  const m = { guid: crypto.randomUUID(), fp: fp(), key: null, seq: 0, build: '1.0.3' };
  const p = await call('POST', '/1c/pair', { code: 'HHHH0000', instance_guid: m.guid, fingerprint: m.fp }, m);
  m.key = p.body.key;
  const r = await call('GET', '/1c/tasks?wait=0', null, m);
  assert.equal(r.status, 200);
  assert.equal(r.body.tasks.length, 0);
});

test('неизвестный путь — 404, большое тело — 413', async () => {
  assert.equal((await call('GET', '/1c/whatever')).status, 404);
  const big = await fetch(gwUrl + '/1c/pair', { method: 'POST', body: 'x'.repeat(1024 * 1024 + 10) });
  assert.equal(big.status, 413);
});

// ── без базы ──────────────────────────────────────────────────────────
test('разбор ответа 1С', () => {
  assert.equal(parse1cAnswer({ status: 0, netError: 'ECONNRESET' }).unreachable, true);
  assert.equal(parse1cAnswer({ status: 504, text: '' }).unreachable, true);
  const nginx = parse1cAnswer({ status: 200, text: '<html>ok</html>' });
  assert.equal(nginx.ok, false);
  assert.equal(nginx.message, '1С вернула страницу вместо ответа (HTTP 200)');
  const quoted = parse1cAnswer({ status: 200, text: JSON.stringify(JSON.stringify({ message: 'успешно создан' })) });
  assert.equal(quoted.ok, true);
  assert.equal(parse1cAnswer({ status: 500, text: '{"message":"успешно"}' }).ok, false);
});

test('сравнение сборок', () => {
  assert.equal(compareBuild('1.0.10', '1.0.9'), 1);
  assert.equal(compareBuild('1.2', '1.2.0'), 0);
  assert.equal(compareBuild('', '1'), -1);
  // Сборка с датой и буквами (модуль Яры): разделитель — любые нецифровые знаки.
  assert.equal(compareBuild('2026-12-18-b2', '2026.12.18.2'), 0);
  assert.equal(compareBuild('2026-12-18-b2', '2026-12-18-b10'), -1);
  assert.equal(compareBuild('2026-12-19-b1', '2026-12-18-b9'), 1);
  assert.equal(compareBuild('2026-12-18-b2', '1.0.12'), 1);
  assert.equal(admin(`SELECT onec_build_parts('2026-12-18-b2')::text`), '{2026,12,18,2}');
  assert.equal(admin(`SELECT onec_build_parts('1.0.10')::text`), '{1,0,10}');
});

test('tasks: сборка с датой сравнивается по числам', async () => {
  const fit = addTask(ids.baseA, ids.orgA, { minBuild: '2026.12.18.2', user: false });
  const later = addTask(ids.baseA, ids.orgA, { minBuild: '2026-12-19', user: false });
  const before = mod.build;
  mod.build = '2026-12-18-b2';
  try {
    const r = await call('GET', '/1c/tasks?wait=0');
    const got = r.body.tasks.map(t => t.id);
    assert.ok(got.includes(fit));
    assert.ok(!got.includes(later));
    for (const id of got) await call('POST', `/1c/tasks/${id}/result`, { ok: true });
    admin(`UPDATE "1c_tasks" SET status = 'cancelled' WHERE id = ${later}`);
  } finally {
    mod.build = before;
  }
});

// ── этап 2: копия справочников ───────────────────────────────────────────
const g = (n) => `aaaaaaaa-0000-4000-8000-${String(n).padStart(12, '0')}`;
const cpRow = (n, extra = {}) => ({
  'Ссылка': { id: g(n), name: `Контрагент ${n}`, code: String(n) }, 'ВерсияДанных': `v${n}`,
  'ПометкаУдаления': false, 'Наименование': `К${n}`, 'НаименованиеПолное': `ООО «Контрагент ${n}»`,
  'ИНН': `78000000${String(n).padStart(2, '0')}`, 'КПП': '780001001', ...extra,
});
const md5 = s => crypto.createHash('md5').update(s).digest('hex');
const checkOf = (rows) => ({
  count: rows.length,
  hash: md5(rows.map(r => `${r.id}:${r.v}`).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)).join('\n')),
});
const cp = (n) => admin(`SELECT row_to_json(c) FROM "CounterParties" c WHERE "ID" = '${g(n)}'`);

test('sync: hello просит полные выгрузки по порядку, полная — порциями, конец убирает лишнее', async () => {
  const h = await call('POST', '/1c/hello', {});
  assert.deepEqual(h.body.sync.map(x => x.object).slice(0, 2), ['counterparties', 'contracts']);
  assert.ok(h.body.sync.every(x => x.mode === 'full'));

  // Лишний контрагент из прошлой копии: после полной выгрузки его быть не должно.
  admin(`INSERT INTO "1c_catalog"(base_id, object, id_1c, version, data)
         VALUES (${ids.baseA}, 'counterparties', '${g(99)}', 'old', '{}')`);
  admin(`INSERT INTO "CounterParties"("ID","Title_CP","INN_CP","KPP_CP","ORG_ID")
         VALUES ('${g(99)}', ARRAY['Старый'], '1', '0', ARRAY['${ids.orgA}','${ids.orgA2}'])`);
  const sid = crypto.randomUUID();
  const p0 = await call('POST', '/1c/sync', { object: 'counterparties', mode: 'full', sync_id: sid, part: 0, rows: [cpRow(1), cpRow(2)] });
  assert.equal(p0.status, 200, JSON.stringify(p0.body));
  assert.equal(p0.body.accepted, 2);
  // Ответ потерялся — повтор той же порции принимается.
  assert.equal((await call('POST', '/1c/sync', { object: 'counterparties', mode: 'full', sync_id: sid, part: 0, rows: [cpRow(1), cpRow(2)] })).status, 200);
  assert.equal((await call('POST', '/1c/sync', { object: 'counterparties', mode: 'full', sync_id: sid, part: 1, rows: [cpRow(3)] })).status, 200);
  // Пропуск порции и чужой sync_id — bad_sync.
  const skip = await call('POST', '/1c/sync', { object: 'counterparties', mode: 'full', sync_id: sid, part: 3, rows: [] });
  assert.equal(skip.status, 400);
  assert.equal(skip.body.error, 'bad_sync');
  assert.equal((await call('POST', '/1c/sync', { object: 'counterparties', mode: 'full', sync_id: crypto.randomUUID(), part: 2, rows: [] })).body.error, 'bad_sync');
  // Пока полная не закончена, hello о ней не просит заново.
  assert.ok(!(await call('POST', '/1c/hello', {})).body.sync.some(x => x.object === 'counterparties'));
  const last = await call('POST', '/1c/sync', {
    object: 'counterparties', mode: 'full', sync_id: sid, part: 2, last: true,
    rows: [cpRow(4, { 'ПометкаУдаления': true })],
  });
  assert.equal(last.status, 200, JSON.stringify(last.body));
  assert.equal(last.body.removed, 1);

  assert.equal(admin(`SELECT count(*) FROM "1c_catalog" WHERE base_id = ${ids.baseA} AND object = 'counterparties'`), '4');
  const c1 = JSON.parse(cp(1));
  assert.deepEqual(c1.Title_CP, ['ООО «Контрагент 1»']);
  assert.equal(c1.INN_CP, '7800000001');
  assert.deepEqual(c1.ORG_ID.sort(), [String(ids.orgA), String(ids.orgA2)].sort());
  assert.equal(cp(4), '', 'помеченный на удаление в CounterParties не заводится');
  assert.equal(cp(99), '', 'удалённый в 1С убран');
  const st = JSON.parse(admin(`SELECT row_to_json(s) FROM "1c_sync_state" s WHERE base_id = ${ids.baseA} AND object = 'counterparties'`));
  assert.equal(st.rows_count, 4);
  assert.equal(st.full_sync_id, null);
  assert.ok(st.last_full);
  // Хэш копии — тот же, что посчитает модуль.
  assert.equal(st.checksum, checkOf([1, 2, 3, 4].map(n => ({ id: g(n), v: `v${n}` }))).hash);
});

test('sync: изменения — переименование псевдонимом, пометка и удаление отвязывают', async () => {
  // Контрагент 2 привязан ещё к организации другой базы — после удаления он остаётся у неё.
  admin(`UPDATE "CounterParties" SET "ORG_ID" = "ORG_ID" || ARRAY['${ids.orgH}'] WHERE "ID" = '${g(2)}'`);
  const r = await call('POST', '/1c/sync', {
    object: 'counterparties', mode: 'changes',
    rows: [cpRow(1, { 'ВерсияДанных': 'v1b', 'НаименованиеПолное': 'ООО «Новое имя»' }),
           cpRow(3, { 'ВерсияДанных': 'v3b', 'ПометкаУдаления': true })],
    removed: [g(2)],
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(JSON.parse(cp(1)).Title_CP, ['ООО «Контрагент 1»', 'ООО «Новое имя»']);
  assert.equal(cp(3), '');
  assert.deepEqual(JSON.parse(cp(2)).ORG_ID, [String(ids.orgH)]);
  assert.equal(admin(`SELECT count(*) FROM "1c_catalog" WHERE base_id = ${ids.baseA} AND object = 'counterparties'`), '3');
  // Ошибки строк — 400 с номером строки.
  const bad = await call('POST', '/1c/sync', { object: 'counterparties', mode: 'changes', rows: [cpRow(5), { 'Ссылка': 'x' }] });
  assert.equal(bad.status, 400);
  assert.match(bad.body.message, /rows\[1\]/);
  assert.equal((await call('POST', '/1c/sync', { object: 'planets', mode: 'changes', rows: [] })).status, 400);
  const many = await call('POST', '/1c/sync', { object: 'counterparties', mode: 'changes', rows: Array.from({ length: 1001 }, (_, i) => cpRow(i)) });
  assert.equal(many.status, 413);
});

test('sync: сверка в hello — сошлась молчит, не сошлась — просит полную', async () => {
  const now = [{ id: g(1), v: 'v1b' }, { id: g(3), v: 'v3b' }, { id: g(4), v: 'v4' }];
  let h = await call('POST', '/1c/hello', { checks: [{ object: 'counterparties', ...checkOf(now) }] });
  assert.ok(!h.body.sync.some(x => x.object === 'counterparties'));
  assert.equal(admin(`SELECT check_ok FROM "1c_sync_state" WHERE base_id = ${ids.baseA} AND object = 'counterparties'`), 't');
  h = await call('POST', '/1c/hello', { checks: [{ object: 'counterparties', ...checkOf(now.slice(1)) }] });
  assert.equal(h.body.sync[0].object, 'counterparties');
  assert.equal(admin(`SELECT check_ok::text || ' ' || full_requested::text FROM "1c_sync_state" WHERE base_id = ${ids.baseA} AND object = 'counterparties'`), 'false true');
});

test('sync: договоры раскладываются по организации — после выгрузки организаций', async () => {
  const k = (n, org) => ({
    'Ссылка': { id: g(100 + n) }, 'ВерсияДанных': `k${n}`, 'ПометкаУдаления': false,
    'Владелец': { id: g(1), name: 'К1' }, 'Организация': { id: g(500 + org) },
    'Номер': `Д-${n}`, 'Дата': '2026-03-01T00:00:00', 'Наименование': `Договор ${n}`, 'ВидДоговора': 'СПоставщиком',
  });
  const sid = crypto.randomUUID();
  const r = await call('POST', '/1c/sync', { object: 'contracts', mode: 'full', sync_id: sid, part: 0, last: true, rows: [k(1, 1), k(2, 2)] });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  // У базы А две организации, справочника организаций ещё нет — договоры только в копии.
  assert.equal(admin(`SELECT count(*) FROM "1c_contracts" WHERE id_1c IN ('${g(101)}', '${g(102)}')`), '0');
  const o = await call('POST', '/1c/sync', {
    object: 'orgs', mode: 'full', sync_id: crypto.randomUUID(), part: 0, last: true,
    rows: [{ 'Ссылка': { id: g(501) }, 'ВерсияДанных': 'o1', 'ИНН': '7700000001', 'КПП': '770001001' },
           { 'Ссылка': { id: g(502) }, 'ВерсияДанных': 'o2', 'ИНН': '770000000002' }],
  });
  assert.equal(o.status, 200, JSON.stringify(o.body));
  assert.equal(admin(`SELECT org_id || ' ' || cp_id || ' ' || number || ' ' || date || ' ' || kind FROM "1c_contracts" WHERE id_1c = '${g(101)}'`),
    `${ids.orgA} ${g(1)} Д-1 2026-03-01 СПоставщиком`);
  assert.equal(admin(`SELECT org_id FROM "1c_contracts" WHERE id_1c = '${g(102)}'`), String(ids.orgA2));
  // Договор удалили в 1С — уходит и из "1c_contracts".
  await call('POST', '/1c/sync', { object: 'contracts', mode: 'changes', rows: [], removed: [g(102)] });
  assert.equal(admin(`SELECT count(*) FROM "1c_contracts" WHERE id_1c = '${g(102)}'`), '0');
});

test('sync: новая действующая установка — копию просим собрать заново', async () => {
  admin(`UPDATE "1c_sync_state" SET full_requested = false WHERE base_id = ${ids.baseA}`);
  // Запись той же действующей установки — не повод.
  admin(`UPDATE "1c_instances" SET status = 'active' WHERE base_id = ${ids.baseA} AND status = 'active'`);
  assert.equal(admin(`SELECT bool_or(full_requested) FROM "1c_sync_state" WHERE base_id = ${ids.baseA}`), 'f');
  // Установка стала действующей (переезд, новый код).
  const inst = admin(`SELECT id FROM "1c_instances" WHERE base_id = ${ids.baseA} AND status = 'active'`);
  admin(`UPDATE "1c_instances" SET status = 'retired' WHERE id = ${inst}`);
  admin(`UPDATE "1c_instances" SET status = 'active' WHERE id = ${inst}`);
  assert.equal(admin(`SELECT bool_and(full_requested) FROM "1c_sync_state" WHERE base_id = ${ids.baseA}`), 't');
  admin(`UPDATE "1c_sync_state" SET full_requested = false WHERE base_id = ${ids.baseA}`);
});
