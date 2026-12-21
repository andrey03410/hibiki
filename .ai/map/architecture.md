# Архитектура

## Границы модулей

Hibiki — локальный модульный монолит с отдельным процессом worker.
`apps/server/src/main.ts` создаёт Prisma-клиент и Fastify-приложение из `app.ts`.
Один HTTP-сервер отдаёт API, авторизованные `/files/:id`, `/mcp` и собранный сайт.
`apps/worker/src/main.ts` использует ту же БД/storage и выполняет `JobsService.runOnce`.
Redis, внешний брокер, встроенная LLM и ключи LLM-провайдеров не используются.

| Слой | Ответственность |
|---|---|
| `packages/contracts/src/index.ts` | DTO, Zod-схемы, AST правил v1, настройки |
| `packages/core/src/` | Чистые validator/resolver плейлистов и очередь |
| `auth.ts`, `app-tokens.ts` | Аккаунты, cookie-сессии, личные токены агента; токен приложения Ougi от Keycloak Kaname |
| `history.ts`, `notes.ts` | Личные данные, сводка, CSV, явная очистка; `HistoryActions` — общий слой сайта и MCP |
| `replacement.ts`, `youtube-sync.ts` | Кандидаты источников (`ReplacementActions`), внешний состав, уведомления |
| `upload-targets.ts`, `source-removal.ts` | Загрузка в существующую карточку, пакетное удаление источников |
| `playlist-edits.ts`, `classification.ts` | Пакетная правка ручного состава, разметка пачками |
| `library.ts` | Items, источники, теги, плейлисты и настройки |
| `media.ts` | Анализ, SHA-256, копирование и подготовка кодеков |
| `youtube.ts` | Ограниченный адаптер yt-dlp/oEmbed |
| `jobs.ts`, `portability.ts` | Долговечная работа и перенос библиотеки |
| `job-batches.ts` | Пакеты заданий с общим `batchId`, идемпотентность по `operationId` |
| `mcp.ts`, `parity.ts`, `agent-calls.ts` | Инструменты MCP, реестр паритета с сайтом, суточный журнал вызовов |
| `consumers.ts`, `consumer-routes.ts`, `consumer-library.ts`, `external-uses.ts` | Подключённые сервисы: ключи, участник, подписанные ссылки, чтение медиатеки, отметки использования и предупреждения |
| `apps/web/src/` | React-интерфейс и постоянный плеер |

HTTP и MCP вызывают общие сервисы. Ядро получает данные библиотеки, не зависит
от HTTP/React/БД и не исполняет SQL или код из конфигурации. Сводка истории
передаётся resolver отдельной картой, без попыток в snapshot медиатеки.

## Данные и доступ

Prisma-схема в `apps/server/prisma/schema.prisma`: User, Session, ApiToken, Item,
Source, MediaFile, Tag, ItemTag, Playlist, Job, Setting. У item постоянная
идентичность; локальная копия и YouTube — его источники. Файл имеет SHA-256 и путь
относительно storage. Размер `MediaFile.bytes` — `BigInt`; DTO и JSON-манифест
возвращают обычное число в пределах поддерживаемых бюджетов файлов.

Сессия браузера хранится в HttpOnly/SameSite=Lax cookie на 30 дней; при HTTPS
включается Secure. Пароли — bcrypt, в БД хранятся хэши сессий и MCP-токенов.
Сырой MCP-токен показывается при создании; его можно отозвать.

Личный токен `ApiToken` (`hib_…`) — только MCP-токен агента из настроек.

Приложение Ougi входит через Kaname (задача [35](../features/35-kaname-app-tokens/README.md),
контракт — Ougi 02 T01/T03): публичный клиент Keycloak `ougi-app`, в `aud` access-токена есть
`hibiki`. При `KANAME_ENABLED=1` `onRequest` принимает `Authorization: Bearer <JWT>` (три сегмента
base64url, не `hib_…`; `app-tokens.ts`): `jose.jwtVerify` по JWKS из discovery
`KANAME_OIDC_ISSUER` (набор ключей кэшируется на процесс, неизвестный `kid` — перечитывание не чаще
раза в 30 с), `iss`, `exp` (допуск 30 с), `aud ∋ hibiki`, `azp = KANAME_APP_CLIENT_ID` (по умолчанию
`ougi-app`), `typ` — `Bearer`, если указан. Владелец — профиль по `kanameIssuer`+`kanameSubject`;
нет профиля — `AuthService.signInSubject`, тот же путь, что у первого входа сайта через Kaname
(создание; занятый логин — 409 `kaname_binding_required`, связывает администратор). Права —
`ownerAccess` внутри `withCachedAccess` (60 с, как MCP). Ошибка токена → 401
`{ error: { code: "token_invalid", message } }` с `WWW-Authenticate: Bearer error="invalid_token"`;
нет назначения или приостановлен → 403 `kaname_denied`; discovery/JWKS недоступны → 503. Без Kaname
JWT — просто неизвестный токен (401 `unauthorized`). Вход устройства задачи 34
(`/api/auth/device*`, токены `device`) удалён; миграция `20261221100000_remove_device_tokens`
удалила их строки и поля `kind`/`lastUsedAt`.

Доступ запроса (`request-access.ts`, `request.tokenKind`: `agent` | `app` | null): **личный** —
сессия браузера или токен приложения (`personalOwner`/`personalAccess`, приложение — тот же
владелец, что и сайт); токен `agent` не проходит браузерные проверки (заметки, история, страницы
медиатеки, личные задания и т. п.) и работает через MCP. Только браузер
(`browserOnlyOwner`/`browserSession`): выпуск и отзыв токенов, вход/выход/регистрация и модерация
Kaname `/api/kaname/admin*`. `/mcp` принимает только `hib_…`: на JWT приложения отвечает как на
неизвестный токен (401, JSON-RPC `-32001`). `GET /api/offline/library` (`offline-library.ts`) —
снимок всех своих записей для скачивания в приложение: карточки `consumerItems` с URL файлов,
звуковым представлением MP4 и маршрутом обложки сайта, пакеты по 500 id короткими транзакциями.

Owner определяется сессией или Bearer-токеном. Сервисы заново проверяют владение
items, тегами, плейлистами, заданиями и файлами; resolver получает только библиотеку
этого owner. Вложенные и ручные ссылки на отсутствующие/чужие IDs отвергаются.
Проверка Origin ограничивает запросы с других сайтов; разрешены локальные адреса
и `PUBLIC_URL`. Одноразовые upload grants привязаны к владельцу и истекают.

## Ограничения и проверка

Сайт и сервер ориентированы на небольшую личную библиотеку: snapshot и часть
поиска вычисляются в памяти. Долгие операции и большие файлы вынесены в потоковые
процессы/архивы; копирование медиа не требует чтения файла целиком в память.
Подробности БД и запуска — в [dev-env](dev-env.md).

`auth.test.ts`, `library.test.ts`, `routes.test.ts` проверяют права, сессии,
отзыв токенов, API/MCP и Range. В живой проверке один сценарий через UI и MCP
должен давать тот же состав; чужой owner не читает и не меняет данные другого.
Изоляция внешнего запроса при откате транзакции закреплена тестом библиотеки.
`app-tokens.test.ts` проверяет токен приложения (подпись чужим ключом, `aud`, `azp`, `iss`, срок,
первый вход, приостановка, кэш доступа, `/mcp`, удалённые маршруты входа устройства) на стенде
`app-token-test-utils.ts` (ключи `jose`, подменённые discovery/JWKS/Kaname); `app-access.test.ts` —
личный доступ приложения ко всем браузерным проверкам.

## Kaname

KANAME_ENABLED=1 переключает API, файлы, MCP и worker на центральные назначения. Конфигурация дана в .env.example. Пароли, старые серверные сессии и старые личные токены в этом режиме закрыты. Новый личный MCP-токен создаётся в настройках после входа. Старт входа /api/auth/kaname/login, callback /api/auth/kaname/callback. Локальная SQLite-сессия содержит хэш случайного секрета. Перечень проверок и порядок подключения приведены в [задаче 10](../features/10-kaname/tech.md).

В /settings участник видит учёт использования и ссылку в Kaname. /admin открывает управление аккаунтами и заданиями Hibiki. Администратор может приостановить участника, а владелец также управляет администраторами. Методы модерации требуют актуального назначения и браузерной сессии. /internal/kaname/v1/usage/:subject использует отдельный ключ отчётов, показывает фактические учтённые медиа, архивы и загрузки замен, количество записей, плейлистов, заданий и дни активности.

Активность Kaname для одного пользователя записывается раз в минуту и при наступлении нового дня UTC. Каждый запрос файла проходит обычную проверку доступа. Виртуальные аудиопредставления используют её также для HEAD и Range. Частичная запись позиции плеера обращается только к выбранной записи для проверки длительности.

## Подключённые сервисы

Задача [31](../features/31-service-library-access/README.md). Сервисы экосистемы Kaname
(первый — Douga) читают медиатеку участника по `/internal/consumer/v1/*`; точная форма обмена —
[contract.md](../features/31-service-library-access/contract.md). Маршруты авторизуются сами
(`onRequest` сайта их не трогает, паритет их не учитывает): ключ сервиса
`Authorization: Bearer` сравнивается со всеми `CONSUMER_<ID>_TOKEN` через `timingSafeEqual`
(`consumers.ts`), затем `X-Kaname-Subject` → пользователь по `kanameIssuer+subject` и
`centralAccess` внутри `withCachedAccess` (60 с, как MCP); без Kaname subject — логин.
Ключ, равный любому `KANAME_*`, не принимается. JSON-ответы `cache-control: no-store`.
`capabilities` принимает запрос и без subject (проверка ключа и сети).

Файлы — `GET|HEAD …/files/:fileId[/stream/:index]?c&s&e&g` без заголовков: подпись
`base64url(HMAC-SHA256(ключ, c\ns\npath\ne))`, срок не больше 24 ч (+60 с на расхождение часов),
затем доступ участника и `MediaFile.ownerId`. Отдача — `sendMediaFile` (Range, HEAD, 416,
ETag = SHA-256 файла, без темпа, `private, no-store`); `stream/:index` — видео-только MP4
потока. Hibiki ссылки не хранит. Отметки использования и предупреждения — в
[media](media.md#использование-другими-сервисами).

