-- Решение по тревоге 1С из приложения (17.12.2026).
-- Выполнять под postgres в базе BUH после 001–004. Повторный запуск безопасен.
--
-- Тревоги «модуль на новом месте» (pending) и «база на паузе» (seq_mismatch) приходят карточками
-- в "User_notifications": kind 1c_move и 1c_pause, question = {instance_id, base_id},
-- question_state = 'open'. Решить может суперадмин, админ или старший пользователь организации,
-- привязанной к базе ("My Organizations".base_id). Отвечает первый: карточки этой тревоги
-- у всех закрываются, в текст дописывается, кто и что решил.
--
-- Приложение зовёт relay: POST /1c/app/decide {jwt, notification_id, action}. Relay вызывает
-- onec_decide под ролью relay_1c; функция работает с правами владельца (SECURITY DEFINER), поэтому
-- relay_1c не нужны права на "Users", "User_notifications" и проверку токена.
--
-- action: move — переезд (новая установка действует, прежняя списана); copy — копия (новая
-- установка отклонена, работает прежняя); resume — снять паузу.
-- Ответ: {status, message, recipients}. status: done | already | stale | forbidden | unauthorized |
-- bad_request. recipients — у кого закрылись карточки (relay обновляет им список).

BEGIN;

-- После решения модуль может прийти со своим счётчиком, которого шлюз не ждёт (база переехала
-- вместе со своим seq, восстановленная копия отстала). Один раз принимаем любой seq.
ALTER TABLE "1c_instances" ADD COLUMN IF NOT EXISTS seq_resync boolean NOT NULL DEFAULT false;

-- Может ли пользователь решать по базе.
CREATE OR REPLACE FUNCTION onec_can_decide(p_user int, p_base int)
RETURNS boolean
LANGUAGE sql
STABLE
AS $$
  SELECT EXISTS (SELECT 1 FROM "Users" u
                  WHERE u.id = p_user AND u.is_admin = 2 AND COALESCE(u.is_active, false))
      OR EXISTS (SELECT 1 FROM "My Organizations" o
                  WHERE o.base_id = p_base
                    AND (EXISTS (SELECT 1 FROM app_org_admins(o."ID") a WHERE a.id = p_user)
                         OR EXISTS (SELECT 1 FROM app_org_seniors(o."ID") s WHERE s.id = p_user)))
$$;

-- Закрыть карточки тревоги у всех: kind, база и (для переезда) установка. Возвращает получателей.
CREATE OR REPLACE FUNCTION onec_close_cards(p_kind text, p_base int, p_instance int, p_user int, p_note text)
RETURNS int[]
LANGUAGE sql
AS $$
  WITH c AS (
    UPDATE "User_notifications" n
       SET question_state = 'stale', answered_by = p_user, answered_at = localtimestamp, is_read = true,
           admin_message = COALESCE(n.admin_message, '') || E'\n\n' || p_note,
           user_message = COALESCE(n.user_message, '') || E'\n\n' || p_note
     WHERE n.kind = p_kind AND n.question_state = 'open'
       AND n.question->>'base_id' = p_base::text
       AND (p_kind <> '1c_move' OR n.question->>'instance_id' = p_instance::text)
    RETURNING n.user_id
  )
  SELECT COALESCE(array_agg(DISTINCT user_id), '{}') FROM c
$$;

CREATE OR REPLACE FUNCTION onec_decide(p_jwt text, p_notification int, p_action text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_auth  record;
  v_user  int;
  v_n     "User_notifications"%ROWTYPE;
  v_base  int;
  v_inst  int;
  v_b     record;
  v_i     record;
  v_who   text;
  v_when  text := to_char(localtimestamp, 'DD.MM.YYYY HH24:MI');
  v_note  text;
  v_msg   text;
  v_rcpt  int[];
BEGIN
  SELECT * INTO v_auth FROM auth_verify(p_jwt);
  IF NOT COALESCE(v_auth.valid, false) OR v_auth.user_id IS NULL THEN
    RETURN jsonb_build_object('status', 'unauthorized', 'message', 'Требуется повторный вход');
  END IF;
  v_user := v_auth.user_id;

  SELECT * INTO v_n FROM "User_notifications"
   WHERE id = p_notification AND user_id = v_user AND kind IN ('1c_move', '1c_pause');
  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'forbidden', 'message', 'Это не ваше уведомление');
  END IF;
  v_base := NULLIF(v_n.question->>'base_id', '')::int;
  v_inst := NULLIF(v_n.question->>'instance_id', '')::int;
  IF v_base IS NULL OR (v_n.kind = '1c_move' AND v_inst IS NULL) THEN
    RETURN jsonb_build_object('status', 'bad_request', 'message', 'В уведомлении нет базы');
  END IF;
  IF NOT ((v_n.kind = '1c_move' AND p_action IN ('move', 'copy'))
          OR (v_n.kind = '1c_pause' AND p_action = 'resume')) THEN
    RETURN jsonb_build_object('status', 'bad_request', 'message', 'Неизвестное действие');
  END IF;
  -- Право проверяем сейчас, а не при рассылке: роль могли снять.
  IF NOT onec_can_decide(v_user, v_base) THEN
    RETURN jsonb_build_object('status', 'forbidden', 'message', 'Решать по этой базе 1С вы не можете');
  END IF;

  -- База под замок: два одновременных ответа не пройдут оба.
  SELECT id, title, state INTO v_b FROM "1c_bases" WHERE id = v_base FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'stale', 'message', 'Базы больше нет');
  END IF;

  -- Уже ответил другой: карточка закрыта, в её тексте — кто и что решил.
  SELECT * INTO v_n FROM "User_notifications" WHERE id = p_notification;
  IF v_n.question_state IS DISTINCT FROM 'open' THEN
    RETURN jsonb_build_object('status', 'already',
      'answered_name', app_user_display(v_n.answered_by),
      'message', 'Уже решил ' || COALESCE(app_user_display(v_n.answered_by), 'другой пользователь'));
  END IF;

  v_who := COALESCE(app_user_display(v_user), 'пользователь № ' || v_user);

  IF v_n.kind = '1c_move' THEN
    SELECT id, status INTO v_i FROM "1c_instances" WHERE id = v_inst AND base_id = v_base FOR UPDATE;
    IF NOT FOUND OR v_i.status <> 'pending' THEN
      v_rcpt := onec_close_cards(v_n.kind, v_base, v_inst, v_user,
                  'Больше не актуально: установку уже подтвердили или отклонили (' || v_when || ').');
      RETURN jsonb_build_object('status', 'stale', 'recipients', to_jsonb(v_rcpt),
        'message', 'Решение уже не нужно: установку уже подтвердили или отклонили');
    END IF;
    IF p_action = 'move' THEN
      UPDATE "1c_instances" SET status = 'retired', decided_by = v_user, decided_at = localtimestamp
       WHERE base_id = v_base AND status = 'active';
      UPDATE "1c_instances"
         SET status = 'active', seq_resync = true, decided_by = v_user, decided_at = localtimestamp
       WHERE id = v_inst;
      -- Пауза из-за двух установок или плановый переезд закончились: работает новая.
      UPDATE "1c_bases" SET state = 'active' WHERE id = v_base AND state IN ('paused', 'migrating');
      v_note := 'Решено: переезд подтвердил ' || v_who || ', ' || v_when || '.';
      v_msg := 'Переезд подтверждён: 1С «' || v_b.title || '» работает с нового места';
    ELSE
      UPDATE "1c_instances" SET status = 'rejected', decided_by = v_user, decided_at = localtimestamp
       WHERE id = v_inst;
      v_note := 'Решено: это копия, ' || v_who || ', ' || v_when || '. Новая установка отклонена.';
      v_msg := 'Копия отклонена: 1С «' || v_b.title || '» работает с прежнего места';
    END IF;
  ELSE
    IF v_b.state <> 'paused' THEN
      v_rcpt := onec_close_cards(v_n.kind, v_base, NULL, v_user,
                  'Больше не актуально: база уже не на паузе (' || v_when || ').');
      RETURN jsonb_build_object('status', 'stale', 'recipients', to_jsonb(v_rcpt),
        'message', 'Решение уже не нужно: база не на паузе');
    END IF;
    UPDATE "1c_bases" SET state = 'active' WHERE id = v_base;
    UPDATE "1c_instances" SET seq_resync = true, decided_by = v_user, decided_at = localtimestamp
     WHERE base_id = v_base AND status = 'active';
    v_note := 'Решено: паузу снял ' || v_who || ', ' || v_when || '.';
    v_msg := 'Пауза снята: 1С «' || v_b.title || '» снова получает документы';
  END IF;

  v_rcpt := onec_close_cards(v_n.kind, v_base, v_inst, v_user, v_note);
  RETURN jsonb_build_object('status', 'done', 'message', v_msg, 'recipients', to_jsonb(v_rcpt));
END $$;

REVOKE ALL ON FUNCTION onec_decide(text, int, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION onec_close_cards(text, int, int, int, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION onec_decide(text, int, text) TO relay_1c;

COMMIT;

-- Откат:
-- DROP FUNCTION IF EXISTS onec_decide(text, int, text);
-- DROP FUNCTION IF EXISTS onec_close_cards(text, int, int, int, text);
-- DROP FUNCTION IF EXISTS onec_can_decide(int, int);
-- ALTER TABLE "1c_instances" DROP COLUMN IF EXISTS seq_resync;
