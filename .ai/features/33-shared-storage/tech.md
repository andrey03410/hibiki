# Технические решения

## Исходная система

- `apps/server/src/kaname.ts`: `reserve`, `reserveOutput`, `recheckStorage` сравнивают `mediaBytes + heldBytes` с `access.limits.storageBytes` внутри `lockStorage`.
- `apps/server/src/account-storage.ts`: ответ `/api/storage` и MCP `storage_usage` с `limitBytes`.
- `apps/web/src/StorageSettings.tsx`, `apps/web/src/KanameSettings.tsx`: отображение.

## Решения

### T01. Где проверяется общий лимит
- **Решение:** проверка остаётся в Hibiki. Kaname 06 отдаёт `limits.storageBytes` = общий лимит − занятое на остальных площадках. Журнал резервов, блокировка и транзакции не меняются. Hibiki продолжает работать и со старым Kaname.

### T02. Контракт
- `accessDto` принимает необязательный блок `storage { poolBytes, usedBytes, byService, unreported }`.
- `accountStorage` получает `Access` и отдаёт `sharedPoolBytes`: из `storage.poolBytes`, либо `limitBytes`, если блока нет.
- `otherSitesBytes` равен `usedBytes − byService.hibiki`. Собственное занятое место Hibiki считает сам.
- `buildMcp` получает `Access` вместо числа.
- `/api/kaname/account` пробрасывает `storage`.

### T03. Тексты
- `kaname_storage_quota` в `reserve`: «Недостаточно места в общем хранилище». Код ошибки не меняется, поэтому клиенты и YouTube-синхронизация продолжают его распознавать.

### T04. Временные резервы
- Отчёт для Kaname (`usage`) по-прежнему включает только постоянные байты. Временный резерв на соседних площадках не виден в пределах принятого окна неточности (P05 Kaname).

## Затронутые зоны

- [`.ai/map/media.md`](../../map/media.md) — правило квоты
- [`.ai/map/web.md`](../../map/web.md) — раздел «Хранилище»
