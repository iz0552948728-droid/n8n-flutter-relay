-- Интеграция с 1С через очередь: таблицы этапа 1–2.
-- Выполнять под владельцем схемы (postgres): у n8n_app нет CREATE в public
-- и нет прав на ALTER TABLE "My Organizations" / "Results".
-- Скрипт идемпотентный: повторный запуск ничего не ломает.
-- Имена с префиксом 1c_ всегда в двойных кавычках.

BEGIN;

-- Базы 1С -----------------------------------------------------------------
CREATE TABLE IF NOT EXISTS "1c_bases" (
  id            serial PRIMARY KEY,
  title         text NOT NULL,
  hosting       text NOT NULL CHECK (hosting IN ('ours', 'client')),
  transport     text NOT NULL CHECK (transport IN ('module', 'http')),
  publication   text,          -- бывший "Contractors_Link", нужен только для http
  state         text NOT NULL DEFAULT 'active'
                CHECK (state IN ('active', 'paused', 'migrating', 'blocked')),
  key_hash      text,          -- sha256 ключа модуля (hex), сам ключ не храним
  module_build  text,          -- из /1c/hello
  platform      text,
  file_mode     boolean,
  last_seen     timestamp,
  active_until  timestamp,     -- база открыта у пользователя в приложении: модуль опрашивает шлюз без пауз
  created_at    timestamp NOT NULL DEFAULT now()
);
-- шлюз ищет базу по ключу в каждом запросе
CREATE UNIQUE INDEX IF NOT EXISTS "1c_bases_key_hash"
  ON "1c_bases"(key_hash) WHERE key_hash IS NOT NULL;

-- Установки модуля ---------------------------------------------------------
CREATE TABLE IF NOT EXISTS "1c_instances" (
  id             serial PRIMARY KEY,
  base_id        int NOT NULL REFERENCES "1c_bases"(id),
  instance_guid  uuid NOT NULL,   -- создаёт модуль при первом запуске
  fingerprint    text NOT NULL,   -- sha256 места установки (hex, нижний регистр)
  details        jsonb,           -- компьютер, путь или сервер, платформа: для человека
  status         text NOT NULL
                 CHECK (status IN ('active', 'pending', 'rejected', 'retired')),
  seq            bigint NOT NULL DEFAULT 0,
  first_seen     timestamp NOT NULL DEFAULT now(),
  last_seen      timestamp,
  decided_by     int REFERENCES "Users"(id),
  decided_at     timestamp
);
CREATE UNIQUE INDEX IF NOT EXISTS "1c_instances_one_active"
  ON "1c_instances"(base_id) WHERE status = 'active';
-- одна запись на установку в одном месте: повторные hello обновляют её (ON CONFLICT),
-- а не плодят pending
CREATE UNIQUE INDEX IF NOT EXISTS "1c_instances_place"
  ON "1c_instances"(base_id, instance_guid, fingerprint);

-- Коды подключения -----------------------------------------------------------
CREATE TABLE IF NOT EXISTS "1c_pair_codes" (
  code_hash   text PRIMARY KEY,
  base_id     int NOT NULL REFERENCES "1c_bases"(id),
  created_by  int NOT NULL REFERENCES "Users"(id),
  expires_at  timestamp NOT NULL,   -- 10 минут
  used_at     timestamp
);

-- Очередь заданий -------------------------------------------------------------
CREATE TABLE IF NOT EXISTS "1c_tasks" (
  id            bigserial PRIMARY KEY,
  base_id       int NOT NULL REFERENCES "1c_bases"(id),
  org_id        int NOT NULL REFERENCES "My Organizations"("ID"),
  kind          text NOT NULL,       -- post_document, create_contractor, advance_settle, action, payroll, read, close_month, reconcile, snapshot, refresh
  payload       jsonb NOT NULL,      -- для документа: то же, что сейчас уходит в Post to 1C
  result_id     int,                 -- "Results"."Result_ID", если задание про документ (без FK: Results чистятся)
  min_build     text,                -- минимальная сборка модуля
  status        text NOT NULL DEFAULT 'new'
                CHECK (status IN ('new', 'taken', 'done', 'failed', 'cancelled')),
  attempts      int NOT NULL DEFAULT 0,
  available_at  timestamp NOT NULL DEFAULT now(),  -- не выдавать раньше: пауза после 5xx у диспетчера
  taken_by      int REFERENCES "1c_instances"(id), -- NULL, если взял диспетчер http
  lease_until   timestamp,
  result        jsonb,
  created_by    int REFERENCES "Users"(id),        -- NULL для автоматики
  created_at    timestamp NOT NULL DEFAULT now(),
  done_at       timestamp
);
CREATE INDEX IF NOT EXISTS "1c_tasks_queue" ON "1c_tasks"(base_id, status, id);
CREATE INDEX IF NOT EXISTS "1c_tasks_lease"
  ON "1c_tasks"(lease_until) WHERE status = 'taken';
CREATE INDEX IF NOT EXISTS "1c_tasks_result" ON "1c_tasks"(result_id) WHERE result_id IS NOT NULL;

-- Шлюз ждёт задания через LISTEN "1c_tasks"; payload уведомления — base_id.
-- Срабатывает на новое задание и на возврат задания в очередь.
CREATE OR REPLACE FUNCTION "1c_tasks_notify"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify('1c_tasks', NEW.base_id::text);
  RETURN NULL;
END $$;

DROP TRIGGER IF EXISTS "1c_tasks_notify" ON "1c_tasks";
CREATE TRIGGER "1c_tasks_notify"
  AFTER INSERT OR UPDATE OF status ON "1c_tasks"
  FOR EACH ROW WHEN (NEW.status = 'new')
  EXECUTE FUNCTION "1c_tasks_notify"();

-- Состояние выгрузки справочников -----------------------------------------------
CREATE TABLE IF NOT EXISTS "1c_sync_state" (
  base_id      int NOT NULL REFERENCES "1c_bases"(id),
  org_id       int NOT NULL DEFAULT 0,  -- 0: объект всей базы (chart, orgs)
  object       text NOT NULL,           -- counterparties, contracts, chart, ...
  last_full    timestamp,
  last_change  timestamp,
  rows_count   int,
  checksum     text,
  PRIMARY KEY (base_id, org_id, object)
);

-- Договоры контрагентов из 1С ---------------------------------------------------
CREATE TABLE IF NOT EXISTS "1c_contracts" (
  org_id      int NOT NULL REFERENCES "My Organizations"("ID"),
  id_1c       uuid NOT NULL,
  cp_id       uuid NOT NULL,        -- контрагент в 1С
  number      text,
  date        date,
  name        text,
  kind        text,                 -- вид договора в 1С
  deleted     boolean NOT NULL DEFAULT false,
  updated_at  timestamp NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, id_1c)
);
-- окно разнесения ищет договоры контрагента
CREATE INDEX IF NOT EXISTS "1c_contracts_cp" ON "1c_contracts"(org_id, cp_id);

-- Новые колонки в существующих таблицах --------------------------------------------
-- (на случай, если "1c_bases" уже создана прошлой версией скрипта)
ALTER TABLE "1c_bases" ADD COLUMN IF NOT EXISTS active_until timestamp;
ALTER TABLE "My Organizations"
  ADD COLUMN IF NOT EXISTS base_id int REFERENCES "1c_bases"(id);
ALTER TABLE "My Organizations"
  ADD COLUMN IF NOT EXISTS post_mode text NOT NULL DEFAULT 'always'
  CHECK (post_mode IN ('always', 'clean_only', 'never'));
ALTER TABLE "Results"
  ADD COLUMN IF NOT EXISTS task_id bigint REFERENCES "1c_tasks"(id);
CREATE INDEX IF NOT EXISTS "Results_task_id" ON "Results"(task_id) WHERE task_id IS NOT NULL;

-- Права для n8n (и пока для шлюза, если он ходит той же учёткой) -------------------
GRANT SELECT, INSERT, UPDATE, DELETE ON
  "1c_bases", "1c_instances", "1c_pair_codes", "1c_tasks", "1c_sync_state", "1c_contracts"
  TO n8n_app;
GRANT USAGE, SELECT ON SEQUENCE
  "1c_bases_id_seq", "1c_instances_id_seq", "1c_tasks_id_seq"
  TO n8n_app;

COMMIT;

-- Откат (только пока в таблицах нет нужных данных):
-- BEGIN;
-- ALTER TABLE "Results" DROP COLUMN IF EXISTS task_id;
-- ALTER TABLE "My Organizations" DROP COLUMN IF EXISTS post_mode, DROP COLUMN IF EXISTS base_id;
-- DROP TABLE IF EXISTS "1c_contracts", "1c_sync_state", "1c_tasks", "1c_pair_codes", "1c_instances", "1c_bases";
-- DROP FUNCTION IF EXISTS "1c_tasks_notify"();
-- COMMIT;
