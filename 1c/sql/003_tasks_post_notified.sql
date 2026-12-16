-- Две колонки в "1c_tasks", без которых шлюз не обходится. Выполнять под postgres
-- в базе BUH после 001_tables.sql (можно вместе с 002). Повторный запуск безопасен.
--
-- post         — проводить ли документ. Ставит n8n при постановке задания по
--                "My Organizations".post_mode; модуль получает его полем post.
--                Старый HTTP-сервис II_Purchases флага не знает и проводит сам.
-- notified_at  — когда n8n принял результат задания (вебхук 1c-task-result).
--                Пока NULL, relay повторяет вызов раз в минуту: результат не
--                теряется, если n8n был недоступен.

BEGIN;

ALTER TABLE "1c_tasks" ADD COLUMN IF NOT EXISTS post boolean NOT NULL DEFAULT false;
ALTER TABLE "1c_tasks" ADD COLUMN IF NOT EXISTS notified_at timestamp;

CREATE INDEX IF NOT EXISTS "1c_tasks_unnotified"
  ON "1c_tasks"(id) WHERE status IN ('done', 'failed') AND notified_at IS NULL;

COMMIT;
