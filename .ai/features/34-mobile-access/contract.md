# Контракт Hibiki ↔ Ougi (задача 34)

Все пути относительно адреса Hibiki (локально `http://localhost:8790`, эмулятор Android —
`http://10.0.2.2:8790`). JSON-ошибки: `{ "error": { "code": "…", "message": "…" } }`.
Типы снимка — `offlineLibrarySchema` в `packages/contracts/src/index.ts`.

## Вход устройства (PKCE S256)

Приложение создаёт `verifier` (43–128 символов `[A-Za-z0-9._~-]`), `challenge =
base64url(sha256(verifier))` без `=`, случайный `state` и открывает в системном браузере:

```
GET /api/auth/device?challenge=<43–128 base64url>&state=<1–200 печатных ASCII>&name=<до 100 символов>&redirect=ougi://auth
```

- `redirect` необязателен, но если задан — строго `ougi://auth`; иначе 400 (HTML).
- `name` — название устройства в настройках сайта; по умолчанию «Ougi».
- Ответ: `302 Location: /api/auth/device/<id>` (id — 43 символа base64url, живёт 5 минут
  до обмена кода; предел 5000 одновременных запросов → 429).

`GET /api/auth/device/<id>`:

- нет сессии браузера → `302 /?next=%2Fapi%2Fauth%2Fdevice%2F<id>` (форма входа сайта,
  после входа или регистрации сайт сам переходит обратно) или при Kaname →
  `302 /api/auth/kaname/login?next=…` (callback возвращает сюда же);
- есть сессия → `200` HTML-страница согласия «Войти в Ougi?» с названием устройства,
  логином и кнопкой «Разрешить» (форма `POST` на тот же адрес);
- устаревший или неизвестный id → `400` HTML «Вход устарел».

`POST /api/auth/device/<id>` (кнопка «Разрешить», только сессия браузера того же сайта;
чужой `Origin` → 403) → `303 Location: ougi://auth?code=<43 символа>&state=<state>`.
Если браузер не открыл приложение, страница согласия остаётся — повторное «Разрешить» выдаёт
новый код (до 5 на запрос), коды живут 2 минуты.

Обмен кода:

```
POST /api/auth/device/token
Content-Type: application/json

{ "code": "<code>", "verifier": "<verifier>" }
```

```json
200 { "token": "hib_…", "user": { "id": "983c7b07-…", "login": "ougi-test" } }
400 { "error": { "code": "invalid_grant", "message": "Код входа неверен или устарел. Начните вход в приложении заново." } }
```

Код одноразовый: любая попытка (верная или нет) его гасит; удачный обмен закрывает и
остальные коды этого запроса. При Kaname доступ проверяется ещё раз: приостановленный
участник получает `403 kaname_denied`, недоступный Kaname — `503 kaname_unavailable`.

Выход:

```
POST /api/auth/device/logout
Authorization: Bearer hib_…   (токен устройства)
→ 200 { "ok": true }; без токена — 401; токен агента — 403 device_token_required
```

## Токен устройства

- `Authorization: Bearer hib_…` на `/api/*` и `/files/*` — тот же владелец, что и сессия сайта:
  все браузерные проверки (страницы медиатеки, плейлисты, заметки, история, замены, YouTube-
  синхронизация, личные задания и импорт) проходят. Исключения — только управление входом:
  `/api/tokens` (выпуск/отзыв), согласие устройства, `/api/auth/*` сайта и модерация Kaname
  `/api/kaname/admin*` — 403.
- `POST /mcp` → 403 (MCP только по токену агента).
- Срока нет; отзыв — «Настройки → Устройства» на сайте или `logout`. После отзыва — 401.
  При Kaname приостановка участника → 403 `kaname_denied` на каждом запросе.

## Снимок медиатеки

```
GET /api/offline/library
Authorization: Bearer hib_…
→ 200, Cache-Control: private, no-store
```

```json
{
  "revision": "20",
  "generatedAt": "2026-12-18T15:24:48.273Z",
  "items": [
    {
      "id": "cab9ad57-…", "title": "clip", "kind": "video", "duration": 4.02,
      "performance": "unknown", "voices": [], "favorite": false,
      "tags": [], "sourcePath": [], "artists": [], "extras": [],
      "preferred": { "…": "тот же объект, что files[0]" },
      "files": [{
        "sourceId": "ed4d7177-…", "fileId": "33989c44-…", "hash": "62be30…(sha256)",
        "mime": "video/mp4", "kind": "video", "bytes": 210209, "duration": 4.02, "hasAudio": true,
        "width": 320, "height": 240, "quality": { "label": "AAC 129", "class": "lossy", "format": "aac" },
        "url": "/files/33989c44-…",
        "audio": { "url": "/files/33989c44-…/audio", "mime": "audio/mp4", "bytes": 67902 }
      }],
      "visual": null,
      "artworkPath": null,
      "playable": true
    },
    {
      "id": "ec688413-…", "title": "tone", "kind": "audio",
      "files": [{ "fileId": "2570b7cf-…", "mime": "audio/flac", "kind": "audio", "bytes": 68730,
        "quality": { "label": "FLAC 16/44.1", "class": "lossless", "format": "flac" },
        "url": "/files/2570b7cf-…", "audio": null, "…": "…" }],
      "artworkPath": "/api/items/ec688413-…/artwork?size=cover",
      "playable": true
    }
  ]
}
```

- `items` — все свои записи владельца по времени добавления. Записи, сохранённые из чужих
  ссылок, без своих файлов: `files: []`, `preferred: null`, `artworkPath: null`, `playable: false`.
- `files[].url` — исходный файл (HEAD и Range поддерживаются, `content-length` = `bytes`).
- `files[].audio` — звук видео MP4 без картинки и без перекодирования (Range). `bytes: null`,
  если файл ещё не осмотрен (размер станет известен по `content-length`); `audio: null` у
  аудиофайлов и у видео без звуковой дорожки.
- `artworkPath` — обложка из файла (JPEG/PNG/WebP, до 640 px). Может ответить 404, если в
  файле нет встроенной обложки.
- `visual` — видеоряд песни (`/api/items/<id>/visual/<revision>`, как на сайте).
- `revision` — `User.libraryRevision`, прочитана до сборки снимка: изменения, сделанные во
  время сборки, дадут более новую ревизию при следующей синхронизации. Ревизия растёт при
  изменениях медиатеки; размеры звукового представления, досчитанные фоном, её не меняют.
- Время на 3000 записей — около 130–150 мс на сервере, ~3,5 МБ JSON без сжатия (verify.md).
