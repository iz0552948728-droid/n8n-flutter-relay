// Подключение шлюза 1С к PostgreSQL (база BUH, роль relay_1c).
//
// PG_1C_URL — строка подключения; без неё шлюз выключен.
// PG_1C_CA  — сертификат сервера (PEM), если он самоподписанный. Без него соединение
//             шифруется, но сертификат не проверяется (так же работает n8n с
//             «Ignore SSL Issues»).
//
// Время в базе — timestamp без пояса, по Москве. На Render часовой пояс UTC, поэтому
// такие значения отдаём строкой как есть и сравниваем время только в SQL (now()).
const { Pool, Client, types } = require('pg');

types.setTypeParser(1114, s => s);           // timestamp → строка 'YYYY-MM-DD HH:MI:SS'
types.setTypeParser(20, s => Number(s));     // bigint (id заданий, seq) → число: до 2^53 хватит

function sslOptions(url) {
  if (/sslmode=disable/.test(url)) return false;
  const ca = process.env.PG_1C_CA;
  if (ca && ca.includes('BEGIN CERTIFICATE')) {
    // Сертификат сервера выпущен на внутреннее имя, а подключаемся по внешнему
    // адресу: проверяем цепочку, но не имя хоста.
    return { ca, rejectUnauthorized: true, checkServerIdentity: () => undefined };
  }
  return { rejectUnauthorized: false };
}

function connectionConfig(url) {
  // sslmode из строки pg разбирает по-своему и перекрывает ssl — убираем его.
  const clean = url.replace(/([?&])sslmode=[^&]*&?/, '$1').replace(/[?&]$/, '');
  return {
    connectionString: clean,
    ssl: sslOptions(url),
    application_name: 'relay-1c',
    keepAlive: true,                      // NAT перед базой рвёт молчащие соединения
    connectionTimeoutMillis: 10000,
    statement_timeout: 15000,
  };
}

function createDb(url, log) {
  const pool = new Pool({ ...connectionConfig(url), max: 5, idleTimeoutMillis: 30000 });
  pool.on('error', err => log('pool error:', err.message));

  async function query(sql, params) {
    return pool.query(sql, params);
  }

  // Несколько запросов одной транзакцией. fn получает client с методом query.
  async function tx(fn) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const out = await fn(client);
      await client.query('COMMIT');
      return out;
    } catch (e) {
      try { await client.query('ROLLBACK'); } catch (_) {}
      throw e;
    } finally {
      client.release();
    }
  }

  // Отдельное соединение под LISTEN. Падает — переподключаемся с паузой.
  // Раз в минуту SELECT 1: молчащее соединение NAT может закрыть без ошибки.
  function listen(channel, onNotify) {
    let client = null;
    let stopped = false;
    let timer = null;
    let ping = null;
    let delay = 1000;

    async function connect() {
      if (stopped) return;
      const c = new Client(connectionConfig(url));
      c.on('error', err => { log(`listen ${channel} error:`, err.message); restart(c); });
      c.on('end', () => restart(c));
      c.on('notification', msg => { if (msg.channel === channel) onNotify(msg.payload); });
      try {
        await c.connect();
        await c.query(`LISTEN "${channel.replace(/"/g, '')}"`);
        client = c;
        delay = 1000;
        ping = setInterval(() => {
          c.query('SELECT 1').catch(err => { log(`listen ${channel} ping:`, err.message); restart(c); });
        }, 60000);
        onNotify(null); // после (пере)подключения — проверить всё, что могли пропустить
      } catch (err) {
        log(`listen ${channel} connect:`, err.message);
        restart(c);
      }
    }

    function restart(c) {
      if (c !== client && client !== null) return; // уже перезапущено
      client = null;
      if (ping) { clearInterval(ping); ping = null; }
      try { c.removeAllListeners(); c.end().catch(() => {}); } catch (_) {}
      if (stopped || timer) return;
      timer = setTimeout(() => { timer = null; connect(); }, delay);
      delay = Math.min(delay * 2, 30000);
    }

    connect();
    return {
      connected: () => client !== null,
      stop: async () => {
        stopped = true;
        if (timer) clearTimeout(timer);
        if (ping) clearInterval(ping);
        if (client) { const c = client; client = null; c.removeAllListeners(); await c.end().catch(() => {}); }
      },
    };
  }

  return { query, tx, listen, end: () => pool.end() };
}

module.exports = { createDb };
