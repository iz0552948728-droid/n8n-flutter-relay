-- Заглушки существующих таблиц базы BUH для локальных тестов шлюза.
-- Колонки — как в рабочей базе на 15.12.2026 (только нужные шлюзу).
DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'n8n_app') THEN CREATE ROLE n8n_app LOGIN; END IF; END $$;
CREATE TABLE "Users" (
  id serial PRIMARY KEY,
  email varchar NOT NULL,
  password_hash text NOT NULL DEFAULT ''
);
CREATE TABLE "My Organizations" (
  "ID" serial PRIMARY KEY,
  "1C_ID" uuid,
  "Created_at" timestamp,
  "Updated_at" timestamp,
  "Title_ORG" text,
  "INN_ORG" text,
  "KPP_ORG" text,
  "OGRN_ORG" text,
  "Contractors_Link" text,
  "1C_single_user" boolean NOT NULL DEFAULT false
);
-- 23.12.2026: контрагенты (008_sync.sql пишет копию из 1С сюда, как «GetCounterParties Worker»).
CREATE TABLE "CounterParties" (
  "ID" uuid PRIMARY KEY,
  "Created_at" timestamp,
  "Updated_at" timestamp,
  "Title_CP" text[],
  "INN_CP" text,
  "KPP_CP" text,
  "ORG_ID" text[]
);
CREATE TABLE "Results" (
  "Result_ID" serial PRIMARY KEY,
  status smallint DEFAULT 1,
  "ORG_ID" integer,
  "RAW_ID" integer,
  error_text text,
  "CP_ID" uuid
);
-- 29.12.2026: счета контрагентов (010_cp_apply.sql переносит их на настоящий id).
CREATE TABLE "CounterParty_accounts" (
  "ID" serial PRIMARY KEY,
  "ORG_ID" int NOT NULL,
  "CP_ID" uuid NOT NULL,
  "BankAccount" text NOT NULL,
  "BIC" text NOT NULL,
  source text,
  last_seen_at timestamp,
  UNIQUE ("ORG_ID", "CP_ID", "BankAccount", "BIC")
);

-- 17.12.2026: решение по тревоге (005_decisions.sql) — роли, уведомления, проверка токена.
ALTER TABLE "Users" ADD COLUMN is_admin smallint NOT NULL DEFAULT 0;
ALTER TABLE "Users" ADD COLUMN is_active boolean DEFAULT true;
ALTER TABLE "Users" ADD COLUMN last_name text;
CREATE TABLE "User_orgs" (
  user_id int NOT NULL, org_id int NOT NULL,
  is_approved boolean NOT NULL DEFAULT true, docs_admin boolean NOT NULL DEFAULT false
);
CREATE TABLE "User_notifications" (
  id serial PRIMARY KEY, user_id int, admin_message text, user_message text, kind text,
  org_id int, execution_id text, is_read boolean DEFAULT false, created_at timestamptz DEFAULT now(),
  question jsonb, question_state text, answered_at timestamp, answered_by int
);
-- В рабочей базе — roles_migration.sql и docs_admin.sql (accounting-app); здесь упрощённо.
CREATE FUNCTION app_org_admins(p_org integer)
RETURNS TABLE(id integer, email text, last_name text, first_name text, middle_name text)
LANGUAGE sql STABLE AS $$
  SELECT u.id, u.email::text, u.last_name, NULL::text, NULL::text FROM "Users" u
   WHERE COALESCE(u.is_active, false)
     AND (u.is_admin >= 2 OR (u.is_admin = 1 AND EXISTS (
          SELECT 1 FROM "User_orgs" uo WHERE uo.user_id = u.id AND uo.org_id = p_org AND uo.is_approved)))
$$;
CREATE FUNCTION app_org_seniors(p_org integer)
RETURNS TABLE(id integer) LANGUAGE sql STABLE AS $$
  SELECT uo.user_id FROM "User_orgs" uo JOIN "Users" u ON u.id = uo.user_id
   WHERE uo.org_id = p_org AND uo.is_approved AND uo.docs_admin AND u.is_admin = 0
$$;
CREATE FUNCTION app_user_display(p_user integer) RETURNS text LANGUAGE sql STABLE AS $$
  SELECT COALESCE(u.last_name, u.email) FROM "Users" u WHERE u.id = p_user
$$;
-- Токен в тестах: 'test-<id пользователя>'.
CREATE FUNCTION auth_verify(p_token text, p_allow_service boolean DEFAULT false)
RETURNS TABLE(valid boolean, token_ok boolean, user_id integer, sid uuid, client_id text,
              is_admin smallint, is_active boolean, is_service boolean, payload jsonb, reason text)
LANGUAGE sql STABLE AS $$
  SELECT p_token ~ '^test-\d+$', p_token ~ '^test-\d+$',
         CASE WHEN p_token ~ '^test-\d+$' THEN substr(p_token, 6)::int END,
         NULL::uuid, NULL::text, 0::smallint, true, false, NULL::jsonb, NULL::text
$$;
