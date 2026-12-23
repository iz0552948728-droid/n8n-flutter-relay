-- 007: сборка модуля 1С с датой и буквами (18.12.2026).
-- Модуль Яры называет сборки вида 2026-12-18-b2. Раньше сборка делилась только по точкам,
-- и такая строка давала {0}: модуль считался старее любой сборки из чисел. Теперь
-- разделитель — любые нецифровые знаки: 2026-12-18-b2 → {2026,12,18,2}, 1.0.10 → {1,0,10}.
-- Часть длиннее 9 цифр считается нулём. Так же сравнивает relay (1c/queue.js, buildParts).
-- Выполнить под postgres в базе BUH. Можно запускать повторно.

BEGIN;

CREATE OR REPLACE FUNCTION onec_build_parts(p text)
RETURNS int[]
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT COALESCE(array_agg(CASE WHEN length(x) <= 9 THEN x::int ELSE 0 END ORDER BY o), '{}')
    FROM unnest(regexp_split_to_array(COALESCE(p, ''), '[^0-9]+')) WITH ORDINALITY AS u(x, o)
   WHERE x <> ''
$$;

COMMIT;

-- Проверка: SELECT onec_build_parts('2026-12-18-b2'), onec_build_parts('1.0.10'), onec_build_parts('');
-- → {2026,12,18,2} | {1,0,10} | {}
-- Откат: прежнее определение — в 006_app_status.sql (string_to_array(p, '.')).
