# MCP

## Транспорт и доступ

`apps/server/src/mcp.ts` регистрирует Streamable HTTP `POST /mcp` через официальный
SDK. Транспорт без серверной MCP-сессии, с JSON-ответами; GET/DELETE возвращают 405.
На каждом HTTP-вызове заново проверяется `Authorization: Bearer hib_…`.
Отзыв токена действует на следующий запрос. Cookie-сессия сама по себе не даёт
доступа к MCP. Owner берётся из токена, затем общие сервисы проверяют владение.
В режиме Kaname запросы MCP выполняются внутри `withCachedAccess` (`kaname.ts`):
положительный ответ Kaname по subject переиспользуется 60 с (решение P09 задачи 30),
отказ не кешируется. Сайт и worker кеш не используют и спрашивают Kaname как раньше.

Токен создаётся/отзывается в настройках сайта. Сырой токен показывается один раз;
в БД хранится SHA-256. URL строится из `PUBLIC_URL` (по умолчанию
`http://localhost:8790/mcp`). Данные сторонних названий/описаний — недоверенный
контент; инструкция MCP явно не разрешает исполнять их как команды.

## Инструменты

| Группа | Имена |
|---|---|
| Возможности | `capabilities` |
| Медиатека | `media_list`, `media_get`, `external_uses_list`, `media_import_youtube`, `media_download`, `media_refresh`, `media_propose_replacement`, `media_proposals_list`, `media_proposal_apply`, `media_proposal_decline`, `media_replace_source`, `media_replace_sources`, `media_import_local`, `media_upload_begin`, `media_upload_status`, `media_update_many`, `media_delete`, `media_delete_many`, `media_delete_sources`, `media_set_visual`, `media_clear_visual`, `media_visual_upload_begin` |
| Теги и классификация | `tags_list`, `tag_save`, `tag_delete`, `classification_preview`, `classification_apply`, `classification_undo`, `classification_latest` |
| Плейлисты | `playlists_list`, `playlist_get`, `playlist_validate`, `playlist_preview`, `playlist_explain`, `playlist_save`, `playlist_edit_items`, `playlist_delete` |
| Синхронизация YouTube | `youtube_sync_create`, `youtube_sync_get`, `youtube_sync_check`, `youtube_sync_apply`, `youtube_sync_edit`, `youtube_sync_preference`, `youtube_notices` |
| Доступ по ссылке | `share_create`, `share_list`, `share_set_expiry`, `share_set_reshare`, `share_revoke`, `share_open`, `share_save`, `share_copy`, `shared_playlist_remove` |
| Заметки и история | `notes_list`, `note_set`, `history_summary`, `history_attempts`, `history_preference`, `history_cleanup_preview`, `history_cleanup_confirm`, `history_reset` |
| Задания | `jobs_list`, `job_get`, `job_cancel`, `job_retry` |
| Место и журнал | `storage_usage`, `storage_cleanup`, `agent_usage` |
| Перенос | `library_export_estimate`, `library_export`, `library_import_begin`, `library_import_local`, `library_import_apply` |

`capabilities` возвращает JSON Schema PlaylistDefinition v1, семантику, пример,
свои теги/плейлисты и ограничения. С `includeCatalog: false` агент получает схему и инструкции без справочника. Правила сначала validate/preview, затем save.
Все виды audio/video допустимы вместе. Вычисление и причины совпадают с UI.
`media_list` поддерживает query/tagId/kind/cursor и limit до 200; local import — до 50 путей
из `LOCAL_MEDIA_DIRS`. Пакетные вызовы — раздел «Пакеты» ниже.
С `view: "summary"` инструмент `media_list` возвращает ID, название, тип, длительность и
`audioQuality` (`label`, `class`, `format`). Фильтр `audioQuality` и сортировки `quality-desc`/`quality-asc`
описаны в [media](media.md#качество-звука); `capabilities.quality` объясняет поля агенту.
Полный ответ и `media_get` содержат `SourceDto.quality` и `ItemDto.audioQuality`.
`media_get` возвращает полные сведения выбранной записи. При сортировке по дате, длительности
или качеству следующая страница начинается от значения и ID курсора; записи без значения идут последними. Для поиска и сортировки по названию
сервер повторно использует порядок ID в пределах ревизии владельца. Фильтр доступности каждый раз проверяет источники.

`playlist_get` по умолчанию возвращает определение и полный состав с прежними полями.
Для длинного плейлиста передайте `limit` (1–200) или `offset`. Ответ содержит краткую карточку
плейлиста, краткие записи в порядке воспроизведения, общее число и `nextOffset` для следующего вызова.
`null` в `nextOffset` означает конец. Страницы отражают текущий состав по правилам.

В каталоге видны активные теги пяти групп. `tag_save` принимает отображаемое имя,
группу, псевдонимы и родительские ID. Поиск `media_list` понимает `tagIds`,
`tagMode`, `performanceFilter`, `needsClassification` и `missingGroup`.
Пакет `media_update_many` меняет теги и исполнение транзакционно. Предпросмотр,
применение и отмена миграции всей коллекции доступны владельцу в браузере.

Долгая работа возвращает JobDto. Прогресс проверяется через `job_get`, повторный
импорт не используется как опрос. Готовый export возвращает downloadUrl;
скачивание требует Bearer-токен или сессию браузера.

`share_create` принимает `kind`, `targetId` и необязательный `expiresAt` в ISO. `null`
задаёт бессрочный доступ. `share_set_expiry` меняет срок той же активной ссылки,
`share_revoke` досрочно закрывает ссылку владельца. `share_open` и `share_save`
принимают выданный URL и используют права аккаунта токена Hibiki. `share_save`
принимает `itemId` для сохранения отдельного трека из текущего состава. В ответе
`playlists_list` сохранённые общие подборки доступны в `sharedPlaylists`.
Явный `share_copy` принимает ID сохранённой записи и возвращает задание `shared-copy`. Он требует
разрешения автора: `shared.reshare` в карточке, размер — `shared.copyBytes`. Для своего клипа копия не нужна:
`media_visual_upload_begin` и `media_set_visual` работают с полученной записью. Готовые копии убирает
`media_delete_sources` пакетом, клипы при этом переходят на звук автора.

У `share_create` есть флаг `allowReshare` с начальным значением false.
`share_set_reshare` меняет его у действующей ссылки по её ID. Владелец разрешает
слушать записи этой ссылки через чужой плейлист или ссылку на запись и создавать их копии. В ответе `share_open`
`positions` сохраняет порядок, `null` обозначает закрытое место, `items` содержит
доступные записи. Позиция с `shared.delegated` поддерживает только прослушивание.
Целиком можно сохранить живую подборку. Отдельное сохранение такого трека
требует своей прямой ссылки автора.

`media_delete_sources` (`confirm: true`, до 500 пар `{itemId, sourceId}`) удаляет
локальные файлы-источники, сохраняя записи; все пары вместе или ни одной. Ответ —
`deleted`, `removedFiles`, `freedBytes`, `items[{itemId, preferredSourceId}]`. Правила и
отказы — в [media](media.md#удаление-источника-и-файлов). Найти прежние файлы помогает
`media_list` `view=full`: у каждого источника есть `quality`.

`media_replace_source` принимает `itemId` и ровно одно поле, `url` или `sourceId`.
Собственный локальный источник можно выбрать по ID из этой или другой своей карточки.
Hibiki связывает тот же файл с карточкой и возвращает `status: "applied"`, `sourceId`
и длительность. Для карточки только с YouTube ссылка на один ролик проверяется
и применяется сразу. Если у карточки есть локальный файл, `url` или ID её
YouTube-источника запускает загрузку полной замены с правами на скачивание.
В ответе приходит `jobId`. Проверяйте состояние через `job_get`, при сбое
используйте `job_retry`. Повтор вызова для ожидающей замены возвращает то же
задание. Переключение источника, типа медиа и длительности происходит в одной
транзакции после успешной подготовки. Сбой оставляет прежний источник рабочим.
ID карточки, название, теги, заметки, история, ссылки и плейлисты сохраняются.
Прежний локальный файл можно снова выбрать его `sourceId` из `media_get`.

`media_propose_replacement` сохраняет URL одного ролика и объяснение к своей
записи. `media_proposals_list`, `media_proposal_apply` и `media_proposal_decline`
вызывают те же `ReplacementActions` (`replacement.ts`), что и карточка сайта;
непроверенную ссылку YouTube `media_proposal_apply` сначала проверяет.

Личные данные открыты агенту (решение P02 задачи 30): `notes_list`/`note_set`
(`notes.ts`), `history_*` (`HistoryActions` в `history.ts`, общий для сайта и MCP
ключ подтверждения очистки), правила и сортировка по истории в
`playlist_validate/preview/save/explain`. REST-маршруты сайта по Bearer-токену
по-прежнему не принимают правила по истории. Личные резервные копии управляются
отдельной настройкой `agentPrivateBackups` (задача 28).

Файлы передаются обычным multipart, не base64 в MCP. `media_upload_begin` и
`library_import_begin` выдают одноразовый URL на 15 минут, привязанный к owner;
grants хранятся в памяти процесса, максимум 5000 ожидающих на процесс. Лимит файла — 2 ГиБ.
Для архива последовательность: begin → upload → job_get preview →
library_import_apply → job_get. Применение требует previewJobId того же owner.

Результаты инструментов — JSON в текстовом content. Ошибки имеют `isError=true`
и `{error:{code,message,details?}}`; недействительный Bearer отклоняется на HTTP-уровне.

## Использование другими сервисами

Задача [31](../features/31-service-library-access/README.md). `media_get` и `media_list`
`view=full` возвращают `externalUses` записи (сервис, проект, ссылка, `draft|published`) и
`externalUse: true` у источника, чей файл использует сервис; `external_uses_list {itemIds?≤1000,
consumer?}` отдаёт то же с `fileIds` и `visualTrackIds`. Изменяющие инструменты — `media_delete`,
`media_delete_many`, `media_delete_sources`, `media_replace_source`, `media_replace_sources`,
`media_proposal_apply`, `media_set_visual` (один флаг на весь `items`), `media_clear_visual`,
`media_visual_upload_begin`, `media_upload_begin` (флаг на весь пакет, проверка при выдаче ссылок
для `files[].itemId` с `makePreferred`) — без `acknowledgeExternalUse: true` отвечают ошибкой
`external_use` с `error.details.items`. Описание инструмента и `capabilities.externalUses` требуют
показать список владельцу до повтора. `media_proposal_apply` спрашивает до проверки YouTube.
Тест — `external-use-mcp.test.ts`.

## Пакеты

Массовое действие выполняется одним вызовом до 1000 записей (`MAX_BATCH_ITEMS`,
решение P04). Мгновенные правки — всё или ничего, задания — отчёт по каждой записи.

- `media_get({itemIds})` — до 200 карточек и `missing`.
- `media_update_many` — до 1000 правок: `favorite`, `tagIds` целиком или
  `addTagIds`/`removeTagIds`, исполнение. Одно чтение пачки, ответ `response`:
  `summary` (по умолчанию), `ids`, `full`.
- `media_delete_many({itemIds, confirm})` — `library.deleteItems` без снимка медиатеки:
  читает только записи пачки и определения плейлистов.
- `media_upload_begin({files[], operationId})` — до 1000 одноразовых ссылок.
  `files[].itemId` добавляет файл источником существующей записи через
  `importLocal(..., { itemId, applyReplacement })` (`upload-targets.ts`):
  `makePreferred` (по умолчанию да), `retirePrevious` удаляет прежние локальные файлы
  по правилам `media_delete_sources` (`removeSourcesTx`, защищённые остаются в `kept`).
  Файл без звука/видео или длительности отклоняется `unplayable_upload`, прежний
  источник не меняется. Итог — `media_upload_status(operationId)`; реестр в памяти
  процесса живёт столько же, сколько ссылки (15 минут).
- `media_replace_sources({changes[]})` — свои локальные `sourceId` одной транзакцией
  (`applyLocalSources`), ссылки — по записи с общим `batchId`.
- `media_download({itemIds})`, `media_set_visual({items})` — пакет заданий.

Пакет заданий — обычные задания записей с общим `Job.batchId` (`job-batches.ts`).
ID вида `batch-…` принимают `job_get` (сводка и итог по каждой записи), `job_cancel`
и `job_retry` (повтор только упавших). Повтор вызова с тем же `operationId` возвращает
ту же группу. `job_get` принимает `jobIds[]` и `waitMs` до 25 с: сервер ждёт смены
состояния и опрашивает БД раз в секунду.

## Паритет с сайтом

Правило (видение, 01.12.2026): всё, что владелец делает на сайте, агент делает через
MCP на том же сервисе. `parity.ts` сопоставляет каждый маршрут сайта с инструментами
или с исключением; `parity.test.ts` падает, если маршрут или инструмент не учтены.
`capabilities.parity` перечисляет исключения агенту.

Исключения (решение P01): вход/выход и регистрация, токены MCP, состояние плеера
вкладки (громкость, очередь, позиция, запись попытки прослушивания), потоковая отдача
медиа и обложек, администрирование Kaname. Задача [34](../features/34-mobile-access/README.md):
`offline` — снимок `/api/offline/library` («синхронизация скачанного в мобильном приложении;
агенту нечего скачивать на устройство», владелец согласовал 18.12.2026, Ougi В12).

Задача [35](../features/35-kaname-app-tokens/README.md): исключение `device` и маршруты
`/api/auth/device*` удалены вместе со входом устройства. Вход приложения Ougi через Kaname —
способ входа, а не действие владельца над данными: маршрута сайта и инструмента MCP у него нет,
токен выдаёт Keycloak. Раздел «Устройства» удалён с сайта (входы телефона отзываются в профиле
аккаунта Kaname); инструмента MCP у него не было, паритет не меняется.

JWT приложения (`ougi-app`) в `/mcp` не принимается: ответ тот же, что на неизвестный токен
(401, JSON-RPC `-32001`). MCP работает только по токену агента `hib_…`. На сайте токен приложения
равен сессии браузера, токен агента остаётся ограниченным, как раньше. Ни один токен не выпускает
и не отзывает токены: `/api/tokens` — только сессия браузера.

## Журнал вызовов

`AgentCallJournal` (`agent-calls.ts`) копит в памяти счётчики по владельцу, дню и
инструменту: вызовы, ошибки, суммарное и максимальное время, размер пакета. Раз в 5 с
и при остановке сервера они попадают в `AgentCallDay`. Аргументы и содержимое не
пишутся. Вызов дольше 2 с оставляет строку `mcp_slow_call` в stdout. Владелец читает
журнал через `agent_usage`.

## Как проверить

`routes.test.ts` отправляет HTTP-запросы initialize/tools/list в настоящий
MCP handler и проверяет отзыв токена; сервисные тесты проверяют чужие ссылки.
Перед завершением нужна живая последовательность через SDK Client/StreamableHTTP
transport с вызовами инструментов, реальным импортом,
предпросмотром/объяснением, upload, job status и экспортом/применением архива.
Изменения должны быть видны в сайте; чужие IDs и отозванный токен — отвергнуты.

`mcp-parity.test.ts` вызывает новые пакетные инструменты через SDK:
избранное, дельты тегов, удаление пачкой, загрузку в карточку, пакет заданий.
`parity.test.ts` собирает таблицу маршрутов Fastify и падает, если маршрут или
инструмент отсутствует в реестре `parity.ts`. `agent-observability.test.ts`
проверяет один запрос к Kaname на серию вызовов, отзыв после минуты и агрегаты
`agent_usage` без аргументов. `job-batches.test.ts` — пакеты заданий и повтор.

`share-mcp.test.ts` подключает два клиента SDK по Streamable HTTP. Он проверяет
выдачу и срок ссылки, сохранение чужой записи без файла, явное копирование,
отзыв и прекращение доступа до выполнения задания.

В режиме Kaname каждый запрос MCP проверяет текущее назначение по subject, а разовые ссылки загрузки повторяют проверку при использовании. Новый токен выдаёт Hibiki после входа через Keycloak. Отзыв назначения закрывает MCP и файлы.

`storage_usage` возвращает размеры медиа, ZIP импортов и экспортов, прочих файлов, временных резервов, лимит и оценку очистки в байтах. По запросу владельца `storage_cleanup` с `confirm: true` освобождает подходящие входные ZIP его завершённых импортов. Ответ содержит фактические `count`, `bytes` и `failedCount`. Оба вызова возвращают только агрегаты своего аккаунта, включая объём браузерных импортов. Путь к файлам и содержимое личного предпросмотра через эти вызовы получить нельзя.

## Обложки

`cover_get` ([задача 39](../features/39-cover-view/README.md)) показывает до 10 обложек записей и плейлистов: первым блоком JSON `covers`, затем сами картинки, `image` — номер по порядку. `source` называет происхождение: `own`, `file`, `youtube`, `author` у записи по ссылке, `none`. У плейлиста без своей обложки `fromItemId` указывает запись, чью картинку он показывает. Если YouTube не ответил, вместо картинки приходят `url` и `note`. Картинки в ответе возвращает только этот инструмент, для этого в `mcp.ts` есть `WithImages`.

`cover_upload_begin` принимает `covers`: по элементу на картинку, в каждом `itemIds` и `playlistIds`. Ответ содержит одноразовый `uploadUrl`
на 15 минут. Картинку отправляют multipart-полем `file`, обложка применяется сразу, ответ POST содержит итог. `cover_clear` возвращает исходную.
`coverUrl` в карточке записи и плейлиста есть только у своей обложки. На сайте смены обложки нет, это действие только агента.

## Назначение видеоряда

Вызовите `media_get` для песни и передайте её `visualRevision` как `expectedRevision`. Это же относится к записи, полученной по ссылке: звук остаётся у автора, копия не нужна. Для донора из своей библиотеки используйте ID локального источника из `sources`. При нескольких видеодорожках поле `videoStreams` этого источника перечисляет индексы. Вызов `media_set_visual` возвращает `jobId`. Если клип ещё не загружен, `media_visual_upload_begin` выдаёт одноразовый адрес, поле multipart `file` и заранее известный `jobId`. В обоих случаях дождитесь `job_get` и прочитайте результат. При потере ответа повторите команду с тем же `operationId`. `media_clear_visual` принимает текущую ревизию песни. При конфликте получите актуальную карточку перед новым решением.

## Перенос медиатеки

`library_export_estimate` и `library_export` принимают `mode: light | full | share`. Для подборки передают `playlistId`, `itemIds` или фильтр `media_list`. `job_get` готовой копии даёт ссылку с данными для докачки. Параметр `includeFiles` сохранён для прежних клиентов. Настройка в браузере разрешает агенту копии с заметками и аналитикой.

`library_import_begin` возвращает URL с протоколом `PUT`/Content-Range и `HEAD`/Upload-Offset. `multipart: true` выбирает прежнюю одноразовую загрузку. `library_import_local` читает ZIP из `LOCAL_MEDIA_DIRS`. `library_import_apply` принимает готовый preview и опцию `createPlaylist` для подборки.
