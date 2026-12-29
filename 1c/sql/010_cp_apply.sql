-- Интеграция с 1С: новый контрагент внутри задания документа (29.12.2026).
-- Выполнять под postgres после 001–009. Скрипт идемпотентный.
--
-- Paul's 1 больше не заводит нового контрагента отдельным заданием (ждать его 55 секунд при закрытой
-- 1С — значит задавать вопрос по кругу). Документ уходит в очередь с cp { mode: 'new', id, ... }:
-- id — временный, uuid v5 от организации и реквизитов. 1С (модуль b8+ или диспетчер relay по http)
-- находит или заводит карточку и пишет в результат задания created.contractors:
--   { id, inn, kpp, name, action: found | created, requested_id | requested_ids }.
-- Настоящий id может отличаться от временного (action found — в 1С уже была карточка).
--
-- Этот скрипт ставит настоящий id на место временного, в каком бы порядке ни пришли запись и ответ:
--   1. "1c_cp_map" — временный id → настоящий, по каждому заданию с created.contractors;
--   2. триггер на "1c_tasks" (задание done или failed) — "1c_cp_apply": карточка в "CounterParties"
--      (как копия справочника: ко всем организациям базы), соответствие в "1c_cp_map", замена в
--      "Results"."CP_ID" и "CounterParty_accounts", счёт из cp документа;
--   3. триггер на "Results" — строка, записанная уже после ответа (n8n ждал задание и пишет итог
--      следом), сразу получает настоящий id.
-- Ошибка в подстановке не мешает сохранить результат задания: она уходит в журнал PostgreSQL (WARNING).

BEGIN;

CREATE TABLE IF NOT EXISTS "1c_cp_map" (
  requested_id uuid PRIMARY KEY,           -- временный id из cp документа
  cp_id        uuid NOT NULL,              -- карточка в 1С
  org_id       int,
  task_id      bigint,
  action       text,                       -- found | created
  created_at   timestamp NOT NULL DEFAULT now()
);

-- Подстановка по одному заданию. Возвращает, сколько временных id заменено.
CREATE OR REPLACE FUNCTION "1c_cp_apply"(p_task bigint)
RETURNS int
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  t record;
  c jsonb;
  v_id uuid;
  v_rids uuid[];
  v_rid uuid;
  v_orgs text[];
  v_doc jsonb;
  v_acc text;
  v_bik text;
  v_n int := 0;
  GUID constant text := '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';
BEGIN
  SELECT id, base_id, org_id, payload, result INTO t FROM "1c_tasks" WHERE id = p_task;
  IF NOT FOUND OR jsonb_typeof(t.result -> 'created' -> 'contractors') IS DISTINCT FROM 'array' THEN
    RETURN 0;
  END IF;

  SELECT array_agg(o."ID"::text ORDER BY o."ID") INTO v_orgs
    FROM "My Organizations" o WHERE o.base_id = t.base_id;
  IF v_orgs IS NULL AND t.org_id IS NOT NULL THEN v_orgs := ARRAY[t.org_id::text]; END IF;

  FOR c IN SELECT * FROM jsonb_array_elements(t.result -> 'created' -> 'contractors') LOOP
    CONTINUE WHEN COALESCE(c ->> 'id', '') !~ GUID;
    v_id := (c ->> 'id')::uuid;
    SELECT array_agg(DISTINCT x::uuid) INTO v_rids
      FROM (SELECT c ->> 'requested_id' AS x
            UNION ALL
            SELECT jsonb_array_elements_text(CASE WHEN jsonb_typeof(c -> 'requested_ids') = 'array'
                                                  THEN c -> 'requested_ids' ELSE '[]'::jsonb END)) r
     WHERE COALESCE(x, '') ~ GUID;

    -- Карточка — в копию контрагентов, как "1c_sync_apply": наименование новым псевдонимом.
    INSERT INTO "CounterParties" ("ID", "Title_CP", "INN_CP", "KPP_CP", "ORG_ID", "Created_at", "Updated_at")
    VALUES (v_id, ARRAY[COALESCE(nullif(trim(c ->> 'name'), ''), '')],
            COALESCE(nullif(regexp_replace(COALESCE(c ->> 'inn', ''), '\D', '', 'g'), ''), '0'),
            COALESCE(nullif(regexp_replace(COALESCE(c ->> 'kpp', ''), '\D', '', 'g'), ''), '0'),
            COALESCE(v_orgs, '{}'), now(), now())
    ON CONFLICT ("ID") DO UPDATE SET
      "Title_CP" = CASE WHEN EXCLUDED."Title_CP"[1] = '' OR EXCLUDED."Title_CP"[1] = ANY(COALESCE("CounterParties"."Title_CP", '{}'))
                        THEN "CounterParties"."Title_CP"
                        ELSE array_append(COALESCE("CounterParties"."Title_CP", '{}'), EXCLUDED."Title_CP"[1]) END,
      "ORG_ID" = ARRAY(SELECT DISTINCT x FROM unnest(COALESCE("CounterParties"."ORG_ID", '{}') || EXCLUDED."ORG_ID") x ORDER BY x),
      "Updated_at" = now();

    CONTINUE WHEN v_rids IS NULL;
    FOREACH v_rid IN ARRAY v_rids LOOP
      INSERT INTO "1c_cp_map" (requested_id, cp_id, org_id, task_id, action)
      VALUES (v_rid, v_id, t.org_id, t.id, nullif(c ->> 'action', ''))
      ON CONFLICT (requested_id) DO UPDATE SET cp_id = EXCLUDED.cp_id, task_id = EXCLUDED.task_id,
        action = EXCLUDED.action, org_id = EXCLUDED.org_id;
      v_n := v_n + 1;
      CONTINUE WHEN v_rid = v_id;

      UPDATE "Results" SET "CP_ID" = v_id WHERE "CP_ID"::text = v_rid::text;
      BEGIN
        UPDATE "CounterParty_accounts" SET "CP_ID" = v_id WHERE "CP_ID"::text = v_rid::text;
      EXCEPTION WHEN OTHERS THEN
        -- такой счёт у настоящей карточки уже есть
        DELETE FROM "CounterParty_accounts" WHERE "CP_ID"::text = v_rid::text;
      END;
    END LOOP;

    -- Счёт контрагента из cp документа (Paul's 1 не пишет его под временным id).
    SELECT d INTO v_doc
      FROM jsonb_array_elements(CASE WHEN jsonb_typeof(t.payload) = 'array' THEN t.payload
                                     ELSE jsonb_build_array(t.payload) END) d
     WHERE d -> 'cp' ->> 'mode' = 'new' AND lower(d -> 'cp' ->> 'id') IN (SELECT lower(x::text) FROM unnest(v_rids) x)
     LIMIT 1;
    v_acc := regexp_replace(COALESCE(v_doc -> 'cp' ->> 'account', ''), '\D', '', 'g');
    v_bik := regexp_replace(COALESCE(v_doc -> 'cp' ->> 'bik', ''), '\D', '', 'g');
    IF t.org_id IS NOT NULL AND v_acc ~ '^\d{20}$' AND v_bik ~ '^\d{9}$' THEN
      BEGIN
        INSERT INTO "CounterParty_accounts" ("ORG_ID", "CP_ID", "BankAccount", "BIC", "source")
        VALUES (t.org_id, v_id, v_acc, v_bik, 'statement')
        ON CONFLICT ("ORG_ID", "CP_ID", "BankAccount", "BIC") DO UPDATE SET "last_seen_at" = now();
      EXCEPTION WHEN OTHERS THEN
        RAISE WARNING '1c_cp_apply: задание %, счёт контрагента не записан: %', t.id, SQLERRM;
      END;
    END IF;
  END LOOP;
  RETURN v_n;
END $$;

-- Задание закончилось: подставить. Сбой подстановки результат задания не откатывает.
CREATE OR REPLACE FUNCTION "1c_tasks_cp_apply"() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  BEGIN
    PERFORM "1c_cp_apply"(NEW.id);
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING '1c_cp_apply: задание %: %', NEW.id, SQLERRM;
  END;
  RETURN NULL;
END $$;

DROP TRIGGER IF EXISTS "1c_tasks_cp_apply" ON "1c_tasks";
CREATE TRIGGER "1c_tasks_cp_apply"
  AFTER UPDATE OF status, result ON "1c_tasks"
  FOR EACH ROW
  WHEN (NEW.status IN ('done', 'failed') AND NEW.result ? 'created')
  EXECUTE FUNCTION "1c_tasks_cp_apply"();

-- Строка документа записана после ответа 1С — сразу настоящий id.
CREATE OR REPLACE FUNCTION "1c_results_cp_map"() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_id uuid;
BEGIN
  IF NEW."CP_ID" IS NOT NULL AND NEW."CP_ID"::text ~ '^[0-9a-fA-F-]{36}$' THEN
    SELECT cp_id INTO v_id FROM "1c_cp_map" WHERE requested_id = NEW."CP_ID"::text::uuid;
    IF v_id IS NOT NULL AND v_id::text <> NEW."CP_ID"::text THEN
      NEW."CP_ID" := v_id;
    END IF;
  END IF;
  RETURN NEW;
EXCEPTION WHEN OTHERS THEN
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS "1c_results_cp_map" ON "Results";
CREATE TRIGGER "1c_results_cp_map"
  BEFORE INSERT OR UPDATE OF "CP_ID" ON "Results"
  FOR EACH ROW EXECUTE FUNCTION "1c_results_cp_map"();

GRANT SELECT ON "1c_cp_map" TO relay_1c, n8n_app;
GRANT EXECUTE ON FUNCTION "1c_cp_apply"(bigint) TO n8n_app;

COMMIT;

-- Проверка после записи документа с новым контрагентом:
--   SELECT * FROM "1c_cp_map" ORDER BY created_at DESC LIMIT 10;
-- Повторить подстановку по заданию вручную:
--   SELECT "1c_cp_apply"(<task_id>);
--
-- Откат:
-- BEGIN;
-- DROP TRIGGER IF EXISTS "1c_results_cp_map" ON "Results";
-- DROP TRIGGER IF EXISTS "1c_tasks_cp_apply" ON "1c_tasks";
-- DROP FUNCTION IF EXISTS "1c_results_cp_map"();
-- DROP FUNCTION IF EXISTS "1c_tasks_cp_apply"();
-- DROP FUNCTION IF EXISTS "1c_cp_apply"(bigint);
-- DROP TABLE IF EXISTS "1c_cp_map";
-- COMMIT;
