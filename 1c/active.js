// Активные базы: организация открыта у пользователя в приложении — модуль её базы
// опрашивает шлюз без пауз. Правила — общий документ, раздел «Активная база».
//
// Приложение шлёт relay presence раз в 30 секунд; поле active_org_id в нём есть,
// пока окно на экране и пользователь что-то делал последние 5 минут. Каждое такое
// сообщение продлевает активность базы на ACTIVE_MS. Явного «ушёл» нет.

const ACTIVE_MS = 2 * 60 * 1000;
const ORG_CACHE_MS = 5 * 60 * 1000;
const DB_WRITE_EVERY_MS = 60 * 1000;

function createActive(db, { onActivated, log }) {
  const until = new Map();       // base_id → ms
  const written = new Map();     // base_id → когда писали active_until в базу
  let orgBase = new Map();       // org_id → base_id
  let orgLoadedAt = 0;
  let loading = null;

  async function loadOrgs() {
    if (loading) return loading;
    loading = db.query(`SELECT "ID" AS org_id, base_id FROM "My Organizations" WHERE base_id IS NOT NULL`)
      .then(r => {
        orgBase = new Map(r.rows.map(x => [Number(x.org_id), Number(x.base_id)]));
        orgLoadedAt = Date.now();
      })
      .catch(e => log('active: orgs load failed:', e.message))
      .finally(() => { loading = null; });
    return loading;
  }

  async function baseOfOrg(orgId) {
    if (Date.now() - orgLoadedAt > ORG_CACHE_MS || !orgBase.has(orgId)) {
      // Промах кэша — перечитать, но не чаще раза в 10 секунд.
      if (Date.now() - orgLoadedAt > 10000) await loadOrgs();
    }
    return orgBase.get(orgId) || null;
  }

  // presence от окна приложения. orgId — active_org_id из сообщения.
  async function touch(orgId) {
    const id = Number(orgId);
    if (!Number.isInteger(id) || id <= 0) return;
    const baseId = await baseOfOrg(id);
    if (!baseId) return;
    const now = Date.now();
    const was = (until.get(baseId) || 0) > now;
    until.set(baseId, now + ACTIVE_MS);
    if (!was) onActivated(baseId);
    if (!was || now - (written.get(baseId) || 0) > DB_WRITE_EVERY_MS) {
      written.set(baseId, now);
      db.query(
        `UPDATE "1c_bases" SET active_until = GREATEST(active_until, now() + interval '2 minutes') WHERE id = $1`,
        [baseId],
      ).catch(e => log('active: write failed:', e.message));
    }
  }

  const isActive = (baseId) => (until.get(Number(baseId)) || 0) > Date.now();
  const count = () => { const now = Date.now(); let n = 0; until.forEach(v => { if (v > now) n++; }); return n; };

  return { touch, isActive, count, loadOrgs };
}

module.exports = { createActive, ACTIVE_MS };
