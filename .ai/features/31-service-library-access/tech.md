# Технические решения

Автономный режим: решения приняты агентом, сверены с кодом ветки `main` (d64f190).

## Исходная система

- **Kaname.** [`kaname.ts`](../../../apps/server/src/kaname.ts): `centralAccess(subject)` спрашивает
  Kaname о назначении Hibiki по своему `KANAME_SERVICE_TOKEN`; `withCachedAccess` кеширует
  положительный ответ 60 с в рамках вызова (MCP). `reportAuthorized` — сравнение входящего
  ключа через `timingSafeEqual`. Пользователь ищется по `User.kanameIssuer/kanameSubject`.
  Kaname отдаёт площадке только её собственное назначение: связи «площадка → площадка»
  в Kaname нет.
- **Маршруты.** [`app.ts`](../../../apps/server/src/app.ts) `onRequest`: пользовательская
  авторизация применяется только к `/api/*` и `/files/*`; `/internal/*` авторизуется сам
  (пример — `/internal/kaname/v1/usage/:subject` в `kaname-routes.ts`). Ошибки —
  `HttpError(status, code, message)` → `{error:{code,message}}`, в MCP — `isError` с тем же телом.
  Реестр паритета `parity.ts` исключает `/internal/` автоматически.
- **Файлы.** `/files/:id` → `sendMediaFile` ([`media-response.ts`](../../../apps/server/src/media-response.ts)):
  Range, HEAD, 416, ETag = SHA-256 файла; `audio=true` — звуковой вид MP4/FLAC, число —
  видео-только поток N. Видеоряд — `VisualTrack {fileId, streamIndex}`; `roleFile` отдаёт
  его только для текущей `visualRevision`. `MediaFile.hash` — SHA-256 содержимого.
- **Поиск и чтение.** `McpMediaPages.read`, `itemSummaries`, `hydrateLibraryItems`,
  `librarySearchSchema` (contracts), `listTags`, `listPlaylists`, `playlistIds`.
- **Изменяющие пути** (см. разведку в истории задачи):
  `deleteItems` (`library.ts`), `deleteSources`/`removeSourcesTx` (`source-removal.ts`),
  `replaceSource`/`applyLocalSources`/`finishDownloadReplacement` (`source-selection.ts`),
  `ReplacementActions.confirm` (`replacement.ts`), `attachUploadToItem` с `retirePrevious`
  (`upload-targets.ts`), `setVisual`/`clearVisual`/`detachForReplacement`/`cleanupPreviousVisual`
  (`visuals.ts`). Освобождение файлов — только `retireUnusedFiles` (`file-retirement.ts`).
  Импорт архива не меняет id/хэш существующих файлов, назначает основной источник только
  пустой записи и заменяет только отсутствующий видеоряд; очистка места трогает только
  входные ZIP. Удаления аккаунта в коде нет.
- **Подтверждения.** `confirm: z.literal(true)` проверяется схемой MCP (`media_delete_many`,
  `media_delete_sources`, `storage_cleanup`). Сайт подтверждает в `Modal` (`WorkspaceUi.tsx`).
- **БД.** Prisma + SQLite, миграции — SQL в `apps/server/prisma/migrations/<ts>_<name>/`,
  тесты применяют их напрямую (`test-utils.ts`).

## Решения

### T01. Подключённые сервисы и ключ

- Варианты: ключ в Kaname с новым видом доступа; прямой ключ пары площадок.
- Рекомендация: прямой ключ. Kaname не знает связей площадок, а Hibiki всё равно сам
  проверяет назначение участника через свой `centralAccess`.
- **Решение:** сервис описывается переменными `CONSUMER_<ID>_TOKEN` (≥ 32 символа)
  и необязательной `CONSUMER_<ID>_TITLE` (по умолчанию имя с заглавной). Модуль
  `consumers.ts` читает их при каждом запросе, сравнивает предъявленный ключ со всеми через
  `timingSafeEqual`, отвергает ключ, совпадающий с `KANAME_*`. Новый сервис — новая пара
  переменных, без кода. Ключи создаёт сценарий связи в Kaname (Kaname 05).

### T02. Маршруты сервиса и личность участника

- **Решение:** префикс `/internal/consumer/v1/`. JSON-маршруты принимают
  `Authorization: Bearer <ключ сервиса>` и `X-Kaname-Subject: <subject>`.
  - Kaname включён: пользователь — по `kanameIssuer + subject`, `!suspended`, затем
    `centralAccess(subject)` внутри `withCachedAccess` (60 с, как MCP): нет назначения —
    403 `kaname_denied`.
  - Kaname выключен (локальная установка): `subject` — логин локального пользователя.
  - Ответы `cache-control: no-store`. Ошибки — общий формат.

### T03. Чтение медиатеки

- **Решение:** маршруты используют те же сервисы, что MCP, и отдают компактный
  `ConsumerItemDto` (схема в `packages/contracts`):
  `{id, title, kind, duration, performance, voices, favorite, tags:[{id,name,group}],
  sourcePath: string[] (цепочка предков первого тега-источника), artists: string[],
  extras: string[], preferred: ConsumerFile|null, files: ConsumerFile[] (собственные локальные),
  visual: {trackId, fileId, hash, streamIndex, duration, width?, height?}|null,
  artworkUrl|null, playable}`; `ConsumerFile = {sourceId, fileId, hash, mime, kind, bytes,
  duration, hasAudio, width?, height?, quality}`.
  - `GET  capabilities` — группы тегов, фильтры, лимиты.
  - `POST search` — тело = `librarySearchSchema.partial()` + `tagId?`, `cursor`, `limit ≤ 200`
    → `{items: ConsumerItemDto[], nextCursor}` через `McpMediaPages`.
  - `POST items {ids ≤ 200}` → `{items, missing}`.
  - `GET  tags` — активные теги (`listTags`).
  - `GET  playlists` — собственные плейлисты `{id,title,trackCount,manual}`.
  - `GET  playlists/:id/items?offset&limit≤200` — состав по правилам (`playlistIds`).
  - `GET  items/:id/artwork?size=thumb|cover` — тот же `ArtworkService`.
- Записи, сохранённые по чужой ссылке: заимствованные источники не входят в `files`;
  без собственного файла `playable=false`.

### T04. Файлы по подписанной ссылке

- Варианты: заголовки на каждом запросе; подписанная ссылка.
- Рекомендация: подпись. Файл читают ffmpeg и Chrome при рендере, им удобнее простой URL;
  ключ не попадает в командную строку.
- **Решение:** `GET|HEAD /internal/consumer/v1/files/:fileId?c=<id>&s=<subject>&e=<unix>&g=<sig>`
  и `…/files/:fileId/stream/:index` (видео-только поток видеоряда). `sig =
  base64url(HMAC-SHA256(ключ сервиса, "c\ns\npath\ne"))`. Срок ≤ 24 ч. Проверка: подпись,
  срок, доступ участника (T02, кеш 60 с), `MediaFile.ownerId` = пользователь, путь не
  `missing/`. Отдача — `sendMediaFile` с ETag = хэш, без темпа (нет подсказок скорости).
  Сервис строит ссылку сам, Hibiki не хранит ничего.

### T05. Учёт использования

- **Решение:** таблица `ExternalUse {id, ownerId, consumer, projectId, projectTitle,
  projectUrl, state: draft|published, itemId → Item (Cascade), fileId?, visualTrackId?,
  updatedAt}`, индексы `(ownerId,itemId)`, `(ownerId,fileId)`, `(ownerId,visualTrackId)`,
  `(ownerId,consumer,projectId)`. `fileId`/`visualTrackId` — строки без внешнего ключа:
  явное удаление файла не должно упираться в отметку.
- `PUT /internal/consumer/v1/projects/:projectId/uses {title, url, state, uses[≤5000]
  {itemId, fileId?, visualTrackId?}}` в одной транзакции заменяет набор проекта; чужие и
  несуществующие записи пропускаются и возвращаются в `ignored`. Пустой набор или
  `DELETE …/uses` снимает проект. После замены освобождаются осиротевшие видеоряды и файлы,
  которые держала только отметка (T07).
- `POST /internal/consumer/v1/refs/check {refs[≤5000]{itemId,fileId?,visualTrackId?}}` →
  по каждой: `status: ok|replaced|missing`, `item`, `fileExists`, `trackExists`, текущие
  `preferred`/`visual` — сервис проверяет ссылки одним вызовом.

### T06. Предупреждение и подтверждение

- **Решение:**
  - `externalUsesFor(tx, ownerId, {itemIds?, fileIds?, visualTrackIds?})` → отметки,
    сгруппированные по записи.
  - `guardExternalUse(tx, ownerId, impact, acknowledged)`: есть отметки и нет подтверждения →
    `HttpError(409, "external_use", …, details)`. `HttpError` получает необязательные
    `details`; обработчик ошибок сайта и MCP кладёт их в `error.details`
    `{items:[{itemId,title,uses:[{consumer,consumerTitle,projectId,projectTitle,url,state}]}]}`.
  - Затронутое по операциям:
    - удаление записей — все отметки записей;
    - удаление источников — отметки с `fileId` этих источников;
    - смена основного источника (по ссылке, своим файлом, пакетом, предложением, загрузкой
      в карточку с `makePreferred`) — все отметки записи;
    - назначение/снятие видеоряда — все отметки записи.
  - Флаг `acknowledgeExternalUse`: в теле JSON-запросов сайта, в query
    `?acknowledgeExternalUse=1` у DELETE без тела, во всех соответствующих инструментах MCP
    (`media_delete`, `media_delete_many`, `media_delete_sources`, `media_replace_source`,
    `media_replace_sources`, `media_proposal_apply`, `media_set_visual`, `media_clear_visual`,
    `media_visual_upload_begin`, `media_upload_begin` с `itemId`). Для загрузки проверка
    при выдаче ссылки, флаг сохраняется в цели загрузки.
  - Проверка — в сервисной функции под той же транзакцией, что и действие, чтобы сайт и MCP
    вели себя одинаково.

### T07. Побочное освобождение не трогает используемое

- **Решение:**
  - `attachUploadToItem` с `retirePrevious` не удаляет прежние источники, чей файл есть
    в `ExternalUse`: они остаются в карточке (видно и можно удалить явно).
  - `cleanupPreviousVisual` получает режим `keepExternal`: при `setVisual` и
    `detachForReplacement` прежний `VisualTrack`, на который есть отметка, не удаляется
    (остаётся без назначения). `clearVisual` и `deleteItems` — явные действия, освобождают.
  - После `PUT uses` для снятых `visualTrackId` без `ItemVisual` и без отметок —
    удаление дорожки и `retireUnusedFiles` её файла и файла звука.
  - Явные удаления (`deleteItems`, `deleteSources`, `clearVisual`) после подтверждения
    освобождают файлы как раньше.

### T08. Показ использования

- **Решение:** `ItemDto.externalUses?: ExternalUseDto[]` и `SourceDto.externalUse?: true`
  заполняются одним запросом на пачку в `hydrateLibraryItems`. Строка медиатеки —
  значок с числом проектов (по `ItemDto.externalUses.length`). Подробности записи — блок
  «Используется в» со ссылками. MCP: `media_get`, `media_list view=full` — те же поля;
  `external_uses_list {itemIds?≤1000, consumer?}`; `capabilities.externalUses` объясняет
  порядок: показать список владельцу, затем повторить с флагом.

### T09. Перенос

- **Решение:** `ExternalUse` не входит в экспорт, подборки и восстановление; каскад по
  `Item` убирает отметки удалённой записи.

## Мобильная раскладка

- Диалог предупреждения — `Modal` дизайн-системы (на телефоне — нижний лист по общим
  правилам), список в прокручиваемом блоке, кнопки ≥ 44 px.
- Значок в строке — существующий класс значков строки; блок в подробностях — обычный
  раздел листа подробностей. Проверка — `scripts/mobile-audit.mjs` и ручной осмотр
  диалога на 375 px и в альбоме; десктоп — `png-diff` против main.

## Затронутые зоны

- [`.ai/map/media.md`](../../map/media.md) — использование другими сервисами, освобождение файлов.
- [`.ai/map/mcp.md`](../../map/mcp.md) — флаг подтверждения, `external_uses_list`, `external_use`.
- [`.ai/map/architecture.md`](../../map/architecture.md) — маршруты `/internal/consumer/v1`.
- [`.ai/map/web.md`](../../map/web.md) — диалог предупреждения, значок, блок в подробностях.
- [`.ai/map/dev-env.md`](../../map/dev-env.md) — переменные `CONSUMER_<ID>_*`.

## Живые проверки

- Локально: Hibiki + Douga, настоящие медиа; чтение, поиск, файлы с Range, подписи (срок,
  чужой файл, неверная подпись), отметки, предупреждения на сайте и в MCP, замена TV → Full
  с сохранением прежнего файла, мобильный диалог.
- Прод: только чтение и проверка, что `/internal/consumer` отвечает Douga по внутренней сети.

## Отклонения при реализации

- **T02.** `GET capabilities` не требует `X-Kaname-Subject` — сервис проверяет ключ и сеть
  без участника (проверка после деплоя). С заголовком участник проверяется как обычно.
- **T03.** Ответы — контракт `ConsumerItem` (`artworkPath` вместо `artworkUrl`, поля по
  [contract.md](contract.md)). `artworkPath` задан при наличии своего аудиофайла, а не при
  гарантированной обложке: проверка обложки требует чтения файла. `preferred` без основного
  локального источника — лучший свой файл по `audioScore`. Уточнения записаны в contract.md.
- **T04.** Срок подписи допускает 60 с расхождения часов; ссылка дальше 24 ч — 401
  `consumer_token`. Для обычного файла ETag выставляется явно (`sendMediaFile` сам его не ставил).
- **T05.** Отметки меняют отдельную `User.usageRevision` (миграция `20261201130000_usage_revision`),
  а не `libraryRevision`: от последней зависят предпросмотры классификации, пакетные правки и
  пересчёт плейлистов. Ревизия растёт при любом изменении проекта, включая только название,
  ссылку или состояние. Она входит в токен `/api/library/overview` и возвращается полем
  `usageRevision`; сайт по ней перезагружает строки. В ключи кешей страницы (`current` в
  `library-pages.ts`) она сознательно не входит: там хранятся только ID выборок и счётчики фасетов,
  которые от отметок не зависят, строки строятся заново на каждый запрос, а смена ревизии
  ломала бы курсоры листания (`library_changed`) при каждом `PUT` сервиса.
- **T05.** Индекс `ExternalUse(itemId)` (миграция `20261201130100_external_use_item_index`) —
  каскад удаления записи не сканирует таблицу.
- **T06.** Предупреждение — только для допустимого и реального изменения. Удаление записи
  проверяет жёсткий отказ `item_in_use` (правила плейлистов) раньше предупреждения;
  `deleteSources` сначала применяет свои отказы (`source_not_found`, `last_source`, защищённые
  файлы), отказ `external_use` откатывает транзакцию; `replaceSource` и `applyLocalSources`
  сначала проверяют `visual_attached`/`source_not_found` и не спрашивают, если выбран уже
  основной источник. Предварительная проверка пакета `media_replace_sources` тоже пропускает такие
  записи, но идёт до проверки видеоряда (чтобы один отказ перечислял весь пакет).
- **T06.** Явные `clearVisual` и `deleteItems` включают в предупреждение отметки других записей
  на дорожку, которую освободят (дорожки общие по сигнатуре): `tracksFreedBy` — дорожки без
  назначений вне изменяемых записей. Задания видеоряда
  (`visual-set`, `visual-attach`) проверяются при создании задания или выдаче ссылки, а задание
  выполняет уже подтверждённое решение. `media_upload_begin` спрашивает только для файлов с
  `makePreferred` (по умолчанию да): без смены основного источника сервис ничего не теряет.
  `media_proposal_apply` спрашивает до проверки YouTube. `media_replace_sources` и
  `media_set_visual {items}` проверяют весь пакет одним отказом. На сайте нет пакетного удаления
  записей — менять нечего; загрузка файла в карточку на сайте — это подтверждение предложенной
  замены (`SourceReplacement`).
- **T07.** `cleanupPreviousVisual` по умолчанию сохраняет дорожку с отметкой (также в импорте и
  копии общей записи); освобождают только явные `clearVisual` и `deleteItems`. Удаление записи
  освобождает и дорожки, которые держали только её отметки. `attachUploadToItem` сообщает
  сохранённый файл в `retired.kept` с причиной `external_use`.
- **T08.** `ExternalUseDto.fileIds` — файлы записи, которые называет проект; сайт перед удалением
  файла показывает только проекты с этим файлом, иначе — список из ответа 409 сервера.
- **T01.** Ключ `CONSUMER_<ID>_TOKEN`, отвергнутый как короткий или совпадающий с `KANAME_*`,
  один раз на процесс пишет в журнал `consumer_token_ignored` с именем переменной, без значения
  (при старте сервера и при первом чтении).
- **T08.** `SourceDto.externalUse` ставится по любой отметке на этот файл у владельца. Значок
  строки — текстовая отметка `entry-status` в подстроке записи (колонка качества на телефоне
  скрыта), а не значок колонки качества.

