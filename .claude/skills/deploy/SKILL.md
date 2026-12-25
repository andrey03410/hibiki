---
name: deploy
description: Используй, когда нужно выложить hibiki на VPS после merge, проверить продовый релиз или откатить его на предыдущий коммит.
---

# Деплой hibiki

Перед выпуском из корня репозитория получи адрес VPS командой `host=$(gh variable get DEPLOY_HOST)`. Для SSH используй `root@${host}`, для проверки сайта — `https://${host}:8443/`.

Релиз определяется коммитом `main`, фактически запущенным на VPS. Workflow `production.yml` проверяет контейнер и публикует его в GHCR по полному SHA.

1. Сверь SHA с задачей `/feature` и проверь состояние workflow. Если `AUTO_DEPLOY` выключен, запусти `gh workflow run production.yml --ref main` и сверь SHA в запущенном `Production`.
2. Дождись результата job `deploy` через `gh run watch <id> --exit-status`. Успешный job `image` подтверждает только сборку. При сбое проверь статус запущенного образа до повторной попытки. Если контейнер `unhealthy` и в `docker logs` есть `ENOSPC`, на VPS закончилось место: выполни очистку из шага 4 и повтори выкладку.
3. Открой HTTPS на порту `8443` удалённого хоста из переменной `DEPLOY_HOST`. Проверь страницу после входа через Caddy, `/api/me` и состояние контейнера `hibiki-worker`. Зафиксируй SHA, ссылку на запуск и результат проверки.
4. После каждой успешной выкладки удали старые образы, они не нужны. Каждый образ приложения занимает 1–4 ГБ, а на общем VPS работают и другие проекты. Оставь образы запущенных контейнеров всех приложений и предыдущий проверенный образ hibiki для отката. Остальные образы `ghcr.io/andrey03410/*` удали через `docker rmi`, затем выполни `docker image prune -f`. При необходимости их можно снова получить из GHCR. Чужие образы, например caddy, postgres и keycloak, не трогай. Сравни `df -h /` и `docker system df` до и после очистки и запиши результат в отчёт деплоя. Пример:

   ```sh
   running=$(docker ps --format '{{.Image}}' | sort -u)
   keep=ghcr.io/andrey03410/hibiki:<предыдущий SHA>
   for img in $(docker images --format '{{.Repository}}:{{.Tag}}' | grep '^ghcr.io/andrey03410/'); do
     echo "$running" | grep -qx "$img" || [ "$img" = "$keep" ] || docker rmi "$img"
   done
   docker image prune -f
   ```
5. Для отката выбери предыдущий проверенный SHA и выполни `bash release.sh hibiki <sha>` из каталога развёртывания на VPS с доступом к GHCR. Сценарий сохраняет копию SQLite перед стартом. Если схема несовместима, отдельно проверь состояние базы перед восстановлением.

Рабочие env и ключи находятся на VPS и в GitHub Actions Secrets. Проверочные аккаунты и результаты с персональными данными находятся в `storage/verification/`.

## Caddy для Hibiki

При смене конфигурации сохраните резервную копию Caddyfile с ограниченным доступом.
В блоке Hibiki на порту 8443 применяется следующий фрагмент.

```caddyfile
@hibikiText not path /files/* /api/items/*/artwork /api/shared* /api/jobs/*/download
encode @hibikiText zstd gzip {
    match {
        header Content-Type application/json*
        header Content-Type application/javascript*
        header Content-Type text/javascript*
        header Content-Type text/css*
    }
}
```

Проверьте кандидат внутри контейнера Caddy через `caddy validate --config - --adapter caddyfile`.
Файл смонтирован отдельно. Сохраняйте его inode при записи, затем выполните
`caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile`.
При ошибке восстановите сохранённое содержимое и повторите reload. Через HTTPS
проверьте Content-Encoding у большой сводки и байты Range-ответа у медиа.


В том же блоке для точного пути `/mcp` задан свой обработчик. У загрузок по
одноразовой ссылке остаётся отдельный маршрут `/api/uploads/*`.

```caddyfile
handle /mcp {
    reverse_proxy hibiki:8790 {
        lb_try_duration 20s
        lb_try_interval 250ms
    }
}
```

Это даёт контейнеру время начать принимать соединения при смене образа.
Стандартное ограничение Caddy на повтор после установленного соединения
сохраняется. На изолированном прокси проверены оба случая с POST. При
запуске backend с задержкой он получил одно полное тело запроса. Если backend
принял тело и закрыл соединение, Caddy вернул ошибку клиенту после одной
попытки. [Документация Caddy о повторах](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy#load-balancing)

### Очередь отправки

В `compose.yaml` на сервере у сервиса `caddy` заданы обе настройки (задача 37):

```yaml
environment:
  GODEBUG: multipathtcp=0
sysctls:
  net.ipv4.tcp_notsent_lowat: 131072
```

Без них фоновая догрузка ставит в сокет до 4 МБ, и новый трек ждёт до секунды и дольше.
Go открывает слушатели с MPTCP, а на ядре 6.8 лимит на их соединения не действует, поэтому
нужны оба параметра. Проверка во время догрузки: `notsent` в выводе
`nsenter -t <pid caddy> -n ss -tin '( sport = :8443 )'` не превышает 131072.
Пересоздание — `docker compose --env-file images.env up -d --no-deps --pull never caddy`
под `.release.lock`; все сайты недоступны около 4 секунд.

## Сервисы-потребители и `/internal`

С задачи 31 Douga читает медиатеку по `http://hibiki:8790/internal/consumer/v1` с ключом `CONSUMER_DOUGA_TOKEN` (выдаёт `python3 /srv/kaname/link_sites.py douga hibiki`, переносит `enable-site.py hibiki --activate`). Снаружи маршруты `/internal/*` не нужны: в блоке Hibiki на порту 8443 (и в блоке Douga на 8444) закрой их перед `handle /mcp`.

```caddyfile
@internal path /internal/*
handle @internal {
    respond 404
}
```

Именно `handle`, а не голый `respond`: в блоке Hibiki есть общий `handle { import app_site … }`, а Caddy выполняет `respond` после всех `handle`, поэтому голый `respond` не сработал бы.

Kaname и Douga обращаются к `/internal/*` напрямую по сети `friends_default`, мимо Caddy. После выкладки проверь из контейнера Douga `GET http://hibiki:8790/internal/consumer/v1/capabilities` с ключом (200) и снаружи `https://<host>:8443/internal/consumer/v1/capabilities` (404).
