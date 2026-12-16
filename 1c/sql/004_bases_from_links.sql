-- Базы 1С на нашем сервере для первого этапа: по одной строке "1c_bases" на каждую
-- публикацию из "My Organizations"."Contractors_Link", связь http (диспетчер на relay).
-- Организациям проставляется base_id. Выполнять под postgres в базе BUH после 001–003.
-- Повторный запуск безопасен: существующие базы и проставленные base_id не трогает.
--
-- Без этой миграции задание поставить некуда: постановка в n8n ищет базу организации
-- по "My Organizations".base_id.

BEGIN;

INSERT INTO "1c_bases" (title, hosting, transport, publication)
SELECT string_agg(DISTINCT o."Title_ORG", ', ' ORDER BY o."Title_ORG"),
       'ours', 'http', trim(o."Contractors_Link")
  FROM "My Organizations" o
 WHERE COALESCE(trim(o."Contractors_Link"), '') <> ''
   AND NOT EXISTS (SELECT 1 FROM "1c_bases" b WHERE b.publication = trim(o."Contractors_Link"))
 GROUP BY trim(o."Contractors_Link");

UPDATE "My Organizations" o
   SET base_id = b.id
  FROM "1c_bases" b
 WHERE b.publication = trim(o."Contractors_Link")
   AND o.base_id IS NULL;

COMMIT;

-- Что получилось: у каждой организации с публикацией должна быть база.
SELECT o."ID", o."Title_ORG", o."Contractors_Link", o.base_id, b.transport, b.state
  FROM "My Organizations" o
  LEFT JOIN "1c_bases" b ON b.id = o.base_id
 ORDER BY o."ID";

-- Откат (только пока заданий нет):
-- UPDATE "My Organizations" SET base_id = NULL
--  WHERE base_id IN (SELECT id FROM "1c_bases" WHERE transport = 'http' AND key_hash IS NULL);
-- DELETE FROM "1c_bases" WHERE transport = 'http' AND key_hash IS NULL
--    AND NOT EXISTS (SELECT 1 FROM "1c_tasks" t WHERE t.base_id = "1c_bases".id);
