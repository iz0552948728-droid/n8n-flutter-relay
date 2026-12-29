#!/usr/bin/env bash
# Локальные тесты шлюза 1С. Нужен PostgreSQL, где можно выполнять psql от postgres.
# Создаёт заново базу BUH_1c_test, заглушки таблиц BUH и все миграции 1c/sql/*.sql.
#   1c/test/run.sh
# Переменные: ADMIN_PSQL (по умолчанию: sudo -u postgres psql), PGHOST_TEST (127.0.0.1).
set -euo pipefail
cd "$(dirname "$0")/.."
DB=BUH_1c_test
PASS="local_$(date +%s)"
ADMIN_PSQL=${ADMIN_PSQL:-"sudo -u postgres psql"}
TMP=$(mktemp -d /var/tmp/gw1c.XXXXXX)
trap 'rm -rf "$TMP"' EXIT
cp sql/*.sql test/stub_schema.sql "$TMP"/
chmod 755 "$TMP"; chmod 644 "$TMP"/*

$ADMIN_PSQL -q -d postgres -c "DROP DATABASE IF EXISTS \"$DB\"" -c "CREATE DATABASE \"$DB\"" -c "ALTER DATABASE \"$DB\" SET timezone = 'Europe/Moscow'" </dev/null
$ADMIN_PSQL -q -v ON_ERROR_STOP=1 -d "$DB" \
  -f "$TMP/stub_schema.sql" -f "$TMP/001_tables.sql" -f "$TMP/002_relay_role.sql" \
  -f "$TMP/003_tasks_post_notified.sql" -f "$TMP/005_decisions.sql" -f "$TMP/006_app_status.sql" -f "$TMP/007_build_parts.sql" -f "$TMP/008_sync.sql" -f "$TMP/009_hybrid.sql" -f "$TMP/010_cp_apply.sql" \
  -c "ALTER ROLE relay_1c PASSWORD '$PASS'" </dev/null 2>&1 | grep -v NOTICE || true

export PG_1C_URL="postgres://relay_1c:$PASS@${PGHOST_TEST:-127.0.0.1}:5432/$DB?sslmode=disable"
export ADMIN_PSQL="$ADMIN_PSQL -d $DB"
node --test --test-concurrency=1 test/*.test.js
