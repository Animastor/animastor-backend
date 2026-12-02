# stage173 — выкатка backend `deploy-1b0bc13` (GET /book/:id no-store)

Дата: 2026-12-02 (UTC). Полный отчёт: `reports/2026-12-02/book-structure-refresh-deploy.md` (сервер),
разработка — `reports/2026-12-02/book-structure-refresh.md`.
Релиз: ветка `fix/book-structure-refresh` влита в main (`1b0bc13`). Этим же релизом выложены web
(`876702d`) и docs (`1e9c3e0`).

## Состав

| Репо | main | Влито |
|---|---|---|
| animastor-backend | `137c241` (approve `8fad334`, `APPROVED_COMMIT = 1b0bc13`) | `fix/book-structure-refresh` (`efe7245`), merge `1b0bc13` |
| animastor-deploy | `36d63fe` | `release/backend-1b0bc13` (`594c8b1` — только строка `image:` backend) |
| animastor-web | `876702d` | `fix/book-structure-refresh` (`3b3f7c8`) |
| animastor-docs | `1e9c3e0` | `fix/book-structure-refresh` (`6bb28c8`) |

## Образ

- Тег `deploy-1b0bc13`, digest **`sha256:92010de4aa86ba7b6728f547449f5ba2f4d4d1e1a3145e6cbb3eeb5f2111a397`**
  (собран CI по `1b0bc135c4f516b2b09bda37471fc9469e70855c`, digest прислан владельцем).
- `org.opencontainers.image.revision = 1b0bc135c4f516b2b09bda37471fc9469e70855c`; тег `deploy-1b0bc13` →
  тот же digest (`docker buildx imagetools inspect`).
- В образе `/app/src/middleware/no-store.js:23` — `/^\/book\/[^/]+\/?$/`.
- Изменение `backend/src` относительно `09bf1c2`: только `middleware/no-store.js`. Миграций нет.

## Прод

- `agent_sessions` до рестарта: `paused 1`, **running 0**; ключей `*bootstrap*` в Redis нет.
- Бэкап PG: `/home/animastor/backups/release-1b0bc13-20261202T145008Z/animastor-pg.dump`
  (159 779 B, 600, sha256 `96e59fd8493f1afc8594dc7a979f313a068ed4a0bb0d0cd21aac5cae3b317aa1`,
  `pg_restore --list` → 39 `TABLE DATA`).
- `prod/`: `git pull --ff-only` `36de629 → 36d63fe` (одна строка — пин образа).
- `docker compose -p animastor --env-file .env up -d --no-deps backend` 14:50:31–14:50:33Z; пересоздан
  только `animastor-backend` (старт 14:50:32Z, `Image` = digest выше, `RestartCount 0`); `animastor-pg`,
  `animastor-redis` — `Up 4 hours (healthy)`, не тронуты; proxy и gpu-hub не тронуты.
- Лог старта: `[PG] PostgreSQL storage initialized`, `[ORCH-V2] enabled`, `[STARTUP] Backend server running
  on port 3000`, `[STARTUP-RESUME] No interrupted generation sessions`, `[WORKER-AUTH] mirror resync
  complete`. Первые 5 минут (14:50:30–14:55:45Z, 113 строк), строгий grep
  (`ERROR|FATAL|Unhandled|ReferenceError|TypeError|ECONNREFUSED|MODULE_NOT_FOUND|Failed`) → **0 строк**.
  Строки `[PG] Added …` — идемпотентные `ADD COLUMN IF NOT EXISTS`, печатаются при каждом старте.

## Проверки

| Проверка | Команда | Результат |
|---|---|---|
| health | `curl https://animastor.org/health` | **200** `{"status":"ok","redis":"PONG","orch_v2":true}` |
| структура книги | `curl -sS -D - -o /dev/null https://app.animastor.org/api/v1/book/ba_0000000000000` | 401, `cache-control: no-store`, `pragma: no-cache`, **без `etag`** |
| медиа | то же для `/book/ba_0000000000000/{cover,audio,download}` | 401, `etag: W/"…"`, **без** `cache-control` — кэширование как раньше |
| опрос | `/book/ba_0000000000000/status` | `no-store`, как раньше |
| данные PG | `select count(*) from users, workspaces, books, agent_sessions` | `3 / 30 / 3 / 1` |

Middleware `no-store` смонтирован до авторизации (`backend.cjs:178` < `:185`) и смотрит только на путь, поэтому
заголовки для существующей книги такие же. Под пользователями не входили, книги и данные не трогали.

## Откат

```sh
# пин: revert 594c8b1 в work/ (animastor-deploy) → push → cd prod && git pull --ff-only
#   вернётся sha256:a0feb22728ad44f04f7da7b39d4303542512da8948045bb4944d16507263b5e3 (deploy-09bf1c2, 36de629)
cd /home/animastor/prod && docker compose -p animastor --env-file .env up -d --no-deps backend
# данные: бэкап backups/release-1b0bc13-20261202T145008Z/animastor-pg.dump (миграций в релизе нет)
```
