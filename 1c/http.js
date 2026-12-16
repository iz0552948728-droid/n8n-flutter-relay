// Мелочи HTTP для шлюза 1С: ошибки протокола, чтение тела, ответ.

class HttpError extends Error {
  constructor(status, body) {
    super(body && body.error ? body.error : `HTTP ${status}`);
    this.status = status;
    this.body = body;
  }
}

const err = {
  badRequest: (message) => new HttpError(400, { error: 'bad_request', message }),
  badKey: () => new HttpError(401, { error: 'bad_key' }),
  conflict: (reason, extra = {}) => new HttpError(409, { error: 'instance_conflict', reason, ...extra }),
  paused: (state, pollSeconds) => new HttpError(423, { error: 'base_paused', state, poll_seconds: pollSeconds }),
  buildTooOld: (minBuild) => new HttpError(426, { error: 'build_too_old', min_build: minBuild }),
  tooMany: () => new HttpError(429, { error: 'too_many_requests' }),
};

function send(res, status, obj) {
  if (res.headersSent || res.writableEnded) return;
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}

// Тело запроса как JSON. Пустое тело — {}. Больше maxBytes — 413.
function readJson(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooBig = false;
    req.on('data', d => {
      if (tooBig) return;
      size += d.length;
      if (size > maxBytes) { tooBig = true; return; }
      chunks.push(d);
    });
    req.on('end', () => {
      if (tooBig) return reject(new HttpError(413, { error: 'body_too_large' }));
      const text = Buffer.concat(chunks).toString('utf8').replace(/^\uFEFF/, '').trim();
      if (!text) return resolve({});
      try {
        const v = JSON.parse(text);
        if (!v || typeof v !== 'object' || Array.isArray(v)) return reject(err.badRequest('body must be a JSON object'));
        resolve(v);
      } catch (_) {
        reject(err.badRequest('body is not JSON'));
      }
    });
    req.on('error', reject);
  });
}

// Простое ограничение частоты: не больше limit запросов за окно windowMs на ключ.
function rateLimiter(limit, windowMs) {
  const hits = new Map();
  setInterval(() => {
    const now = Date.now();
    hits.forEach((v, k) => { if (now - v.start > windowMs) hits.delete(k); });
  }, windowMs).unref();
  return function allow(key) {
    const now = Date.now();
    const h = hits.get(key);
    if (!h || now - h.start > windowMs) { hits.set(key, { start: now, n: 1 }); return true; }
    h.n += 1;
    return h.n <= limit;
  };
}

module.exports = { HttpError, err, send, readJson, rateLimiter };
