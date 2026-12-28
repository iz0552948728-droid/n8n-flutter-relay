// Разбор ответа HTTP-сервиса 1С (Purchases_Loading) для диспетчера http.
// Правила перенесены из узла «Check 1C Answer» воркфлоу «BUH 1C — Credit Posting v2»
// (24–29.11.2026), чтобы результат через relay совпадал с тем, что писал n8n.
//
// parse1cAnswer({ status, text, netError }) →
//   { unreachable, ok, message, detail, document_id, number, raw, status, body }
//   body — ответ 1С как есть: объект, если это JSON, иначе текст (для «Адаптера записи в 1С»).
//   unreachable — 1С не ответила (502/503/504, обрыв, таймаут): не отказ, задание повторить.

// Тело 1С бывает объектом, строкой JSON и строкой JSON в кавычках — разворачиваем до объекта.
function unwrap(v) {
  let x = v;
  for (let i = 0; i < 3 && typeof x === 'string'; i++) {
    const s = x.replace(/^\uFEFF/, '').trim();
    if (!s) return null;
    try { x = JSON.parse(s); } catch (_) { return null; }
  }
  return x && typeof x === 'object' && !Array.isArray(x) ? x : null;
}

// Текст отказа для человека: модуль 1С отвечает на любой отказ одинаково —
// «; id 00000000-… number 8 результат не создан Ошибка при заполнении:
// {II HTTPСервис.II_Purchases.Модуль(4518)}: <суть>». Служебное убираем.
function humanText(raw) {
  return raw
    .replace(/\r?\n/g, ' ')
    .replace(/^[\s;:,.-]+/, '')
    .replace(/\bid\s+[0-9a-f-]{36}\s*/gi, '')
    .replace(/^\s*number\s+\S+\s*/i, '')
    .replace(/результат\s+не\s+создан\s*/i, '')
    .replace(/Ошибка\s+при\s+заполнении\s*:?\s*/i, '')
    .replace(/\{[^{}]*Модуль\(\d+\)\}\s*:?\s*/g, '')
    .replace(/^Exception\s*:\s*/i, '')
    .replace(/\s{2,}/g, ' ')
    .replace(/^[\s;:,.-]+/, '')
    .trim();
}

// Файловая база занята (25.12.2026): базовая версия однопользовательская — пока в ней работает
// бухгалтер, публикация её не откроет. Это не отказ: задание ждёт 1, 2, 4 … 30 минут.
// 28.12.2026 (записка Яры о b12): с b12 публикация отвечает 503 и code: base_busy. До b12:
//   — a5 (RI, ipB): 422 «Ограничение базовой версии. Базовая версия не поддерживает одновременную
//     работу нескольких пользователей»;
//   — платформа до нашего кода, первый запрос после запуска веб-сервера в занятую базу: 500 простым
//     текстом «Ошибка при выполнении файловой операции». Такой запрос можно повторить.
const BUSY = /превышено\s+(?:допустимое\s+|максимальное\s+)?количество\s+(?:пользовател|соединени|сеанс)|информационная\s+база\s+(?:заблокирована|занята|уже\s+используется)|файл\s+базы\s+данных\s+уже\s+используется|база\s+используется\s+в\s+монопольном\s+режиме|ограничение\s+базовой\s+версии|ошибка\s+при\s+выполнении\s+файловой\s+операции/i;

// Причина отказа от 1С (b12): duplicate, period_closed, contractor, changed_in_1c, fill, base_busy.
// Поле есть в ответе, только когда причина одна из этих; иначе ''.
const CODES = new Set(['duplicate', 'period_closed', 'contractor', 'changed_in_1c', 'fill', 'base_busy']);
function answerCode(oneC) {
  const c = oneC && typeof oneC.code === 'string' ? oneC.code.trim().toLowerCase() : '';
  return CODES.has(c) ? c : '';
}

function parse1cAnswer({ status = 0, text = '', netError = '' }) {
  const oneC = netError ? null : unwrap(text);
  const rawMessage = String(
    (oneC && (oneC.message ?? oneC.Message)) ?? (oneC ? '' : text) ?? '',
  ) || (oneC ? '' : netError);

  // netError — запрос не дошёл или ответ не пришёл (fetch бросил исключение, таймаут).
  // Отказ 1С всегда приходит ответом с кодом, поэтому любая сетевая ошибка — «не ответила».
  const code = answerCode(oneC);
  let unreachableCode = '';
  if (code === 'base_busy') unreachableCode = 'база занята';
  else if ([502, 503, 504].includes(status)) unreachableCode = String(status);
  else if (netError) unreachableCode = 'нет связи';
  else if (status >= 400 && BUSY.test(String(rawMessage || text || ''))) unreachableCode = 'база занята';

  if (unreachableCode) {
    return {
      unreachable: true,
      ok: false,
      message: `1С не ответила вовремя (${unreachableCode})`,
      detail: (netError || `HTTP ${status}`).slice(0, 300),
      document_id: null,
      number: null,
      raw: rawMessage.slice(0, 2000),
      status,
      body: null,
      code,
    };
  }

  // Документ уже был в 1С (b12, code: duplicate) — это успех, а не отказ.
  if (code === 'duplicate') {
    const idDup = String(rawMessage).match(/\bid\s+([0-9a-f-]{36})/i);
    const docId = (oneC && typeof oneC.document_id === 'string' && oneC.document_id) || (idDup && idDup[1]) || null;
    const numDup = (oneC && oneC.number != null && String(oneC.number)) || null;
    return {
      unreachable: false,
      ok: true,
      message: 'Документ уже был в 1С',
      detail: status ? `HTTP ${status}, code duplicate` : 'code duplicate',
      document_id: docId && !/^0{8}-/.test(docId) ? docId : null,
      number: numDup,
      raw: rawMessage.slice(0, 2000),
      status,
      body: answerBody(oneC, text),
      code,
    };
  }

  const failed = status >= 400 ||
    (oneC && (oneC.error === true || oneC.error === 'true')) ||
    (oneC && typeof oneC.response === 'number' && oneC.response !== 200) ||
    /ошибка|ощибка|не создан|не вносились/i.test(rawMessage);
  // Успех — только по словам самой 1С: страница nginx или пустой ответ с кодом 200
  // документ не создают.
  const ok = !failed && /успешн/i.test(rawMessage);

  const human = humanText(rawMessage);
  const moduleLine = (rawMessage.match(/Модуль\((\d+)\)/) || [])[1] || '';
  const detail = [
    status ? `HTTP ${status}` : '',
    moduleLine ? `модуль, стр. ${moduleLine}` : '',
    oneC && oneC.build ? `сборка ${oneC.build}` : '',
  ].filter(Boolean).join(', ');

  let message;
  if (ok) message = 'Записан в 1С';
  else if (/^\s*</.test(human)) message = '1С вернула страницу вместо ответа' + (status ? ` (HTTP ${status})` : '');
  else if (human && !/успешн/i.test(human)) message = human;
  else if (!failed) message = 'Ответ 1С без подтверждения записи';
  else message = status ? `1С вернула ошибку HTTP ${status} без текста` : 'Ответ 1С пустой';

  const idMatch = rawMessage.match(/\bid\s+([0-9a-f-]{36})/i);
  // Номер — слово после «number» с цифрой: «number результат не создан» номером не считаем.
  const numMatch = rawMessage.match(/\bnumber\s+([^\s;,]*\d[^\s;,]*)/i);
  return {
    unreachable: false,
    ok,
    message,
    detail,
    document_id: idMatch && !/^0{8}-/.test(idMatch[1]) ? idMatch[1] : null,
    number: numMatch ? numMatch[1] : null,
    raw: rawMessage.slice(0, 2000),
    status,
    body: answerBody(oneC, text),
    code,
  };
}

// Ответ 1С целиком для n8n: объект — если не слишком большой, иначе текст с обрезкой.
// 23.12.2026: 900 000 знаков, как предел ответа модуля (больше модуль отказывает 413). При 20 000
// списки зарплаты и проверка check на 1500 операций доходили обрезанной строкой, не JSON.
const BODY_MAX = 900000;
// Массив (чтения зарплаты по http отдают [ { … } ]) — тоже как есть, не текстом: иначе адаптер
// отдавал n8n { data: "текст" } вместо списка.
function answerBody(oneC, text) {
  let v = oneC;
  if (!v) {
    try {
      const p = JSON.parse(String(text || '').replace(/^\uFEFF/, '').trim());
      if (Array.isArray(p)) v = p;
    } catch (_) { /* не JSON — текстом */ }
  }
  if (v && JSON.stringify(v).length <= BODY_MAX) return v;
  return String(text || '').replace(/^\uFEFF/, '').slice(0, BODY_MAX);
}

module.exports = { parse1cAnswer, humanText, answerBody };
