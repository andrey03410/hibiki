# План

Автономный режим (см. [brief.md](brief.md#режим)). Каждая задача — тест с наблюдаемым
красным результатом, затем код. Пути — от `apps/server/src/`.

## 1. Схема

- Миграция: `Job.batchId String?` с индексом `(ownerId, batchId)`; таблица
  `AgentCallDay {ownerId, day, tool, calls, errors, totalMs, maxMs, items}`, ключ
  `(ownerId, day, tool)`.
- Готово: `npm run db:migrate` локально, Prisma Client сгенерирован.

## 2. Пакетные сервисы записей

- `library.ts`: `deleteItems(ownerId, ids)` без `snapshotWith`. Ссылки берутся из
  `definitionJson` плейлистов, файлы освобождаются одним `retireUnusedFiles`.
  `deleteItem` — пакет из одной записи.
- `@hibiki/contracts`: `itemPatchSchema` + `favorite`, `addTagIds`, `removeTagIds`
  (взаимоисключающие с `tagIds`). `updateItems` читает пачку одним запросом,
  ревизию увеличивает один раз. Маршрут избранного (`notes.ts`) — через тот же сервис.
- `source-removal.ts`: `removeSourcesTx(tx, …, { skipProtected })` для пакетного
  удаления внутри чужой транзакции; `deleteSources` — обёртка.
- Тесты: `library.test.ts`, `source-removal.test.ts` — удаление 3 записей одним
  вызовом, отказ при прямой ссылке из плейлиста, избранное и дельта тегов.
- Готово: зелёные тесты; удаление не вызывает `snapshotWith` (шпион).

## 3. Загрузка в карточку и пакетная смена источника

- Grant загрузки получает `target {itemId, makePreferred, retirePrevious, clearVisualRevision}`.
  `receiveUpload` с целью: `importLocal(..., { itemId, applyReplacement })`, в той же
  транзакции `preferredSourceId` и `removeSourcesTx(skipProtected)` прежних локальных файлов.
- `media_upload_begin({ files[], operationId })` до 1000 адресов; `media_upload_status`.
  Итоги загрузок — в памяти процесса рядом с grant (15 минут, как сами grant).
- `media_replace_sources({ changes[] })`: свой `sourceId` — одной транзакцией;
  `url` — по записи, задания помечаются `batchId`.
- Тесты: `upload-target.test.ts` — FLAC в карточку с удалением MP3, защита звука
  видеоряда, повтор `operationId`, чужая карточка.

## 4. Пакетные задания

- `jobs.ts`: `createBatch(ownerId, kind, inputs, operationId)` — N заданий с общим
  `batchId` одной транзакцией; повтор с тем же `operationId` возвращает ту же группу.
- `job_get`, `job_cancel`, `job_retry` принимают ID группы: сводное состояние и итог
  по каждой записи. `job_get` получает `jobIds[]` и `waitMs` до 25 000.
- MCP: `media_download({ itemIds })`, `media_set_visual({ items })`.
- Тест: `job-batches.test.ts`.

## 5. Недостающие действия сайта

- `replacement.ts`: вынести подтверждение и отклонение в функции → MCP
  `media_proposals_list`, `media_proposal_apply`, `media_proposal_decline`.
- `classification.ts` → `classification_preview`, `classification_apply`,
  `classification_undo`, `classification_latest`.
- Плейлисты → `playlist_edit_items` с `expectedRevision`.
- `youtube-sync.ts` → `youtube_sync_*` (create, get, update, check, apply,
  preference, notices, read).
- `sharing.removeSaved` → `shared_playlist_remove`.
- `notes.ts`, `history.ts`: вынести логику из маршрутов в функции → `notes_list`,
  `note_set`, `history_*`. `requireHistoryAccess` больше не запрещает MCP (P02).
- `media_get({ itemIds })`, `media_delete_many`, `media_update_many` до 1000 с `response`.
- Тест: `mcp-parity.test.ts` — живой SDK-клиент проходит каждое новое действие.

## 6. Нагрузка и наблюдаемость

- `kaname.ts`: кеш положительного `ownerAccess` на 60 с; сброс при отказе.
- `agent-calls.ts`: счётчики вызовов в памяти, сброс в `AgentCallDay` раз в 5 с и
  при остановке. Строка лога для вызовов дольше 2 с.
- `mcp.ts`: `destructiveHint` по таблице.
- Тесты: кеш Kaname (один запрос на серию вызовов), журнал (агрегаты после серии).

## 7. Реестр паритета

- `parity.ts`: изменяющие маршруты сайта → инструмент MCP или исключение с причиной.
  `capabilities.parity` отдаёт исключения.
- Тест `parity.test.ts`: каждый POST/PUT/PATCH/DELETE маршрут из `app.printRoutes`
  есть в реестре, каждый инструмент из реестра есть в `tools/list`.

## 8. QG

- `npm test` → `npm run build` → `npx tsc --noEmit`.
- Живой MCP локально (SDK Client, Streamable HTTP): сценарии 1–10 продукта на копии
  медиатеки с реальными аудиофайлами, включая замену 200 треков на FLAC
  (число вызовов из `AgentCallDay`, отсутствие временных карточек, `quality` FLAC).
- Замер `media_delete` до/после на 2800 записях.
- Сайт: избранное, массовая разметка, удаление записи — во встроенном браузере,
  десктоп и 375 px.
- Свежее ревью диффа отдельным ревьюером.

## 9. Знания

- Карточки `mcp`, `media`, `jobs`, `playlists`, `history`, `youtube`, `architecture`
  соответствуют коду; AGENTS и строка истории.

## 10. PR, merge, деплой

- PR `30: Паритет агента и пакетный MCP`, merge после зелёного QG и ревью.
- Деплой по [deploy](../../../.claude/skills/deploy/SKILL.md), на проде — только
  выкладка, `/api/me`, `tools/list` и read-only проверка.
