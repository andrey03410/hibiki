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
  `kind` и `lastUsedAt`; `POST /api/tokens` создаёт только `agent`; все `/api/tokens` —
  только сессия браузера (раньше их принимал и Bearer агента).

### T02. Вход устройства

- Новый модуль `device-auth.ts`, маршруты под `/api/auth/device*` (формы — [contract.md](contract.md)):
  - `GET /api/auth/device?challenge&state&name&redirect` — `challenge` 43–128 base64url,
    `state` 1–200 печатных символов, `name` до 100 (по умолчанию «Ougi»), `redirect`
    строго `ougi://auth` (по умолчанию он же). Запрос кладётся в память (5 мин, предел
    5000) под случайным id из 43 символов base64url, ответ — 302 на `/api/auth/device/<id>`.
  - `GET /api/auth/device/:id` — есть браузерная сессия → страница согласия (P02) с формой
    `POST` на тот же адрес. Нет сессии: Kaname → `/api/auth/kaname/login?next=/api/auth/device/<id>`
    (белый список `next` расширен regex `^/api/auth/device/[A-Za-z0-9_-]{43}$`); локально →
    `/?next=…`. Устаревший id → HTML «начните вход в приложении заново», 400.
  - `POST /api/auth/device/:id` — только сессия браузера (Origin проверяет `onRequest`,
    cookie `SameSite=Lax`), одноразовый код (32 случайных байта, в памяти только sha256,
    2 мин, до 5 на запрос), ответ 303 на `ougi://auth?code&state`. Запрос живёт до обмена:
    если браузер не открыл приложение, «Разрешить» нажимается снова.
    Страница отдаёт `Referrer-Policy: same-origin`: с `no-referrer` Chrome шлёт форму с
    `Origin: null`, и проверка Origin её отвергает (найдено в живой проверке). CSP
    `form-action 'self' ougi:` — Chrome применяет его и к переадресации после формы.
  - `POST /api/auth/device/token {code, verifier}` — код удаляется при любой попытке
    (одноразовый, перебор verifier бесполезен), проверяются срок и
    `base64url(sha256(verifier)) === challenge` (RFC 7636 S256); удачный обмен закрывает
    запрос и все его коды; при Kaname — заново `ownerAccess`. Ответ `{ token, user: { id, login } }`;
    иначе 400 `invalid_grant`.
  - `POST /api/auth/device/logout` с Bearer токена устройства удаляет его; токен агента
    → 403, без токена → 401.
- Сайт: `device-login.ts` проверяет `?next=` тем же строгим regex; после входа/регистрации
  и при уже открытой сессии — `window.location.assign(next)`. При Kaname ссылка «Войти
  через Kaname» передаёт тот же `next`.
- Kaname: Bearer токена устройства проходит тот же `ownerAccess` в `onRequest`, что и
  токен агента; при включении Kaname старые локальные токены закрыты (флаг `kaname`).
- Ограничение: предел 5000 ожидающих входов общий (как у входа Kaname); ограничения по
  IP нет — за обратным прокси все запросы приходят с одного адреса (`trustProxy` не включён).

### T03. Снимок для скачивания

- `GET /api/offline/library` (сессия, токен устройства или агента) →
  `{ revision, generatedAt, items }`. Сначала ревизия `libraryRevision` и id всех записей
  владельца (по `createdAt, id`), затем пакеты по 500 id — каждый своей короткой транзакцией:
  `consumerItems` (без дублирования логики) и один запрос `MediaFile` для звукового
  представления. Общая связь SQLite не занята на всё время сборки; изменение во время
  сборки даст новую ревизию при следующей синхронизации. Предел 500 — как в остальных
  `IN`-списках проекта: драйвер SQLite отвергает больше (P2029, проверено тестом на 3000).
- `OfflineItem` = `ConsumerItem`, где `artworkPath` — маршрут сайта
  `/api/items/<id>/artwork?size=cover`, а у каждого файла (и `preferred`) добавлены
  `url: "/files/<fileId>"` и `audio`:
  `{ url: "/files/<fileId>/audio", mime: "audio/mp4", bytes }` для видео MP4 со звуком;
  `bytes` — сохранённый размер, `null`, если файл ещё не осмотрен (маршрут построит
  представление по запросу); `audio: null`, если звука нет или осмотр не нашёл дорожку.
  Для аудиофайлов `audio: null` — скачивается сам файл (качество без потерь, правило AGENTS).
- Время на 3000 записей измеряется тестом и записывается в verify.md.

### T04. Паритет

- Новые исключения `parity.ts`: `device` (вход, согласие и выход приложения) и `offline`
  (дословная причина владельца). `capabilities.parity` перечисляет их агенту. Новых действий
  сайта задача не добавляет: приложение пользуется теми же маршрутами, что и сайт.

### T05. Токен устройства — личный доступ владельца

- Требование оркестратора (В1 «полный порт всех возможностей сайта»): приложение — личное
  устройство владельца. `onRequest` запоминает вид токена (`request.tokenKind`), модуль
  `request-access.ts` даёт одну проверку: `personalAccess`/`personalOwner` — сессия браузера
  или токен `device`; `browserSession`/`browserOnlyOwner` — только браузер.
- `personalOwner` заменил прежние браузерные проверки: `browserOwner` (заметки, избранное,
  `/api/library/overview|page|items|section-covers|ids`, плейлисты `/:id`, `detail`, `rows`,
  `exclusions`, `playback`, `preview` с `cards`, классификация, `PUT /api/settings`
  `agentPrivateBackups`), `browserAccess` (личные задания и импорт, экспорт, правила по
  истории, `/api/library`), история (`history.ts`), замены (`replacement.ts`), YouTube-
  синхронизация (`youtube-sync.ts`). Токен агента ведёт себя как раньше (403 или скрытые
  личные задания).
- Только браузер (записанные исключения): `/api/tokens` (выпуск, список, отзыв — токен не
  выпускает токены, иначе токен устройства получил бы MCP), согласие устройства
  `/api/auth/device/:id`, вход/выход/регистрация сайта, модерация Kaname `/api/kaname/admin*`.
- `/files/*`, `/files/*/audio`, обложки и видеоряд принимают любой токен владельца (как раньше).

## Мобильная раскладка

Новая вкладка «Устройства» в `SettingsPage.tsx` переиспользует `settings-card` и
`token-list`, которые уже адаптированы под телефон (`design-mobile.css`). Проверка —
`scripts/mobile-audit.mjs` на `/settings?section=devices`, `/settings?section=agent`, экран
согласия `/api/auth/device/<id>` (своя страница сервера, 16 px, кнопка 48 px) и экран
перехода `/?next=…`; ручной просмотр 320–430 px; десктоп — `png-diff` разделов настроек
против main (меняется только левое меню: новый пункт).

## Затронутые зоны

- [`.ai/map/architecture.md`](../../map/architecture.md) — токены устройств, вход приложения, снимок.
- [`.ai/map/mcp.md`](../../map/mcp.md) — токен устройства не принимается, новые исключения паритета.
- [`.ai/map/web.md`](../../map/web.md) — раздел «Устройства», `next` формы входа.
- `AGENTS.md` — строка задачи.
