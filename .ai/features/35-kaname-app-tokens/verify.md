# Проверка

Ветка `codex/35-kaname-app-tokens`, 21.12.2026. Автономный режим.

## QG (после последних правок кода, строго по порядку)

| Команда | Результат |
|---|---|
| `npm test` | 100 файлов, 822 теста — все зелёные, 323,5 с |
| `npm run build` | успешно (обычное предупреждение Vite о чанке > 500 kB) |
| `npx tsc --noEmit` | 0 ошибок |

Тесты сначала были красными: новый `app-tokens.test.ts` до реализации — 7 из 9 падали
(проходили только отказ `/mcp` и локальный режим, которые уже выполнялись), после — зелёные.

## Что покрыто тестами

- `app-tokens.test.ts` (10, стенд `app-token-test-utils.ts`: ключи RSA `jose`, подменённые
  discovery, JWKS и API доступа Kaname, случайные издатель и subject на тест):
  верный токен → владелец, `/api/offline/library` и личные маршруты открыты, `/api/tokens` — 403;
  discovery и JWKS — по одному запросу, доступ Kaname кэшируется; 401 `token_invalid` (+
  `WWW-Authenticate: Bearer error="invalid_token"`) для подписи чужим ключом (тот же и чужой
  `kid`), чужого `aud`, чужого `azp`, чужого `iss`, просроченного, ID-токена (`typ=ID`), без `sub`,
  испорченного JWT; `KANAME_APP_CLIENT_ID`; первый вход создаёт профиль как сайт, занятый логин →
  409 `kaname_binding_required`; нет назначения в Kaname → 403 без создания профиля, приостановка
  администратором Hibiki → 403; отзыв назначения действует после минуты кэша; `/mcp` с JWT
  отвечает так же, как на неизвестный токен (401, `-32001`); discovery недоступен → 503, затем
  восстанавливается; без Kaname JWT — неизвестный токен (401 `unauthorized`); маршруты
  `/api/auth/device*` → 404, `next` на них у входа Kaname → 400.
- `app-access.test.ts` (5, бывший `device-access.test.ts`): токен приложения проходит все браузерные
  проверки (страницы медиатеки, заметки, избранное, плейлисты, история, замены, YouTube-синхронизация,
  личные задания, файлы с Range и обложки), токен агента — нет; управление токенами — только браузер.
- Удалены тесты удалённого поведения: `device-auth.test.ts` (11), `device-login.test.ts` (2),
  тест входа устройства в `kaname.test.ts` (1). `parity.test.ts` — без исключения `device`.
- Миграция `20261221100000_remove_device_tokens` проверена на копии схемы: строка `device`
  удалена, строка `agent` осталась, у `ApiToken` нет `kind`/`lastUsedAt`; `prisma migrate diff`
  по `ApiToken` расхождений не показывает.

## Живые проверки агента

- Настоящий сервер (`tsx apps/server/src/main.ts`, :8811, временное хранилище, `KANAME_ENABLED=1`)
  и поддельные Keycloak/Kaname на :8812 по HTTP (скрипт
  `storage/verification/35-kaname-app-tokens/smoke.mjs`): первый вход по токену создал профиль
  (`/api/me` 200), `/api/offline/library` 200, `/api/notes` 200, `/api/tokens` 403
  `browser_session_required`; просроченный, чужой `aud`, чужой `azp`, чужой ключ → 401
  `token_invalid` с `WWW-Authenticate`; нет назначения → 403 `kaname_denied`; `/mcp` → 401 `-32001`;
  `/api/auth/device`, `/api/auth/device/token` → 404. Издатель: discovery 1, JWKS 1, доступ 2.
- Настройки сайта без «Устройств»: `scripts/mobile-audit.mjs` на `/settings` (локальный режим, :8811,
  аккаунт `hib35_check` в `storage/accounts`): 320, 360, 375, 390, 412, 430 px и альбом 844×390 —
  без выхода за край, мелких целей и сдвигов; десктоп 1440 и 1024 — меню из семи разделов.
  Снимки — `storage/verification/35-kaname-app-tokens/{mobile,desktop}`.

## Осталось для живой проверки

- Настоящий Keycloak: стенд Kaname + Keycloak с клиентом `ougi-app` и маппером аудитории `hibiki`,
  приложение Ougi на эмуляторах Android и iOS — вход, сервисы, музыка и офлайн по токену приложения,
  обновление токена по 401 `token_invalid`. Проверку проводит агент Ougi вместе с Ougi 02 после
  этой задачи.
- Выкладка (H04): Caddy на VPS пропускает `Authorization: Bearer ey…` к Hibiki (T05 Ougi 02);
  после выкладки старые токены устройств исчезают миграцией — приложению 01 нужно войти заново.
- Без Kaname (локальный режим) приложение не входит — так задумано контрактом (T03).
