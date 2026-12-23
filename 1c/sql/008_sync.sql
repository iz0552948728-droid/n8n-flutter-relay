-- 008: этап 2 — копия справочников 1С (POST /1c/sync), 23.12.2026.
-- Выполнять под postgres в базе BUH после 001–007. Повторный запуск безопасен.
--
-- Модуль 1С шлёт строки справочников порциями (формат — записка «Задачи для Яры», раздел 2):
-- полная выгрузка (mode full: sync_id, part с нуля, last) и изменения (mode changes, removed).
-- Шлюз кладёт строки как есть в "1c_catalog" — одна строка на объект 1С в базе — и тут же
-- раскладывает нужные по рабочим таблицам функцией "1c_sync_apply":
--   counterparties → "CounterParties" (как «GetCounterParties Worker»: привязка ко всем
--                    организациям базы в ORG_ID; помеченные на удаление и удалённые —
--                    отвязываются, без привязок — удаляются);
--   contracts      → "1c_contracts" по организации из реквизита «Организация»;
--   прочие (orgs, chart, bank_accounts, nomenclature, employees, individuals) — пока только
--                    в "1c_catalog", рабочие таблицы для них — следующим шагом.
-- Сверка: "1c_sync_check" считает по копии то же, что модуль присылает в hello.checks:
-- количество и MD5 строк «id:ВерсияДанных», отсортированных по id и соединённых \n.

BEGIN;

-- Копия справочников: строки модуля как есть ----------------------------------------
CREATE TABLE IF NOT EXISTS "1c_catalog" (
  base_id     int NOT NULL REFERENCES "1c_bases"(id),
  object      text NOT NULL,          -- counterparties, contracts, ...
  id_1c       uuid NOT NULL,          -- Ссылка
  version     text NOT NULL,          -- ВерсияДанных
  deleted     boolean NOT NULL DEFAULT false,  -- ПометкаУдаления
  org_ref     uuid,                   -- Организация (у договоров, счетов, сотрудников)
  data        jsonb NOT NULL,         -- строка целиком: русские имена реквизитов
  full_mark   uuid,                   -- sync_id полной выгрузки, которая видела строку
  updated_at  timestamp NOT NULL DEFAULT now(),
  PRIMARY KEY (base_id, object, id_1c)
);

-- Состояние полной выгрузки и сверки -------------------------------------------------
ALTER TABLE "1c_sync_state" ADD COLUMN IF NOT EXISTS full_sync_id uuid;      -- идёт полная выгрузка
ALTER TABLE "1c_sync_state" ADD COLUMN IF NOT EXISTS full_next_part int;     -- какую порцию ждём
ALTER TABLE "1c_sync_state" ADD COLUMN IF NOT EXISTS full_part_at timestamp; -- когда пришла последняя
ALTER TABLE "1c_sync_state" ADD COLUMN IF NOT EXISTS full_requested boolean NOT NULL DEFAULT false;
ALTER TABLE "1c_sync_state" ADD COLUMN IF NOT EXISTS check_at timestamp;     -- последняя сверка
ALTER TABLE "1c_sync_state" ADD COLUMN IF NOT EXISTS check_ok boolean;

-- Ссылка 1С из строки: {id, name, code} или сама строка GUID. Пустая ссылка — NULL.
CREATE OR REPLACE FUNCTION onec_ref(v jsonb)
RETURNS uuid
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT CASE WHEN s ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
               AND s <> '00000000-0000-0000-0000-000000000000' THEN s::uuid END
    FROM (SELECT lower(CASE jsonb_typeof(v) WHEN 'string' THEN v #>> '{}'
                                             WHEN 'object' THEN v ->> 'id' END) AS s) x
$$;

-- Количество и хэш объекта по копии — так же, как модуль считает для hello.checks.
CREATE OR REPLACE FUNCTION "1c_sync_check"(p_base int, p_object text)
RETURNS TABLE(rows_count int, checksum text)
LANGUAGE sql
STABLE
AS $$
  SELECT count(*)::int,
         md5(COALESCE(string_agg(id_1c::text || ':' || version, E'\n' ORDER BY id_1c::text COLLATE "C"), ''))
    FROM "1c_catalog" WHERE base_id = p_base AND object = p_object
$$;

-- Наша организация по ссылке «Организация» строки 1С. Сначала по копии справочника
-- организаций (ИНН и КПП), потом по "My Organizations"."1C_ID", потом — единственная
-- организация базы. Не нашлась — NULL.
CREATE OR REPLACE FUNCTION "1c_sync_org"(p_base int, p_ref uuid)
RETURNS int
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_inn text; v_kpp text; v_id int; v_n int;
BEGIN
  IF p_ref IS NOT NULL THEN
    SELECT nullif(trim(data ->> 'ИНН'), ''), nullif(trim(data ->> 'КПП'), '')
      INTO v_inn, v_kpp
      FROM "1c_catalog" WHERE base_id = p_base AND object = 'orgs' AND id_1c = p_ref;
    IF v_inn IS NOT NULL THEN
      SELECT min(o."ID"), count(*) INTO v_id, v_n FROM "My Organizations" o
       WHERE o.base_id = p_base AND trim(o."INN_ORG") = v_inn
         AND (v_kpp IS NULL OR nullif(trim(o."KPP_ORG"::text), '') IS NULL OR trim(o."KPP_ORG"::text) = v_kpp);
      IF v_n = 1 THEN RETURN v_id; END IF;
    END IF;
    SELECT min(o."ID"), count(*) INTO v_id, v_n FROM "My Organizations" o
     WHERE o.base_id = p_base AND o."1C_ID" = p_ref;
    IF v_n = 1 THEN RETURN v_id; END IF;
  END IF;
  SELECT min(o."ID"), count(*) INTO v_id, v_n FROM "My Organizations" o WHERE o.base_id = p_base;
  RETURN CASE WHEN v_n = 1 THEN v_id END;
END $$;

-- Разложить строки копии по рабочим таблицам. p_ids — строки, которые пришли (есть в копии),
-- p_removed — удалённые из копии. Возвращает, сколько строк рабочих таблиц изменилось.
CREATE OR REPLACE FUNCTION "1c_sync_apply"(p_base int, p_object text, p_ids uuid[], p_removed uuid[])
RETURNS int
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_orgs text[];
  v_gone uuid[];
  v_n int := 0;
  v_k int;
BEGIN
  p_ids := COALESCE(p_ids, '{}');
  p_removed := COALESCE(p_removed, '{}');

  IF p_object = 'counterparties' THEN
    SELECT array_agg(o."ID"::text ORDER BY o."ID") INTO v_orgs
      FROM "My Organizations" o WHERE o.base_id = p_base;
    IF v_orgs IS NULL THEN RETURN 0; END IF;

    -- Действующие: завести или обновить, привязать ко всем организациям базы.
    -- Наименование — новым псевдонимом в Title_CP, старые не трогаем (по ним ищут чеки).
    WITH src AS (
      SELECT c.id_1c,
             COALESCE(nullif(trim(c.data ->> 'НаименованиеПолное'), ''), nullif(trim(c.data ->> 'Наименование'), ''), '') AS title,
             COALESCE(nullif(trim(c.data ->> 'ИНН'), ''), '0') AS inn,
             COALESCE(nullif(trim(c.data ->> 'КПП'), ''), '0') AS kpp
        FROM "1c_catalog" c
       WHERE c.base_id = p_base AND c.object = 'counterparties' AND c.id_1c = ANY(p_ids) AND NOT c.deleted)
    INSERT INTO "CounterParties" ("ID", "Title_CP", "INN_CP", "KPP_CP", "ORG_ID", "Created_at", "Updated_at")
    SELECT id_1c, ARRAY[title], inn, kpp, v_orgs, now(), now() FROM src
    ON CONFLICT ("ID") DO UPDATE SET
      "INN_CP" = EXCLUDED."INN_CP",
      "KPP_CP" = EXCLUDED."KPP_CP",
      "Title_CP" = CASE WHEN EXCLUDED."Title_CP"[1] = '' OR EXCLUDED."Title_CP"[1] = ANY(COALESCE("CounterParties"."Title_CP", '{}'))
                        THEN "CounterParties"."Title_CP"
                        ELSE array_append(COALESCE("CounterParties"."Title_CP", '{}'), EXCLUDED."Title_CP"[1]) END,
      "ORG_ID" = ARRAY(SELECT DISTINCT x FROM unnest(COALESCE("CounterParties"."ORG_ID", '{}') || EXCLUDED."ORG_ID") x ORDER BY x),
      "Updated_at" = now();
    GET DIAGNOSTICS v_k = ROW_COUNT; v_n := v_n + v_k;

    -- Помеченные на удаление и удалённые — отвязать от организаций базы; без привязок — удалить.
    SELECT array_agg(id) INTO v_gone FROM (
      SELECT unnest(p_removed) AS id
      UNION
      SELECT c.id_1c FROM "1c_catalog" c
       WHERE c.base_id = p_base AND c.object = 'counterparties' AND c.id_1c = ANY(p_ids) AND c.deleted) g;
    IF v_gone IS NOT NULL THEN
      UPDATE "CounterParties"
         SET "ORG_ID" = ARRAY(SELECT x FROM unnest("ORG_ID") x WHERE x <> ALL(v_orgs) ORDER BY x),
             "Updated_at" = now()
       WHERE "ID" = ANY(v_gone) AND "ORG_ID" && v_orgs;
      GET DIAGNOSTICS v_k = ROW_COUNT; v_n := v_n + v_k;
      DELETE FROM "CounterParties" WHERE "ID" = ANY(v_gone) AND cardinality(COALESCE("ORG_ID", '{}')) = 0;
    END IF;

  ELSIF p_object = 'contracts' THEN
    -- Договор живёт у одной организации: прежнюю запись (если организация сменилась) убираем.
    DELETE FROM "1c_contracts" k
     USING "My Organizations" o
     WHERE o."ID" = k.org_id AND o.base_id = p_base AND k.id_1c = ANY(p_ids || p_removed);
    INSERT INTO "1c_contracts" (org_id, id_1c, cp_id, number, date, name, kind, deleted, updated_at)
    SELECT x.org_id, x.id_1c, x.cp_id, x.number, x.date, x.name, x.kind, x.deleted, now()
      FROM (SELECT "1c_sync_org"(p_base, c.org_ref) AS org_id, c.id_1c,
                   onec_ref(c.data -> 'Владелец') AS cp_id,
                   nullif(trim(c.data ->> 'Номер'), '') AS number,
                   CASE WHEN c.data ->> 'Дата' ~ '^\d{4}-\d{2}-\d{2}' AND left(c.data ->> 'Дата', 4) <> '0001'
                        THEN left(c.data ->> 'Дата', 10)::date END AS date,
                   nullif(trim(c.data ->> 'Наименование'), '') AS name,
                   nullif(trim(COALESCE(c.data -> 'ВидДоговора' ->> 'name', c.data ->> 'ВидДоговора')), '') AS kind,
                   c.deleted
              FROM "1c_catalog" c
             WHERE c.base_id = p_base AND c.object = 'contracts' AND c.id_1c = ANY(p_ids)) x
     WHERE x.org_id IS NOT NULL AND x.cp_id IS NOT NULL;
    GET DIAGNOSTICS v_k = ROW_COUNT; v_n := v_n + v_k;

  ELSIF p_object = 'orgs' THEN
    -- Организации пришли позже договоров: разложить договоры заново по ИНН и КПП.
    SELECT array_agg(id_1c) INTO v_gone FROM "1c_catalog" WHERE base_id = p_base AND object = 'contracts';
    IF v_gone IS NOT NULL THEN
      v_n := "1c_sync_apply"(p_base, 'contracts', v_gone, '{}');
    END IF;
  END IF;

  RETURN v_n;
END $$;

-- Новая действующая установка (подключение по коду, «Переезд» в тревоге) — копию собрать заново.
CREATE OR REPLACE FUNCTION "1c_sync_on_instance"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.status = 'active' THEN RETURN NULL; END IF;  -- уже была действующей
  UPDATE "1c_sync_state" SET full_requested = true WHERE base_id = NEW.base_id;
  RETURN NULL;
END $$;

DROP TRIGGER IF EXISTS "1c_sync_on_instance" ON "1c_instances";
CREATE TRIGGER "1c_sync_on_instance"
  AFTER INSERT OR UPDATE OF status ON "1c_instances"
  FOR EACH ROW WHEN (NEW.status = 'active')
  EXECUTE FUNCTION "1c_sync_on_instance"();

-- Права --------------------------------------------------------------------------------
GRANT SELECT, INSERT, UPDATE, DELETE ON "1c_catalog" TO relay_1c;
GRANT SELECT ON "1c_catalog" TO n8n_app;
REVOKE ALL ON FUNCTION "1c_sync_apply"(int, text, uuid[], uuid[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION "1c_sync_org"(int, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION "1c_sync_apply"(int, text, uuid[], uuid[]) TO relay_1c;
GRANT EXECUTE ON FUNCTION "1c_sync_org"(int, uuid) TO relay_1c, n8n_app;
GRANT EXECUTE ON FUNCTION "1c_sync_check"(int, text) TO relay_1c, n8n_app;
GRANT EXECUTE ON FUNCTION onec_ref(jsonb) TO relay_1c, n8n_app;

COMMIT;

-- Проверка после выгрузки:
--   SELECT base_id, object, count(*), count(*) FILTER (WHERE deleted) AS deleted
--     FROM "1c_catalog" GROUP BY 1, 2 ORDER BY 1, 2;
--   SELECT base_id, object, last_full, last_change, rows_count, check_at, check_ok, full_requested
--     FROM "1c_sync_state" ORDER BY 1, 3;
-- Откат:
-- BEGIN;
-- DROP TRIGGER IF EXISTS "1c_sync_on_instance" ON "1c_instances";
-- DROP FUNCTION IF EXISTS "1c_sync_on_instance"(), "1c_sync_apply"(int, text, uuid[], uuid[]),
--   "1c_sync_org"(int, uuid), "1c_sync_check"(int, text), onec_ref(jsonb);
-- DROP TABLE IF EXISTS "1c_catalog";
-- ALTER TABLE "1c_sync_state" DROP COLUMN IF EXISTS full_sync_id, DROP COLUMN IF EXISTS full_next_part,
--   DROP COLUMN IF EXISTS full_part_at, DROP COLUMN IF EXISTS full_requested,
--   DROP COLUMN IF EXISTS check_at, DROP COLUMN IF EXISTS check_ok;
-- COMMIT;
