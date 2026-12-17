-- Раздел «1С» в приложении (17.12.2026): статус и управление.
-- Выполнять под postgres в базе BUH после 001–005. Повторный запуск безопасен.
--
-- 1. onec_app_status(jwt) — статус для приложения (ниже).
-- 2. onec_manage(jwt, org, action, opts) — кнопки раздела «1С»: код подключения, пауза, переезд,
--    снять паузу / отменить переезд. Может суперадмин, админ или старший пользователь организации.
-- 3. Новые базы — со связью module: "1c_bases".transport по умолчанию 'module'.
--
-- Приложение зовёт relay: POST /1c/app/status {jwt}. Relay вызывает onec_app_status под ролью
-- relay_1c; функция работает с правами владельца (SECURITY DEFINER), поэтому relay_1c не нужны
-- права на "Users", "User_orgs", "Results" и проверку токена.
--
-- Что видит пользователь: организации, где он состоит (User_orgs, is_approved), в том числе без
-- базы 1С (base_id null: можно выдать код подключения); суперадмин — все организации с базой 1С.
-- can_manage — доступны кнопки раздела «1С». Блок bases (подробности подключения) — только
-- суперадмину.
--
-- Ответ:
-- {status: 'ok',
--  superadmin: bool,
--  orgs:    [{org_id, base_id, transport, state, online, last_seen, waiting, can_manage, post_mode,
--             module_build, needs_build, build_waiting}],
--  waiting: [{task_id, org_id, result_id, raw_id, since}],   -- документы «Ждёт 1С», до 300
--  bases:   [{base_id, title, hosting, transport, state, module_build, platform, file_mode,
--             last_seen, online, queued, taken, failed_day, instance, pending,
--             needs_build, build_waiting}]}   -- суперадмин
-- needs_build — самая новая сборка, которой ждут задания базы (модулю они не выдаются),
-- build_waiting — сколько таких заданий. Общий порог MIN_BUILD_1C добавляет relay.
-- status unauthorized — неверный токен.
--
-- online: модуль спрашивал шлюз последние 3 минуты (длинный опрос 25 с и пауза до минуты между
-- циклами). У баз со связью http модуля нет — online null. Время — как в базе, по Москве
-- без пояса: '2026-12-17T18:40:00'.

BEGIN;

ALTER TABLE "1c_bases" ALTER COLUMN transport SET DEFAULT 'module';

-- Сборка модуля как массив чисел: 1.0.10 новее 1.0.9 — так же сравнивает шлюз (queue.js).
CREATE OR REPLACE FUNCTION onec_build_parts(p text)
RETURNS int[]
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT COALESCE(array_agg(CASE WHEN x ~ '^\d{1,9}$' THEN x::int ELSE 0 END ORDER BY o), '{}')
    FROM unnest(string_to_array(p, '.')) WITH ORDINALITY AS u(x, o)
$$;

-- Может ли пользователь управлять 1С организации: суперадмин, админ или старший пользователь.
CREATE OR REPLACE FUNCTION onec_can_manage(p_user int, p_org int)
RETURNS boolean
LANGUAGE sql
STABLE
AS $$
  SELECT EXISTS (SELECT 1 FROM "Users" u
                  WHERE u.id = p_user AND u.is_admin = 2 AND COALESCE(u.is_active, false))
      OR EXISTS (SELECT 1 FROM app_org_admins(p_org) a WHERE a.id = p_user)
      OR EXISTS (SELECT 1 FROM app_org_seniors(p_org) s WHERE s.id = p_user)
$$;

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
           CASE WHEN b.transport = 'module'
                THEN COALESCE(b.last_seen > localtimestamp - interval '3 minutes', false) END AS online,
           nb.needs_build, COALESCE(nb.build_waiting, 0) AS build_waiting
      FROM "1c_bases" b
      -- Задания, которым нужна сборка новее установленной: модулю они не выдаются
      -- («Обновите модуль 1С»). Модуль ещё не представлялся — сборки не знаем, молчим.
      LEFT JOIN LATERAL (
        SELECT (array_agg(t.min_build ORDER BY onec_build_parts(t.min_build) DESC))[1] AS needs_build,
               count(*) AS build_waiting
          FROM "1c_tasks" t
         WHERE b.transport = 'module' AND b.module_build IS NOT NULL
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

-- Сообщить о действии остальным, кто может решать по базе (суперадмины, админы и старшие
-- пользователи её организаций), кроме самого действовавшего. Возвращает получателей.
CREATE OR REPLACE FUNCTION onec_tell_deciders(p_base int, p_actor int, p_text text)
RETURNS int[]
LANGUAGE sql
AS $$
  WITH r AS (
    SELECT u.id AS user_id, NULL::int AS org_id FROM "Users" u
     WHERE u.is_admin = 2 AND COALESCE(u.is_active, false)
    UNION
    SELECT a.id, o."ID" FROM "My Organizations" o, app_org_admins(o."ID") a WHERE o.base_id = p_base
    UNION
    SELECT s.id, o."ID" FROM "My Organizations" o, app_org_seniors(o."ID") s WHERE o.base_id = p_base
  ),
  one AS (SELECT DISTINCT ON (user_id) user_id, org_id FROM r WHERE user_id <> p_actor
           ORDER BY user_id, org_id NULLS LAST),
  ins AS (
    INSERT INTO "User_notifications" (user_id, admin_message, user_message, kind, org_id)
    SELECT user_id, p_text, p_text, 'info', org_id FROM one
    RETURNING user_id
  )
  SELECT COALESCE(array_agg(DISTINCT user_id), '{}') FROM ins
$$;

-- Кнопки раздела «1С». action:
--   pair_code — код подключения: opts {code_hash, hosting}. Код делает relay и отдаёт пользователю,
--               сюда приходит только sha256 (hex). У организации нет базы — база создаётся
--               (название организации, связь module, размещение hosting: ours | client, по
--               умолчанию client). Код действует 10 минут, один раз.
--   pause     — база active → paused: задания копятся, в 1С не уходят.
--   migrate   — база active или paused → migrating (переезд): то же, а модуль на новом месте
--               подтверждают карточкой «Переезд» / «Копия».
--   resume    — paused или migrating → active (снять паузу / отменить переезд); открытые карточки
--               «база на паузе» закрываются у всех.
--   post_mode — проведение документов организации: opts {post_mode}: always (проводить всегда),
--               clean_only (только без замечаний), never (не проводить). Базы не требует.
-- О паузе, переезде, снятии и коде для уже подключённой базы узнают остальные, кто может решать.
-- Ответ: {status, message, base_id, recipients}; status: done | stale | forbidden | unauthorized |
-- bad_request.
CREATE OR REPLACE FUNCTION onec_manage(p_jwt text, p_org int, p_action text, p_opts jsonb DEFAULT '{}')
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_auth  record;
  v_user  int;
  v_org   record;
  v_base  int;
  v_b     record;
  v_who   text;
  v_when  text := to_char(localtimestamp, 'DD.MM.YYYY HH24:MI');
  v_hash  text := lower(COALESCE(p_opts->>'code_hash', ''));
  v_host  text := COALESCE(NULLIF(p_opts->>'hosting', ''), 'client');
  v_post  text := COALESCE(p_opts->>'post_mode', '');
  v_text  text;
  v_msg   text;
  v_rcpt  int[] := '{}';
  v_more  int[];
BEGIN
  SELECT * INTO v_auth FROM auth_verify(p_jwt);
  IF NOT COALESCE(v_auth.valid, false) OR v_auth.user_id IS NULL THEN
    RETURN jsonb_build_object('status', 'unauthorized', 'message', 'Требуется повторный вход');
  END IF;
  v_user := v_auth.user_id;
  IF p_action NOT IN ('pair_code', 'pause', 'migrate', 'resume', 'post_mode') THEN
    RETURN jsonb_build_object('status', 'bad_request', 'message', 'Неизвестное действие');
  END IF;
  IF p_action = 'pair_code' AND (v_hash !~ '^[0-9a-f]{64}$' OR v_host NOT IN ('ours', 'client')) THEN
    RETURN jsonb_build_object('status', 'bad_request', 'message', 'Неверный запрос кода');
  END IF;
  IF p_action = 'post_mode' AND v_post NOT IN ('always', 'clean_only', 'never') THEN
    RETURN jsonb_build_object('status', 'bad_request', 'message', 'Неизвестный режим проведения');
  END IF;

  SELECT "ID" AS id, "Title_ORG" AS title, base_id, post_mode INTO v_org
    FROM "My Organizations" WHERE "ID" = p_org FOR UPDATE;
  IF NOT FOUND OR NOT onec_can_manage(v_user, p_org) THEN
    RETURN jsonb_build_object('status', 'forbidden', 'message', 'Управлять 1С этой организации вы не можете');
  END IF;
  v_who := COALESCE(NULLIF(app_user_display(v_user), ''), 'пользователь ' || v_user);
  v_base := v_org.base_id;

  IF p_action = 'post_mode' THEN
    IF v_org.post_mode = v_post THEN
      RETURN jsonb_build_object('status', 'stale', 'base_id', v_base, 'message', 'Этот режим уже выбран');
    END IF;
    UPDATE "My Organizations" SET post_mode = v_post WHERE "ID" = p_org;
    v_msg := CASE v_post WHEN 'always' THEN 'проводить всегда'
                         WHEN 'clean_only' THEN 'проводить только документы без замечаний'
                         ELSE 'не проводить, оставлять бухгалтеру' END;
    IF v_base IS NOT NULL THEN
      v_rcpt := onec_tell_deciders(v_base, v_user,
        'Проведение в 1С «' || COALESCE(NULLIF(v_org.title, ''), 'организация ' || p_org) || '»: '
        || v_msg || '. Изменил ' || v_who || ', ' || v_when || '.');
    END IF;
    RETURN jsonb_build_object('status', 'done', 'base_id', v_base,
      'message', 'Проведение: ' || v_msg, 'recipients', to_jsonb(v_rcpt));
  END IF;

  IF v_base IS NULL THEN
    IF p_action <> 'pair_code' THEN
      RETURN jsonb_build_object('status', 'stale', 'message', 'У организации ещё нет базы 1С');
    END IF;
    INSERT INTO "1c_bases" (title, hosting, transport)
    VALUES (COALESCE(NULLIF(v_org.title, ''), 'Организация ' || p_org), v_host, 'module')
    RETURNING id INTO v_base;
    UPDATE "My Organizations" SET base_id = v_base WHERE "ID" = p_org;
  END IF;

  SELECT id, title, state INTO v_b FROM "1c_bases" WHERE id = v_base FOR UPDATE;

  IF p_action = 'pair_code' THEN
    INSERT INTO "1c_pair_codes" (code_hash, base_id, created_by, expires_at)
    VALUES (v_hash, v_base, v_user, now() + interval '10 minutes');
    IF EXISTS (SELECT 1 FROM "1c_instances" WHERE base_id = v_base AND status = 'active') THEN
      v_rcpt := onec_tell_deciders(v_base, v_user,
        'Код подключения 1С «' || v_b.title || '» выдал ' || v_who || ', ' || v_when
        || '. Когда модуль подключится по нему, прежняя установка отключится.');
    END IF;
    RETURN jsonb_build_object('status', 'done', 'base_id', v_base, 'expires_in', 600,
      'message', 'Код действует 10 минут', 'recipients', to_jsonb(v_rcpt));
  END IF;

  IF p_action = 'pause' THEN
    IF v_b.state <> 'active' THEN
      RETURN jsonb_build_object('status', 'stale', 'base_id', v_base, 'message', 'База уже не работает в обычном режиме');
    END IF;
    UPDATE "1c_bases" SET state = 'paused' WHERE id = v_base;
    v_text := 'Пауза 1С «' || v_b.title || '»: поставил ' || v_who || ', ' || v_when
      || '. Документы ждут в очереди, пока паузу не снимут в разделе «1С».';
    v_msg := 'Пауза: документы в 1С не уходят, пока её не снимут';
  ELSIF p_action = 'migrate' THEN
    IF v_b.state NOT IN ('active', 'paused') THEN
      RETURN jsonb_build_object('status', 'stale', 'base_id', v_base, 'message', 'База уже переезжает');
    END IF;
    UPDATE "1c_bases" SET state = 'migrating' WHERE id = v_base;
    v_text := 'Переезд 1С «' || v_b.title || '»: начал ' || v_who || ', ' || v_when
      || '. Документы ждут в очереди. Когда модуль выйдет на связь с нового места, придёт карточка «Переезд или копия».';
    v_msg := 'Переезд начат: когда модуль выйдет на связь с нового места, подтвердите переезд в карточке';
  ELSE
    IF v_b.state NOT IN ('paused', 'migrating') THEN
      RETURN jsonb_build_object('status', 'stale', 'base_id', v_base, 'message', 'База и так работает');
    END IF;
    UPDATE "1c_bases" SET state = 'active' WHERE id = v_base;
    -- Как при снятии паузы из карточки: установка один раз принимает любой seq модуля.
    UPDATE "1c_instances" SET seq_resync = true WHERE base_id = v_base AND status = 'active';
    v_text := CASE WHEN v_b.state = 'migrating' THEN 'Переезд 1С «' || v_b.title || '» отменил '
                   ELSE 'Паузу 1С «' || v_b.title || '» снял ' END
      || v_who || ', ' || v_when || '. Документы снова уходят в 1С.';
    v_msg := CASE WHEN v_b.state = 'migrating' THEN 'Переезд отменён: документы снова уходят в 1С'
                  ELSE 'Пауза снята: документы снова уходят в 1С' END;
    v_more := onec_close_cards('1c_pause', v_base, NULL, v_user,
      'Решено: паузу снял ' || v_who || ', ' || v_when || '.');
  END IF;

  v_rcpt := onec_tell_deciders(v_base, v_user, v_text);
  IF v_more IS NOT NULL THEN
    v_rcpt := ARRAY(SELECT DISTINCT unnest(v_rcpt || v_more));
  END IF;
  RETURN jsonb_build_object('status', 'done', 'base_id', v_base, 'message', v_msg,
    'recipients', to_jsonb(v_rcpt));
END $$;

REVOKE ALL ON FUNCTION onec_app_status(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION onec_manage(text, int, text, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION onec_tell_deciders(int, int, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION onec_app_status(text) TO relay_1c;
GRANT EXECUTE ON FUNCTION onec_manage(text, int, text, jsonb) TO relay_1c;

COMMIT;

-- Откат:
-- DROP FUNCTION IF EXISTS onec_manage(text, int, text, jsonb);
-- DROP FUNCTION IF EXISTS onec_tell_deciders(int, int, text);
-- DROP FUNCTION IF EXISTS onec_app_status(text);
-- DROP FUNCTION IF EXISTS onec_can_manage(int, int);
-- DROP FUNCTION IF EXISTS onec_build_parts(text);
-- ALTER TABLE "1c_bases" ALTER COLUMN transport DROP DEFAULT;
