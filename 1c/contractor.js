// Контрагент в документе задания post_document (правило из «Записи контрагентов», 16.12.2026).
//
// Документ несёт контрагента реквизитами в поле cp, а не только contractorid:
//   cp: { mode: 'existing' | 'new', id, name, name_full, inn, kpp, category,
//         account, bik, foreign: { country, reg_number } | null }
// existing — человек выбрал контрагента из 1С, id обязателен.
// new      — 1С ищет его по ИНН+КПП, по ИНН, по точному наименованию, а не найдя — заводит
//            (вместе со счётом по номеру и БИК) в той же транзакции, что и документ.
//
// Модуль 1С делает это сам. Для баз на старой связи диспетчер повторяет то же двумя
// вызовами внутри одного задания: Contractors_Loading → contractorid → Purchases_Loading.
// Документ без cp уходит как есть (contractorid уже в нём).

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const digits = (v) => String(v == null ? '' : v).replace(/\D/g, '');
const text = (v, max = 300) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, max);

class CpError extends Error {}

// Проверка заполнения до записи: то, что 1С сейчас молча глотает.
function normalizeCp(cp) {
  if (!cp || typeof cp !== 'object') throw new CpError('Нет данных контрагента (cp)');
  const mode = String(cp.mode || '').trim();
  if (mode === 'existing') {
    const id = String(cp.id || '').trim().toLowerCase();
    if (!GUID.test(id)) throw new CpError('Контрагент не выбран: нет id контрагента из 1С');
    return { mode, id, inn: digits(cp.inn), kpp: digits(cp.kpp), name_full: text(cp.name_full || cp.name) };
  }
  if (mode !== 'new') throw new CpError(`Неизвестный режим контрагента «${mode}»: нужен existing или new`);

  // 29.12.2026 (b12): id, присланный n8n для нового контрагента, — requested_id в created.contractors:
  // по нему находят запись и ставят в документ её настоящий id. Не GUID — не передаём.
  const requested = String(cp.id || '').trim().toLowerCase();
  const out = {
    mode,
    requested_id: GUID.test(requested) ? requested : '',
    name: text(cp.name || cp.name_full, 150),
    name_full: text(cp.name_full || cp.name),
    inn: digits(cp.inn),
    kpp: digits(cp.kpp),
    category: text(cp.category, 60),
    account: digits(cp.account),
    bik: digits(cp.bik),
    foreign: cp.foreign && typeof cp.foreign === 'object'
      ? { country: text(cp.foreign.country, 100), reg_number: text(cp.foreign.reg_number, 60) }
      : null,
  };
  if (!out.name_full) throw new CpError('У нового контрагента нет наименования');
  if (out.foreign) return out;
  if (out.inn && ![10, 12].includes(out.inn.length)) {
    throw new CpError(`ИНН контрагента «${out.inn}» — нужно 10 или 12 цифр`);
  }
  if (out.kpp && out.kpp.length !== 9) throw new CpError(`КПП контрагента «${out.kpp}» — нужно 9 цифр`);
  if (out.kpp && out.inn.length !== 10) throw new CpError('КПП бывает только у организации с ИНН из 10 цифр');
  if (Boolean(out.account) !== Boolean(out.bik)) {
    throw new CpError('Счёт контрагента указывается вместе с БИК');
  }
  if (out.account && out.account.length !== 20) throw new CpError(`Счёт контрагента «${out.account}» — нужно 20 цифр`);
  if (out.bik && out.bik.length !== 9) throw new CpError(`БИК банка контрагента «${out.bik}» — нужно 9 цифр`);
  return out;
}

// Тело Contractors_Loading — как в узле HTTP Request3 воркфлоу Paul's 1.
function contractorsLoadingBody(cp) {
  return [{
    id: '',
    name: cp.name,
    nameFull: cp.name_full,
    inn: cp.inn,
    kpp: cp.kpp,
    okpo: '',
    category: cp.category,
    rchMainNumber: cp.account,
    rchMainBIK: cp.bik,
  }];
}

module.exports = { normalizeCp, contractorsLoadingBody, CpError, GUID };
