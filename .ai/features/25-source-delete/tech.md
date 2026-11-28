# Технические решения

## Исходная система

- `Source` (`provider`, `status`, `reason`, `fileId`) каскадно удаляется с `Item`;
  `MediaFile` связан через `onDelete: Restrict` и при удалении записи остаётся.
- [`visuals.ts`](../../../apps/server/src/visuals.ts) `cleanupPreviousVisual` — единственный
  путь освобождения файла: удаляет `MediaFile` без ссылок и создаёт резерв `KanameStorage`
  с `writer: "abandoned"` и `workPaths`; `recoverWriters` стирает файл и резерв.
- Квота = сумма `MediaFile.bytes` (кроме `missing/`) + резервы
  ([`kaname.ts`](../../../apps/server/src/kaname.ts)).
- Неподдерживаемый оригинал — `status: "unavailable"`, `reason: "unsupported_codec"`,
  копия хранит `originFileId` (задача 24).
- Изменения `Source`/`MediaFile` триггерами повышают `User.libraryRevision`.
- Общие ссылки читают источники записи владельца живьём; других ссылок на `Source.id`,
  кроме `Item.preferredSourceId` и `ItemVisual.soundSourceId`, в схеме нет.

## Решения

### T01. Освобождение файлов

- **Решение:** новый модуль `file-retirement.ts`, `retireUnusedFiles(tx, ownerId, fileIds)` —
  выносит логику из `cleanupPreviousVisual` и возвращает `{bytes, hashes}`. Его используют
  видеоряд, удаление источника и удаление записи. Перед решением вызывается `lockStorage`.

### T02. Удаление источников

- **Решение:** `deleteSources(db, root, ownerId, pairs)` в `source-removal.ts`: одна транзакция,
  проверки P01–P02 по каждой паре с учётом уже удалённых в этом вызове, переназначение
  основного (P03), удаление `Source`, `retireUnusedFiles`. После транзакции —
  `recoverWriters` и `removeUnusedArtwork`. Возвращает `{deleted, freedBytes, items}`.

### T03. API, MCP, сайт

- **Решение:** `DELETE /api/items/:id/sources/:sourceId` → `{deleted, freedBytes, item}`;
  MCP `media_delete_sources` (`confirm: true`, до 500 пар). В карточке записи кнопка
  «Удалить файл» у своего локального источника, подтверждение через `window.confirm`
  с размером, затем обновление записи.

### T04. Удаление записи

- **Решение:** `deleteItem` собирает `fileId` источников до удаления и после каскада
  вызывает `retireUnusedFiles` в той же транзакции.

## Затронутые зоны

- [`.ai/map/media.md`](../../map/media.md), [`.ai/map/mcp.md`](../../map/mcp.md),
  [`.ai/map/web.md`](../../map/web.md).

## Живые проверки

- Стенд: запись с MP3 и FLAC → удаление MP3 через сайт (браузер) и MCP-клиент; файл исчез
  с диска, квота уменьшилась, теги и плейлист на месте; защиты возвращают 409.
- Прод: удаление прежних файлов Morgana через `media_delete_sources`-эквивалент сервиса.
