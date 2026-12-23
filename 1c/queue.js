// Очередь заданий "1c_tasks": выдача, результат, возврат просроченных, уведомления n8n.

const LEASE_MINUTES = 5;     // на одно задание; у n-го в пачке — n × 5 минут
const MAX_ATTEMPTS = 5;      // столько раз аренда может истечь, дальше — failed

// Ожидающие длинные опросы: base_id → набор функций-будильников.
function createWaiters() {
  const byBase = new Map();
  return {
    // Ждать до ms миллисекунд или до wake(baseId). Возвращает функцию отмены.
    wait(baseId, ms) {
      let done;
      const p = new Promise(resolve => { done = resolve; });
      const set = byBase.get(baseId) || new Set();
      byBase.set(baseId, set);
      const fire = () => { clearTimeout(t); set.delete(fire); if (!set.size) byBase.delete(baseId); done(); };
      const t = setTimeout(fire, ms);
      set.add(fire);
      return { promise: p, cancel: fire };
    },
    wake(baseId) {
      const set = byBase.get(Number(baseId));
      if (set) [...set].forEach(f => f());
    },
    wakeAll() { [...byBase.keys()].forEach(id => this.wake(id)); },
    count() { let n = 0; byBase.forEach(s => { n += s.size; }); return n; },
  };
}

// Сборки сравниваются по числам: 1.0.10 новее 1.0.9. Разделитель — любые нецифровые знаки,
// поэтому годится и сборка с датой: 2026-12-18-b2 → 2026, 12, 18, 2 (18.12.2026). Часть
// длиннее 9 цифр считается нулём. Так же сравнивает onec_build_parts в базе (007_build_parts.sql).
function buildParts(b) {
  return String(b || '').split(/[^0-9]+/).filter(p => p !== '')
    .map(p => (p.length <= 9 ? Number(p) : 0));
}
function compareBuild(a, b) {
  const x = buildParts(a); const y = buildParts(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] || 0) - (y[i] || 0);
    if (d) return d < 0 ? -1 : 1;
  }
  return 0;
}
// Массивы разной длины в PostgreSQL сравниваются как {1,2} < {1,2,0}, а в compareBuild они равны;
// для порога «не ниже» это не важно: недостающие части — нули, и {1,2} <= {1,2,0} верно.
const buildSql = (e) => `(SELECT coalesce(array_agg(CASE WHEN length(p) <= 9 THEN p::int ELSE 0 END ORDER BY o), '{}')
                             FROM unnest(regexp_split_to_array(coalesce(${e}, ''), '[^0-9]+')) WITH ORDINALITY AS u(p, o)
                            WHERE p <> '')`;

// Выдать до limit заданий базы. takenBy — id установки модуля или null (диспетчер http).
// Одно задание не уйдёт дважды: FOR UPDATE SKIP LOCKED.
// anyBuild (23.12.2026) — min_build не проверять: это сборка модуля, а диспетчер http шлёт задание
// в опубликованные сервисы базы, где модуля нет. Иначе задания action / payroll / read со сборкой
// для модуля у баз на http не уходили бы никогда.
async function takeTasks(db, { baseId, limit, build, takenBy, anyBuild = false }) {
  const r = await db.query(
    `WITH picked AS (
        SELECT id FROM "1c_tasks"
         WHERE base_id = $1 AND status = 'new' AND available_at <= now()
           AND (min_build IS NULL OR $5::boolean
                OR ($3::text IS NOT NULL AND ${buildSql('min_build')} <= ${buildSql('$3::text')}))
         ORDER BY id
         LIMIT $2
         FOR UPDATE SKIP LOCKED
     ), numbered AS (
        SELECT id, row_number() OVER (ORDER BY id) AS n FROM picked
     )
     UPDATE "1c_tasks" t
        SET status = 'taken', taken_by = $4,
            lease_until = now() + make_interval(mins => ${LEASE_MINUTES} * n.n::int)
       FROM numbered n
      WHERE t.id = n.id
     RETURNING t.id, t.kind, t.org_id, t.payload, t.post, t.result_id, t.created_by,
               to_char(t.lease_until, 'YYYY-MM-DD"T"HH24:MI:SS') AS lease_until,
               extract(epoch FROM t.lease_until - now())::int AS lease_seconds,
               (SELECT o."INN_ORG" FROM "My Organizations" o WHERE o."ID" = t.org_id) AS org_inn,
               (SELECT NULLIF(trim(o."KPP_ORG"::text), '') FROM "My Organizations" o WHERE o."ID" = t.org_id) AS org_kpp,
               t.result`,
    [baseId, limit, takenBy === null ? null : (build || ''), takenBy, anyBuild === true],
  );
  return r.rows.sort((a, b) => a.id - b.id);
}

// Результат задания. Принимается только от того, кто его взял (taken_by),
// в том числе с опозданием, когда аренда уже истекла и задание снова new:
// документ в 1С уже записан, второй раз выполнять его незачем.
// → { saved: row } | { ignored: true } | { notYours: true } | { notFound: true }
async function saveResult(db, { taskId, baseId, takenBy, result }) {
  const status = result.ok === true ? 'done' : 'failed';
  const r = await db.query(
    `UPDATE "1c_tasks"
        SET status = $5, result = $4, done_at = now(), lease_until = NULL
      WHERE id = $1 AND base_id = $2 AND taken_by IS NOT DISTINCT FROM $3
        AND status IN ('taken', 'new')
      RETURNING id, base_id, org_id, kind, result_id, created_by, status`,
    [taskId, baseId, takenBy, result, status],
  );
  if (r.rows[0]) return { saved: r.rows[0] };
  const cur = await db.query(
    `SELECT status FROM "1c_tasks" WHERE id = $1 AND base_id = $2`, [taskId, baseId]);
  if (!cur.rows[0]) return { notFound: true };
  if (['done', 'failed', 'cancelled'].includes(cur.rows[0].status)) return { ignored: true };
  return { notYours: true };
}

// Аренда истекла без результата: задание снова new (attempts + 1),
// после MAX_ATTEMPTS — failed. Триггер "1c_tasks_notify" сам будит шлюз.
async function reapLeases(db) {
  const r = await db.query(
    `UPDATE "1c_tasks"
        SET attempts = attempts + 1,
            status = CASE WHEN attempts + 1 >= ${MAX_ATTEMPTS} THEN 'failed' ELSE 'new' END,
            lease_until = NULL,
            done_at = CASE WHEN attempts + 1 >= ${MAX_ATTEMPTS} THEN now() END,
            result = CASE WHEN attempts + 1 >= ${MAX_ATTEMPTS}
                          THEN jsonb_build_object('ok', false,
                                 'message', '1С не вернула результат за ${MAX_ATTEMPTS} попыток',
                                 'detail', 'аренда истекла')
                          ELSE result END
      WHERE status = 'taken' AND lease_until < now()
      RETURNING id, base_id, org_id, kind, result_id, created_by, status`,
  );
  return r.rows;
}

// Результаты, о которых n8n ещё не знает.
async function unnotified(db, limit = 50) {
  const r = await db.query(
    `SELECT id AS task_id, base_id, org_id, kind, result_id, created_by, status, post, result, context,
            to_char(done_at, 'YYYY-MM-DD"T"HH24:MI:SS') AS done_at
       FROM "1c_tasks"
      WHERE status IN ('done', 'failed') AND notified_at IS NULL
      ORDER BY id
      LIMIT $1`,
    [limit],
  );
  return r.rows;
}

async function markNotified(db, taskId) {
  await db.query(`UPDATE "1c_tasks" SET notified_at = now() WHERE id = $1`, [taskId]);
}

// Есть ли у базы задания, поставленные людьми и ещё не выполненные:
// пока человек ждёт результат, база активна.
async function hasUserTasks(db, baseId) {
  const r = await db.query(
    `SELECT EXISTS (SELECT 1 FROM "1c_tasks"
                     WHERE base_id = $1 AND status IN ('new', 'taken') AND created_by IS NOT NULL) AS x`,
    [baseId]);
  return r.rows[0].x;
}

// Состояние задания для n8n, который ждёт результат (POST /1c/n8n/wait).
async function taskState(db, taskId) {
  const r = await db.query(
    `SELECT id AS task_id, status, result, (notified_at IS NOT NULL) AS notified, attempts,
            to_char(done_at, 'YYYY-MM-DD"T"HH24:MI:SS') AS done_at
       FROM "1c_tasks" WHERE id = $1`, [taskId]);
  return r.rows[0] || null;
}

// Вид задания для модуля: то, что уходит в GET /1c/tasks.
function taskForModule(t) {
  return {
    id: t.id,
    kind: t.kind,
    org_inn: t.org_inn,
    org_kpp: t.org_kpp || null,   // при двух карточках с одним ИНН 1С выбирает организацию по КПП
    post: t.post,
    lease_until: t.lease_until,
    lease_seconds: t.lease_seconds,
    payload: t.payload,
  };
}

module.exports = {
  createWaiters, takeTasks, saveResult, reapLeases, unnotified, markNotified, hasUserTasks,
  taskForModule, taskState, compareBuild, LEASE_MINUTES, MAX_ATTEMPTS,
};
