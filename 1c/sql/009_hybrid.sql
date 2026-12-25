-- Интеграция с 1С: транспорт hybrid и тип базы (25.12.2026).
-- Выполнять под postgres после 001–008. Скрипт идемпотентный.
--
-- Какой связью идут задания, решает тип базы и есть ли у неё публикация (HTTP-сервисы 1С):
--   файловая базовая (file_base) — hybrid: модуль, пока база открыта; модуль молчит — relay по http.
--                                  Базовая версия однопользовательская: открыта — публикация её не
--                                  откроет, закрыта — модуля нет. Вместе они покрывают оба случая;
--   файловая ПРОФ (file_prof)    — http: веб-сервер открывает базу сам, модуль не нужен для заданий
--                                  (копию справочников он присылает, пока база открыта);
--   клиент-серверная (server)    — module: регламентное задание в фоне, публикация не нужна.
--   Публикации нет — только module. Тип неизвестен — связь не меняется.
--
-- Откуда тип: карточка клиента ("My Organizations"."1C_db_mode", выбирает суперадмин) и модуль
-- (file_mode и edition в /1c/hello). Модуль — факт: расходится с карточкой — тип и связь меняются
-- (функция "1c_base_mode_report"), суперадмины и решающие по базе получают уведомление.
-- transport_pinned — связь закреплена вручную: тип меняется, связь нет, о расхождении — уведомление.
-- Ручная правка transport без закрепления держится, пока не поменяется тип или публикация.

BEGIN;

-- 1. Связь hybrid -----------------------------------------------------------
ALTER TABLE "1c_bases" DROP CONSTRAINT IF EXISTS "1c_bases_transport_check";
ALTER TABLE "1c_bases" ADD CONSTRAINT "1c_bases_transport_check"
  CHECK (transport IN ('module', 'http', 'hybrid'));

-- 2. Тип базы ----------------------------------------------------------------
ALTER TABLE "1c_bases" ADD COLUMN IF NOT EXISTS db_mode text
  CHECK (db_mode IN ('file_base', 'file_prof', 'server'));
ALTER TABLE "1c_bases" ADD COLUMN IF NOT EXISTS db_mode_source text
  CHECK (db_mode_source IN ('card', 'module'));
ALTER TABLE "1c_bases" ADD COLUMN IF NOT EXISTS edition text;            -- от модуля: base | prof
ALTER TABLE "1c_bases" ADD COLUMN IF NOT EXISTS transport_pinned boolean NOT NULL DEFAULT false;
COMMENT ON COLUMN "1c_bases".db_mode IS
  'Тип базы: file_base — файловая базовая, file_prof — файловая ПРОФ, server — клиент-серверная';
COMMENT ON COLUMN "1c_bases".transport_pinned IS 'Связь закреплена вручную: тип базы её не меняет';

-- Карточка клиента: тип базы 1С. Пишет приложение (суперадмин при заведении клиента).
-- "1C_single_user" (блокировки загрузок) пересчитывается из него: однопользовательская — file_base.
ALTER TABLE "My Organizations" ADD COLUMN IF NOT EXISTS "1C_db_mode" text
  CHECK ("1C_db_mode" IN ('file_base', 'file_prof', 'server'));

-- 3. Связь по типу -------------------------------------------------------------
CREATE OR REPLACE FUNCTION onec_transport_for(p_mode text, p_publication text)
RETURNS text
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT CASE WHEN COALESCE(trim(p_publication), '') = '' THEN 'module'
              WHEN p_mode = 'file_base' THEN 'hybrid'
              WHEN p_mode = 'file_prof' THEN 'http'
              WHEN p_mode = 'server' THEN 'module' END
$$;

-- Тип, публикация или закрепление поменялись — связь по типу (если не закреплена и тип известен).
CREATE OR REPLACE FUNCTION "1c_bases_pick_transport"()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  v text;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.db_mode IS NOT DISTINCT FROM OLD.db_mode
       AND NEW.publication IS NOT DISTINCT FROM OLD.publication
       AND NEW.transport_pinned IS NOT DISTINCT FROM OLD.transport_pinned THEN
      RETURN NEW;
    END IF;
  END IF;
  IF NEW.transport_pinned THEN
    RETURN NEW;
  END IF;
  IF NEW.db_mode IS NULL AND COALESCE(trim(NEW.publication), '') <> '' THEN
    RETURN NEW;                     -- тип неизвестен, публикация есть: связь как есть
  END IF;
  v := onec_transport_for(NEW.db_mode, NEW.publication);
  IF v IS NOT NULL THEN
    NEW.transport := v;
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS "1c_bases_pick_transport" ON "1c_bases";
CREATE TRIGGER "1c_bases_pick_transport"
  BEFORE INSERT OR UPDATE OF db_mode, publication, transport_pinned ON "1c_bases"
  FOR EACH ROW EXECUTE FUNCTION "1c_bases_pick_transport"();

-- 4. Карточка клиента → база ------------------------------------------------------
-- Тип в карточке поменяли: "1C_single_user" — по нему; у организации есть база — тип базы из карточки.
CREATE OR REPLACE FUNCTION "1c_org_db_mode_flag"()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW."1C_db_mode" IS NULL THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF NEW."1C_db_mode" IS NOT DISTINCT FROM OLD."1C_db_mode" THEN
      RETURN NEW;
    END IF;
  END IF;
  NEW."1C_single_user" := (NEW."1C_db_mode" = 'file_base');
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS "1c_org_db_mode_flag" ON "My Organizations";
CREATE TRIGGER "1c_org_db_mode_flag"
  BEFORE INSERT OR UPDATE OF "1C_db_mode" ON "My Organizations"
  FOR EACH ROW EXECUTE FUNCTION "1c_org_db_mode_flag"();

CREATE OR REPLACE FUNCTION "1c_org_db_mode_to_base"()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_card_changed boolean := true;   -- тип в карточке поменяли (или новая строка)
BEGIN
  IF NEW.base_id IS NULL OR NEW."1C_db_mode" IS NULL THEN
    RETURN NULL;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    v_card_changed := NEW."1C_db_mode" IS DISTINCT FROM OLD."1C_db_mode";
    IF NOT v_card_changed AND NEW.base_id IS NOT DISTINCT FROM OLD.base_id THEN
      RETURN NULL;
    END IF;
  END IF;
  -- Новая база (код подключения): тип берём из карточки, если модуль его ещё не сообщил.
  -- Смена типа в карточке — применяем всегда: человек решил; модуль при следующем hello
  -- поправит, если не так, и сообщит.
  UPDATE "1c_bases"
     SET db_mode = NEW."1C_db_mode", db_mode_source = 'card'
   WHERE id = NEW.base_id
     AND db_mode IS DISTINCT FROM NEW."1C_db_mode"
     AND (v_card_changed OR db_mode IS NULL);
  RETURN NULL;
END $$;

DROP TRIGGER IF EXISTS "1c_org_db_mode_to_base" ON "My Organizations";
CREATE TRIGGER "1c_org_db_mode_to_base"
  AFTER INSERT OR UPDATE OF "1C_db_mode", base_id ON "My Organizations"
  FOR EACH ROW EXECUTE FUNCTION "1c_org_db_mode_to_base"();

-- 5. Модуль сообщил тип ---------------------------------------------------------------
-- p_file_mode — база файловая, p_edition — base | prof (модуль b10+). Тип вывести нельзя
-- (файловая, редакция неизвестна) — ничего не меняется. Ответ: {changed, db_mode, transport,
-- recipients}; recipients — кому relay отправит trigger! (уведомление уже записано).
CREATE OR REPLACE FUNCTION "1c_base_mode_report"(p_base int, p_file_mode boolean, p_edition text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_mode text;
  v_b    record;
  v_new  record;
  v_rec  text;
  v_text text;
  v_rcpt int[];
  v_name jsonb := '{"file_base": "файловая базовая", "file_prof": "файловая ПРОФ", "server": "клиент-серверная"}';
  v_tr   jsonb := '{"module": "модуль", "http": "публикация (http)", "hybrid": "модуль, а без него публикация"}';
BEGIN
  v_mode := CASE WHEN p_file_mode IS FALSE THEN 'server'
                 WHEN p_file_mode AND lower(p_edition) = 'base' THEN 'file_base'
                 WHEN p_file_mode AND lower(p_edition) = 'prof' THEN 'file_prof' END;
  IF v_mode IS NULL THEN
    RETURN jsonb_build_object('changed', false);
  END IF;

  SELECT id, title, db_mode, db_mode_source, transport, transport_pinned, publication
    INTO v_b FROM "1c_bases" WHERE id = p_base FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('changed', false);
  END IF;
  IF v_b.db_mode IS NOT DISTINCT FROM v_mode THEN
    IF v_b.db_mode_source IS DISTINCT FROM 'module' THEN
      UPDATE "1c_bases" SET db_mode_source = 'module' WHERE id = p_base;
    END IF;
    RETURN jsonb_build_object('changed', false, 'db_mode', v_mode, 'transport', v_b.transport);
  END IF;

  UPDATE "1c_bases" SET db_mode = v_mode, db_mode_source = 'module'
   WHERE id = p_base
  RETURNING transport, transport_pinned INTO v_new;
  UPDATE "My Organizations" SET "1C_db_mode" = v_mode
   WHERE base_id = p_base AND "1C_db_mode" IS DISTINCT FROM v_mode;

  v_text := 'База 1С «' || v_b.title || '»: модуль сообщил — ' || (v_name ->> v_mode)
    || CASE WHEN v_b.db_mode IS NULL THEN ''
            ELSE ', в карточке было «' || (v_name ->> v_b.db_mode) || '»' END;
  IF v_new.transport IS DISTINCT FROM v_b.transport THEN
    v_text := v_text || '. Связь теперь: ' || (v_tr ->> v_new.transport)
      || ' (была: ' || (v_tr ->> v_b.transport) || ').';
  ELSE
    v_rec := onec_transport_for(v_mode, v_b.publication);
    IF v_new.transport_pinned AND v_rec IS NOT NULL AND v_rec <> v_new.transport THEN
      v_text := v_text || '. Связь закреплена вручную: ' || (v_tr ->> v_new.transport)
        || ', по типу базы нужна: ' || (v_tr ->> v_rec) || '.';
    ELSE
      v_text := v_text || '. Связь прежняя: ' || (v_tr ->> v_new.transport) || '.';
    END IF;
  END IF;
  v_rcpt := onec_tell_deciders(p_base, 0, v_text);
  RETURN jsonb_build_object('changed', true, 'db_mode', v_mode, 'transport', v_new.transport,
                            'was_transport', v_b.transport, 'message', v_text, 'recipients', to_jsonb(v_rcpt));
END $$;

-- 6. Статус для приложения: online и via у hybrid, тип базы -----------------------------------
CREATE OR REPLACE FUNCTION onec_app_status(p_jwt text)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_auth   record;
  v_user   int;
  v_super  boolean;
  v_orgs   int[];
  v_out    jsonb;
BEGIN
  SELECT * INTO v_auth FROM auth_verify(p_jwt);
  IF NOT COALESCE(v_auth.valid, false) OR v_auth.user_id IS NULL THEN
    RETURN jsonb_build_object('status', 'unauthorized');
  END IF;
  v_user := v_auth.user_id;
  v_super := EXISTS (SELECT 1 FROM "Users" u
                      WHERE u.id = v_user AND u.is_admin = 2 AND COALESCE(u.is_active, false));

  SELECT COALESCE(array_agg(o."ID"), '{}') INTO v_orgs
    FROM "My Organizations" o
   WHERE (v_super AND o.base_id IS NOT NULL)
      OR (EXISTS (SELECT 1 FROM "User_orgs" uo
                              WHERE uo.user_id = v_user AND uo.org_id = o."ID" AND uo.is_approved));

  WITH b AS (
    SELECT b.*,
           -- 009: у hybrid online — модуль на связи; молчит — задания идут через публикацию (via http).
           CASE WHEN b.transport IN ('module', 'hybrid')
                THEN COALESCE(b.last_seen > localtimestamp - interval '3 minutes', false) END AS online,
           nb.needs_build, COALESCE(nb.build_waiting, 0) AS build_waiting
      FROM "1c_bases" b
      -- Задания, которым нужна сборка новее установленной: модулю они не выдаются
      -- («Обновите модуль 1С»). Модуль ещё не представлялся — сборки не знаем, молчим.
      LEFT JOIN LATERAL (
        SELECT (array_agg(t.min_build ORDER BY onec_build_parts(t.min_build) DESC))[1] AS needs_build,
               count(*) AS build_waiting
          FROM "1c_tasks" t
         WHERE b.transport IN ('module', 'hybrid') AND b.module_build IS NOT NULL
           AND t.base_id = b.id AND t.status = 'new' AND t.min_build IS NOT NULL
           AND onec_build_parts(t.min_build) > onec_build_parts(b.module_build)
      ) nb ON true
     WHERE b.id IN (SELECT base_id FROM "My Organizations" WHERE "ID" = ANY (v_orgs))
  ),
  w AS (
    SELECT t.id, t.org_id, t.base_id, t.result_id, t.created_at
      FROM "1c_tasks" t
     WHERE t.status IN ('new', 'taken') AND t.org_id = ANY (v_orgs)
  )
  SELECT jsonb_build_object(
    'status', 'ok',
    'superadmin', v_super,
    'orgs', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
               'org_id', o."ID", 'base_id', b.id, 'transport', b.transport, 'state', b.state,
               'db_mode', COALESCE(b.db_mode, o."1C_db_mode"),
               'via', CASE b.transport WHEN 'http' THEN 'http' WHEN 'module' THEN 'module'
                        WHEN 'hybrid' THEN CASE WHEN b.online THEN 'module' ELSE 'http' END END,
               'module_build', b.module_build, 'needs_build', b.needs_build,
               'build_waiting', b.build_waiting,
               'online', b.online,
               'last_seen', to_char(b.last_seen, 'YYYY-MM-DD"T"HH24:MI:SS'),
               'waiting', (SELECT count(*) FROM w WHERE w.org_id = o."ID"),
               'can_manage', v_super OR onec_can_manage(v_user, o."ID"),
               'post_mode', o.post_mode)
             ORDER BY o."ID")
        FROM "My Organizations" o LEFT JOIN b ON b.id = o.base_id
       WHERE o."ID" = ANY (v_orgs)), '[]'),
    'waiting', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
               'task_id', x.id, 'org_id', x.org_id, 'result_id', x.result_id, 'raw_id', x.raw_id,
               'since', to_char(x.created_at, 'YYYY-MM-DD"T"HH24:MI:SS'))
             ORDER BY x.id)
        FROM (SELECT w.*, r."RAW_ID" AS raw_id
                FROM w LEFT JOIN "Results" r ON r."Result_ID" = w.result_id
               WHERE w.result_id IS NOT NULL
               ORDER BY w.id DESC LIMIT 300) x), '[]'),
    'bases', CASE WHEN v_super THEN COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
               'base_id', b.id, 'title', b.title, 'hosting', b.hosting, 'transport', b.transport,
               'state', b.state, 'module_build', b.module_build, 'platform', b.platform,
               'needs_build', b.needs_build, 'build_waiting', b.build_waiting,
               'file_mode', b.file_mode, 'online', b.online,
               'db_mode', b.db_mode, 'db_mode_source', b.db_mode_source, 'edition', b.edition,
               'transport_pinned', b.transport_pinned, 'publication', b.publication IS NOT NULL AND trim(b.publication) <> '',
               'via', CASE b.transport WHEN 'http' THEN 'http' WHEN 'module' THEN 'module'
                        WHEN 'hybrid' THEN CASE WHEN b.online THEN 'module' ELSE 'http' END END,
               'last_seen', to_char(b.last_seen, 'YYYY-MM-DD"T"HH24:MI:SS'),
               'queued', (SELECT count(*) FROM "1c_tasks" t WHERE t.base_id = b.id AND t.status = 'new'),
               'taken', (SELECT count(*) FROM "1c_tasks" t WHERE t.base_id = b.id AND t.status = 'taken'),
               'failed_day', (SELECT count(*) FROM "1c_tasks" t
                               WHERE t.base_id = b.id AND t.status = 'failed'
                                 AND t.done_at > localtimestamp - interval '1 day'),
               'instance', (SELECT jsonb_build_object(
                                     'id', i.id, 'details', i.details,
                                     'first_seen', to_char(i.first_seen, 'YYYY-MM-DD"T"HH24:MI:SS'),
                                     'last_seen', to_char(i.last_seen, 'YYYY-MM-DD"T"HH24:MI:SS'))
                              FROM "1c_instances" i WHERE i.base_id = b.id AND i.status = 'active'),
               'pending', (SELECT count(*) FROM "1c_instances" i
                            WHERE i.base_id = b.id AND i.status = 'pending'))
             ORDER BY b.id)
        FROM b), '[]') END
  ) INTO v_out;

  RETURN v_out;
END $$;

REVOKE ALL ON FUNCTION "1c_base_mode_report"(int, boolean, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION "1c_base_mode_report"(int, boolean, text) TO relay_1c;
GRANT EXECUTE ON FUNCTION onec_transport_for(text, text) TO relay_1c;
GRANT EXECUTE ON FUNCTION onec_app_status(text) TO relay_1c;
-- relay пишет edition в hello (UPDATE "1c_bases" у relay_1c уже есть с 002).

COMMIT;

-- Проверка:
-- SELECT id, title, transport, db_mode, db_mode_source, edition, transport_pinned, publication IS NOT NULL AS pub
--   FROM "1c_bases" ORDER BY id;
--
-- Закрепить связь вручную (тип её больше не меняет):
--   UPDATE "1c_bases" SET transport = 'http', transport_pinned = true WHERE id = <base_id>;
-- Снять закрепление (связь сразу пересчитается по типу):
--   UPDATE "1c_bases" SET transport_pinned = false WHERE id = <base_id>;
-- Тип базы вручную (как из карточки):
--   UPDATE "My Organizations" SET "1C_db_mode" = 'file_base' WHERE "ID" = <org_id>;
--
-- Откат (связь hybrid вернуть на http до удаления значения):
-- BEGIN;
-- UPDATE "1c_bases" SET transport = 'http' WHERE transport = 'hybrid';
-- DROP TRIGGER IF EXISTS "1c_org_db_mode_to_base" ON "My Organizations";
-- DROP TRIGGER IF EXISTS "1c_org_db_mode_flag" ON "My Organizations";
-- DROP TRIGGER IF EXISTS "1c_bases_pick_transport" ON "1c_bases";
-- DROP FUNCTION IF EXISTS "1c_base_mode_report"(int, boolean, text);
-- DROP FUNCTION IF EXISTS "1c_org_db_mode_to_base"();
-- DROP FUNCTION IF EXISTS "1c_org_db_mode_flag"();
-- DROP FUNCTION IF EXISTS "1c_bases_pick_transport"();
-- DROP FUNCTION IF EXISTS onec_transport_for(text, text);
-- ALTER TABLE "My Organizations" DROP COLUMN IF EXISTS "1C_db_mode";
-- ALTER TABLE "1c_bases" DROP COLUMN IF EXISTS transport_pinned, DROP COLUMN IF EXISTS edition,
--   DROP COLUMN IF EXISTS db_mode_source, DROP COLUMN IF EXISTS db_mode;
-- ALTER TABLE "1c_bases" DROP CONSTRAINT IF EXISTS "1c_bases_transport_check";
-- ALTER TABLE "1c_bases" ADD CONSTRAINT "1c_bases_transport_check" CHECK (transport IN ('module', 'http'));
-- COMMIT;
-- затем повторно выполнить 006_app_status.sql (прежняя onec_app_status).
