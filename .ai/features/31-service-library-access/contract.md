# Контракт `/internal/consumer/v1`

Единственный источник формы обмена Hibiki ↔ сервис (Douga 39). Изменения — только
согласованно в обеих задачах.

## Аутентификация

- Ключ сервиса `<id>` — значение `CONSUMER_<ID>_TOKEN` в Hibiki (у Douga — `HIBIKI_SERVICE_TOKEN`).
  Id сервиса — нижний регистр, `[a-z][a-z0-9-]*`, у Douga — `douga`.
- JSON-маршруты: `Authorization: Bearer <ключ>`, `X-Kaname-Subject: <subject>`.
  Kaname включён — subject Kaname; выключен — логин локального пользователя Hibiki.
- Файлы: подписанная ссылка (ниже), без заголовков.

Ошибки: `{error:{code, message, details?}}`.

| HTTP | code | Когда |
|---|---|---|
| 401 | `consumer_token` | нет или неверный ключ / подпись |
| 403 | `consumer_subject` | нет subject, пользователь не найден или заблокирован |
| 403 | `kaname_denied` | у участника нет назначения Hibiki |
| 503 | `kaname_unavailable` | Kaname недоступен |
| 410 | `consumer_link_expired` | срок подписи истёк |
| 404 | `file_not_found` / `item_not_found` / `playlist_not_found` | |
| 400 | `validation` | |

## Подписанная ссылка на файл

```
GET|HEAD /internal/consumer/v1/files/<fileId>?c=<id>&s=<subject>&e=<unix seconds>&g=<sig>
GET|HEAD /internal/consumer/v1/files/<fileId>/stream/<index>?c=…&s=…&e=…&g=…
```

- `sig = base64url(HMAC_SHA256(key = ключ (utf8), message = c + "\n" + s + "\n" + path + "\n" + e))`,
  `path` — путь без query, например `/internal/consumer/v1/files/abc/stream/0`.
  `s` в query кодируется `encodeURIComponent`, в сообщение подписи входит декодированное значение.
- `e` не раньше текущего времени и не дальше 24 ч вперёд (Hibiki допускает 60 с расхождения
  часов). Ссылка дальше 24 ч → 401 `consumer_token`. Подпись проверяется до срока: неверная
  подпись всегда 401, верная просроченная — 410.
- Ответ — как `/files/:id`: `accept-ranges: bytes`, 200/206/416, `etag: "<sha256>"`,
  `content-type` = mime файла; `/stream/<index>` — видео-только MP4 потока `index`
  (как у видеоряда). `cache-control: private, no-store`.
- `etag` у `/stream/<index>` — тот же `"<sha256 файла>"`. Нет файла у участника или файл без
  байтов (`missing/`) → 404 `file_not_found`; у файла нет видеопотока `index` → 404
  `visual_view_missing`. Участник проверяется так же, как в JSON (403 `consumer_subject`/`kaname_denied`).

## JSON

Все ответы `cache-control: no-store`. Префикс `/internal/consumer/v1`.

### Типы

```ts
type ConsumerFile = {
  sourceId: string; fileId: string; hash: string /* sha256 hex */; mime: string;
  kind: "audio" | "video"; bytes: number; duration: number | null; hasAudio: boolean | null;
  width?: number; height?: number; quality?: { label: string; class: string; format: string } | null;
};
type ConsumerVisual = {
  trackId: string; fileId: string; hash: string; streamIndex: number | null; revision: number;
  duration: number; width?: number; height?: number;
};
type ConsumerTag = { id: string; name: string; group: "source" | "artist" | "genre" | "mood" | "extra"; parentIds: string[] };
type ConsumerItem = {
  id: string; title: string; kind: "audio" | "video"; duration: number | null;
  performance: "unknown" | "ost" | "vocal"; voices: ("male" | "female")[]; favorite: boolean;
  tags: ConsumerTag[];           // активные теги записи
  sourcePath: string[];          // имена от корня до первого тега-источника записи, напр. ["Аниме","A-1 Pictures","ALDNOAH.ZERO"]
  artists: string[]; extras: string[];
  preferred: ConsumerFile | null; // основной собственный локальный файл
  files: ConsumerFile[];          // все собственные локальные файлы записи
  visual: ConsumerVisual | null;
  artworkPath: string | null;     // "/internal/consumer/v1/items/<id>/artwork" при наличии обложки
  playable: boolean;              // есть собственный файл
};
```

### Маршруты

| Метод и путь | Тело / query | Ответ |
|---|---|---|
| `GET capabilities` | — | `{consumer:{id,title}, tagGroups, filters: string[], limits:{search:200, items:200, uses:5000, refs:5000}, signedUrlMaxSeconds: 86400}` |
| `POST search` | `librarySearchSchema.partial()` + `tagId?`, `cursor?`, `limit?` (1–200, по умолчанию 50) | `{items: ConsumerItem[], nextCursor: string \| null}` |
| `POST items` | `{ids: string[1..200]}` | `{items: ConsumerItem[], missing: string[]}` (порядок как в `ids`) |
| `GET tags` | — | `{tags: ConsumerTag[]}` (без архивных) |
| `GET playlists` | — | `{playlists: {id,title,trackCount,manual}[]}` |
| `GET playlists/<id>/items` | `?offset=0&limit=50` (≤ 200) | `{playlist:{id,title}, items: ConsumerItem[], total, nextOffset: number \| null}` |
| `GET items/<id>/artwork` | `?size=thumb\|cover` | изображение, как `/api/items/:id/artwork` |
| `PUT projects/<projectId>/uses` | `{title, url, state: "draft"\|"published", uses: {itemId, fileId?, visualTrackId?}[≤5000]}` | `{stored: number, ignored: string[]}` |
| `DELETE projects/<projectId>/uses` | — | `{removed: number}` |
| `POST refs/check` | `{refs: {itemId, fileId?, visualTrackId?}[≤5000]}` | `{refs: RefState[]}` в том же порядке |

`projectId` — `[A-Za-z0-9_-]{1,128}`; `title` ≤ 200, `url` ≤ 2000 (http/https).

```ts
type RefState = {
  itemId: string; fileId?: string; visualTrackId?: string;
  status: "ok" | "replaced" | "missing";
  // missing: нет записи, или указанный fileId больше не существует у участника,
  //          или указанная visualTrackId больше не существует.
  // replaced: всё существует, но fileId ≠ preferred.fileId (если fileId задан без visualTrackId)
  //           или visualTrackId ≠ visual.trackId (если задан visualTrackId).
  item: ConsumerItem | null;
};
```

## Уточнения реализации (Hibiki, задача 31)

Записаны при реализации; форма ответов выше не менялась.

- `GET capabilities` принимает запрос без `X-Kaname-Subject` (проверка ключа и сети); если
  заголовок передан, участник проверяется как в остальных маршрутах.
  `filters` — имена полей тела `search` кроме `cursor` и `limit`.
- `ConsumerItem.files` — собственные локальные источники со статусом `available` и байтами на
  диске. `preferred` — файл основного источника записи; если основной — YouTube или его файла нет,
  лучший собственный файл по качеству звука; без файлов — `null`.
- `sourcePath` — цепочка до самого глубокого тега-источника записи, при нескольких родителях
  берётся первый (`parentIds[0]`).
- `artworkPath` задан, если у записи есть собственный аудиофайл. Обложка берётся из файла,
  как на сайте; если в файле её нет, маршрут отвечает 404 `artwork_not_found`.
- `ConsumerVisual.streamIndex = null` — дорожка хранится отдельным видео-только файлом: брать
  `files/<fileId>` без `/stream`. Число — поток внутри файла: `files/<fileId>/stream/<index>`.
- `GET playlists`: `trackCount` — число записей по правилам (свежий плейлист считается сразу);
  `null` только если правила не вычисляются.
- `PUT …/uses`: повторы `{itemId,fileId,visualTrackId}` схлопываются, `stored` — число
  сохранённых уникальных отметок; `ignored` — уникальные `itemId`, которых нет у участника.
  `fileId`/`visualTrackId` сохраняются как переданы (не проверяются). Пустой `uses` снимает проект
  (`{stored:0, ignored:[]}`). Тело до 4 МиБ.
- `DELETE …/uses` → `removed` — число снятых отметок (строк), не проектов.
- `POST refs/check`: `fileId` считается существующим, если это файл участника с байтами на диске.
  Ответ содержит только поля `RefState`; тело до 4 МиБ.
- Отметка дорожки (`visualTrackId`) удерживает её после смены видеоряда записи; после снятия
  отметки (новый `PUT` без неё, `DELETE`, удаление записи) Hibiki освобождает дорожку.

