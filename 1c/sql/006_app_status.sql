-- Статус 1С для приложения (17.12.2026).
-- Выполнять под postgres в базе BUH после 001–005. Повторный запуск безопасен.
--
-- Приложение зовёт relay: POST /1c/app/status {jwt}. Relay вызывает onec_app_status под ролью
-- relay_1c; функция работает с правами владельца (SECURITY DEFINER), поэтому relay_1c не нужны
-- права на "Users", "User_orgs", "Results" и проверку токена.
--
-- Что видит пользователь: организации, где он состоит (User_orgs, is_approved); суперадмин —
-- все организации с базой 1С. Блок bases (подробности подключения) — только суперадмину.
--
-- Ответ:
-- {status: 'ok',
--  orgs:    [{org_id, base_id, transport, state, online, last_seen, waiting}],
--  waiting: [{task_id, org_id, result_id, raw_id, since}],   -- документы «Ждёт 1С», до 300
--  bases:   [{base_id, title, hosting, transport, state, module_build, platform, file_mode,
--             last_seen, online, queued, taken, failed_day, instance, pending}]}   -- суперадмин
-- status unauthorized — неверный токен.
--
-- online: модуль спрашивал шлюз последние 3 минуты (длинный опрос 25 с и пауза до минуты между
-- циклами). У баз со связью http модуля нет — online null. Время — как в базе, по Москве
-- без пояса: '2026-12-17T18:40:00'.

BEGIN;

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
   WHERE o.base_id IS NOT NULL
     AND (v_super OR EXISTS (SELECT 1 FROM "User_orgs" uo
                              WHERE uo.user_id = v_user AND uo.org_id = o."ID" AND uo.is_approved));

  WITH b AS (
    SELECT b.*,
           CASE WHEN b.transport = 'module'
                THEN COALESCE(b.last_seen > localtimestamp - interval '3 minutes', false) END AS online
      FROM "1c_bases" b
     WHERE b.id IN (SELECT base_id FROM "My Organizations" WHERE "ID" = ANY (v_orgs))
  ),
  w AS (
    SELECT t.id, t.org_id, t.base_id, t.result_id, t.created_at
      FROM "1c_tasks" t
     WHERE t.status IN ('new', 'taken') AND t.org_id = ANY (v_orgs)
  )
  SELECT jsonb_build_object(
    'status', 'ok',
    'orgs', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
               'org_id', o."ID", 'base_id', b.id, 'transport', b.transport, 'state', b.state,
               'online', b.online,
               'last_seen', to_char(b.last_seen, 'YYYY-MM-DD"T"HH24:MI:SS'),
               'waiting', (SELECT count(*) FROM w WHERE w.org_id = o."ID"))
             ORDER BY o."ID")
        FROM "My Organizations" o JOIN b ON b.id = o.base_id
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
               'file_mode', b.file_mode, 'online', b.online,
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

REVOKE ALL ON FUNCTION onec_app_status(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION onec_app_status(text) TO relay_1c;

COMMIT;

-- Откат:
-- DROP FUNCTION IF EXISTS onec_app_status(text);
