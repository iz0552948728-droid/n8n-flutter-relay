-- Заглушки существующих таблиц базы BUH для локальных тестов шлюза.
-- Колонки — как в рабочей базе на 15.12.2026 (только нужные шлюзу).
CREATE ROLE n8n_app LOGIN;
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
CREATE TABLE "Results" (
  "Result_ID" serial PRIMARY KEY,
  status smallint DEFAULT 1,
  "ORG_ID" integer,
  error_text text
);
