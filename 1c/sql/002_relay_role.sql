-- Роль relay_1c: шлюз 1С на relay ходит в базу только под ней.
-- Выполнять под postgres в базе BUH после 001_tables.sql. Повторный запуск безопасен.
--
-- Пароля в скрипте нет, чтобы он не попал в журнал сервера открытым текстом.
-- После скрипта задать пароль в psql (хэш считает сам psql):
--   \password relay_1c
-- Без пароля роль войти не сможет.

BEGIN;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'relay_1c') THEN
    CREATE ROLE relay_1c LOGIN CONNECTION LIMIT 10;
  ELSE
    ALTER ROLE relay_1c LOGIN CONNECTION LIMIT 10;
  END IF;
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO relay_1c', current_database());
END $$;

-- Время в запросах шлюза — время сервера, как у n8n
ALTER ROLE relay_1c SET timezone = 'Europe/Moscow';

GRANT USAGE ON SCHEMA public TO relay_1c;

-- Таблицы интеграции: всё
GRANT SELECT, INSERT, UPDATE, DELETE ON
  "1c_bases", "1c_instances", "1c_pair_codes", "1c_tasks", "1c_sync_state", "1c_contracts"
  TO relay_1c;
GRANT USAGE, SELECT ON SEQUENCE
  "1c_bases_id_seq", "1c_instances_id_seq", "1c_tasks_id_seq"
  TO relay_1c;

-- Организации: только чтение нужных колонок (сопоставление по ИНН в /1c/hello)
GRANT SELECT ("ID", "Title_ORG", "INN_ORG", "KPP_ORG", "1C_ID", base_id, post_mode)
  ON "My Organizations" TO relay_1c;

COMMIT;

-- Откат:
-- REVOKE ALL ON "1c_bases", "1c_instances", "1c_pair_codes", "1c_tasks", "1c_sync_state", "1c_contracts" FROM relay_1c;
-- REVOKE ALL ON SEQUENCE "1c_bases_id_seq", "1c_instances_id_seq", "1c_tasks_id_seq" FROM relay_1c;
-- REVOKE SELECT ("ID", "Title_ORG", "INN_ORG", "KPP_ORG", "1C_ID", base_id, post_mode) ON "My Organizations" FROM relay_1c;
-- REVOKE USAGE ON SCHEMA public FROM relay_1c;
-- DO $$ BEGIN EXECUTE format('REVOKE CONNECT ON DATABASE %I FROM relay_1c', current_database()); END $$;
-- DROP ROLE relay_1c;
