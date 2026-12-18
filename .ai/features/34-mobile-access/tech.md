# Технические решения

Автономный режим: решения T01… приняты агентом ([бриф](brief.md#режим)), основа —
Ougi [tech.md T03/T04](https://github.com/andrey03410/ougi/tree/codex/01-hibiki-client/.ai/features/01-hibiki-client/tech.md).

## Исходная система

- `auth.ts`: `ApiToken` (хэш sha256, без срока, флаг `kaname`), `userByToken` для
  `hib_…`. В `app.ts` хук `onRequest` берёт владельца из `Authorization: Bearer` или
  cookie `hibiki_session`; при Kaname — `ownerAccess` (центральное назначение, приостановка)
  на каждый запрос. `/api/auth/*` публичны (владелец всё равно определяется).
- `mcp.ts`: `POST /mcp` принимает любой `ApiToken`.
- Kaname: `/api/auth/kaname/login?next=` — белый список `/`, `/admin`, `/settings`,
  `/share/<43>`; pending-вход в памяти, 5 мин, предел 5000.
- Сайт: форма входа `Auth` в `apps/web/src/main.tsx`, токены — раздел «ИИ-агент (MCP)»
  в `SettingsPage.tsx`.
- `consumer-library.ts: consumerItems` строит компактные карточки своих записей пакетно
  (задача 31): свои локальные файлы с хэшем, размером, MIME; видеоряд; заимствованные
  источники исключены, запись без своих файлов `playable=false`.
- Звуковое представление MP4 (`/files/:id/audio`): размер уже хранится в
  `MediaFile.audioViewBytes` (worker/импорт), `playbackFields` в `media-playback.ts`
  решает, годится ли сохранённое значение.
- `User.libraryRevision` растёт при изменениях медиатеки.

## Решения

### T01. Вид токена

- **Решение:** миграция `ApiToken.kind String @default("agent")` (`agent | device`) и
  `lastUsedAt DateTime?`. `AuthService.tokenOwner(secret)` возвращает владельца, id и
  вид токена; `lastUsedAt` обновляется не чаще раза в 10 минут (одна запись в БД на
  токен за окно — дёшево). `userByToken` остаётся для API и принимает оба вида.
  `/mcp` отвечает 403 (JSON-RPC `-32001`) на токен устройства. `GET /api/tokens` отдаёт
  `kind` и `lastUsedAt`; `POST /api/tokens` создаёт только `agent`.

### T02. Вход устройства

- Новый модуль `device-auth.ts`, маршруты под `/api/auth/device*`:
  - `GET /api/auth/device?challenge&state&name&redirect` — `challenge` 43–128 base64url,
    `state` 1–200 печатных символов, `name` до 100 (по умолчанию «Ougi»), `redirect`
    строго `ougi://auth` (по умолчанию он же). Запрос кладётся в память (5 мин, предел
    5000) под случайным id из 43 символов base64url, ответ — 302 на `/api/auth/device/<id>`.
  - `GET /api/auth/device/:id` — есть браузерная сессия → запрос удаляется, выдаётся
    одноразовый код (32 случайных байта, в памяти только sha256, 2 мин, предел 5000),
    ответ 302 на `ougi://auth?code&state` и маленькая HTML-страница со ссылкой
    (запасной путь, если браузер не перешёл по своей схеме). Нет сессии: Kaname →
    `/api/auth/kaname/login?next=/api/auth/device/<id>` (белый список `next` расширен
    regex `^/api/auth/device/[A-Za-z0-9_-]{43}$`); локально → `/?next=…`. Устаревший
    id → HTML-страница «начните вход в приложении заново», 400.
  - `POST /api/auth/device/token {code, verifier}` — код удаляется при любой попытке
    (одноразовый, перебор verifier бесполезен), проверяются срок и
    `base64url(sha256(verifier)) === challenge` (RFC 7636 S256); при Kaname — заново
    `ownerAccess`. Ответ `{ token, user: { id, login } }`; иначе 400 `invalid_grant`.
  - `POST /api/auth/device/logout` с Bearer токена устройства удаляет его; токен агента
    → 403, без токена → 401.
- Сайт: `device-login.ts` проверяет `?next=` тем же строгим regex; после входа/регистрации
  и при уже открытой сессии — `window.location.assign(next)`. При Kaname ссылка «Войти
  через Kaname» передаёт тот же `next`.
- Риск: без экрана согласия ссылку `/api/auth/device/<id>`, созданную злоумышленником,
  может открыть вошедший пользователь; код уйдёт в `ougi://auth` на его устройстве и
  пригодится злоумышленнику только с приложением, перехватывающим схему `ougi://` на
  том же телефоне. Принято (P02); экран согласия — возможная доработка.
- Kaname: Bearer токена устройства проходит тот же `ownerAccess` в `onRequest`, что и
  токен агента; при включении Kaname старые локальные токены закрыты (флаг `kaname`).

### T03. Снимок для скачивания

- `GET /api/offline/library` (любой вход: сессия, токен устройства или агента) →
  `{ revision, generatedAt, items }`. В одной транзакции: ревизия `libraryRevision`,
  id всех записей владельца (по `createdAt, id`), `consumerItems` (без дублирования
  логики), затем один пакетный запрос `MediaFile` по fileId для звукового представления.
- `OfflineItem` = `ConsumerItem`, где `artworkPath` — маршрут сайта
  `/api/items/<id>/artwork?size=cover`, а у каждого файла (и `preferred`) добавлены
  `url: "/files/<fileId>"` и `audio`:
  `{ url: "/files/<fileId>/audio", mime: "audio/mp4", bytes }` для видео MP4 со звуком;
  `bytes` — сохранённый размер, `null`, если файл ещё не осмотрен (маршрут построит
  представление по запросу); `audio: null`, если звука нет или осмотр не нашёл дорожку.
  Для аудиофайлов `audio: null` — скачивается сам файл (качество без потерь, правило AGENTS).
- Время на 3000 записей измеряется тестом и записывается в verify.md.

### T04. Паритет

- Новые исключения `parity.ts`: `device` (вход и выход приложения) и `offline`
  (дословная причина владельца). `capabilities.parity` перечисляет их агенту.

## Мобильная раскладка

Новая вкладка «Устройства» в `SettingsPage.tsx` переиспользует `settings-card` и
`token-list`, которые уже адаптированы под телефон (`design-mobile.css`). Проверка —
`scripts/mobile-audit.mjs` на `/settings?section=devices` и ручной просмотр 320–430 px;
десктоп — снимок раздела «ИИ-агент» не изменился.

## Затронутые зоны

- [`.ai/map/architecture.md`](../../map/architecture.md) — токены устройств, вход приложения, снимок.
- [`.ai/map/mcp.md`](../../map/mcp.md) — токен устройства не принимается, новые исключения паритета.
- [`.ai/map/web.md`](../../map/web.md) — раздел «Устройства», `next` формы входа.
