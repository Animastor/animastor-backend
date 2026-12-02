# stage172 — выкатка backend `deploy-09bf1c2` (паспорт = постоянная внешность)

Дата: 2026-12-02 (UTC), задание от 01.12. Полный отчёт: `reports/2026-12-01/release-01-12.md` (сервер).
Релиз: ветка `fix/passport-permanent-look` влита в main (`09bf1c2`) + пакеты `vbook-runtime` 0.8.0,
`ai-analysis` 0.3.2; этим же релизом выложены web (`bbeeb1b`), APK 0.3.9 (22) и docs (`5a4d7af`).

## Состав

| Репо | main | Влито |
|---|---|---|
| animastor-backend | `1a438a7` (approve `aadbfa4`, `APPROVED_COMMIT = 09bf1c2`) | `fix/passport-permanent-look` (`8f11206`, `5444a11`), merge `09bf1c2` |
| animastor-deploy | `9805b0d` | `release/backend-09bf1c2` (`a1179ed` — только строка `image:` backend) |
| animastor-web | `bbeeb1b` | `vbook-failed` |
| animastor-android | `9da42fb` | `vbook-failed` (0.3.9 / versionCode 22) |
| animastor-docs | `5a4d7af` | `vbook-failed` |
| animastor-site | `1f17bd7` | `version.json` 0.3.9 (`c3b65ae`) |

## Образ

- Тег `deploy-09bf1c2`, digest **`sha256:a0feb22728ad44f04f7da7b39d4303542512da8948045bb4944d16507263b5e3`**
  (собран CI по `09bf1c2b4ed39fcb4348910ec9b7a0f18cf11d0e`, digest прислан владельцем).
- Метка репозитория в образе: `org.opencontainers.image.revision = 09bf1c2b4ed39fcb4348910ec9b7a0f18cf11d0e`
  — совпадает с одобренным коммитом; `docker manifest inspect` по digest → ok.
- В контейнере: `@animastor/vbook-runtime` **0.8.0**, `@animastor/ai-analysis` **0.3.2**.
- Промпты: блок `## Passport = permanent look` есть в `/app/ai/rules/characters.md` (стр. 95),
  `appearance_search.md` (стр. 11), `imagined_passport.md` (стр. 33).

## Прод

- `git pull --ff-only` в `prod/`: `405e955 → 9805b0d` (fast-forward, менялась одна строка — пин образа);
  чужая незакоммиченная правка `prod/agents/AGENTS.md` не тронута.
- Бэкап PG: `/home/animastor/backups/pg-pre-deploy-09bf1c2-20261202T105404Z.dump`
  (178 967 B, 600, sha256 `19ecfb7c12ca63072f9a5fbd950c23b7ed061da8d39bf02f06978375d4432439`,
  `pg_restore --list` → 39 `TABLE DATA`).
- `agent_sessions` до рестарта: `failed 1`, `paused 2`, **running 0** — стоп-условие не сработало.
- `docker compose -p animastor --env-file .env up -d backend` 10:55:26–10:55:40Z; контейнер
  `animastor-backend` стартовал 2026-12-02T10:55:40Z, `Image` = digest выше, `RestartCount 0`.
- Лог старта: `[PG] PostgreSQL storage initialized`, `[ORCH-V2] enabled: migration applied`, `[STARTUP]
  Backend server running on port 3000`, `[WORKER-AUTH] mirror resync complete (0 active credentials)`,
  `[STARTUP-RESUME] No interrupted generation sessions`; строгий grep
  (`ERROR|FATAL|Unhandled|ReferenceError|TypeError|ECONNREFUSED|MODULE_NOT_FOUND`) → **0 строк**.

## Проверки

| Проверка | Команда | Результат |
|---|---|---|
| `/health` из контейнера | `node -e "fetch('http://127.0.0.1:3000/health')…"` | **200** `{"status":"ok","redis":"PONG","orch_v2":true}` |
| `/health` снаружи | `curl https://animastor.org/health` | **200**, тот же JSON |
| версии пакетов | `require('/app/node_modules/@animastor/…/package.json').version` | `0.8.0` / `0.3.2` |
| блоки правил | `grep -n "## Passport = permanent look" /app/ai/rules/*.md` | 3 файла (см. выше) |
| логи старта | см. выше | 0 ошибок |
| состояние compose | `docker compose -p animastor ps` | backend / postgres (healthy) / redis (healthy) / nginx / gpu-hub — Up |
| данные PG | `select count(*) from users, workspaces, agent_sessions` | `3 / 30 / 3` — как до рестарта |

## Отклонение от обычного хода (важно)

Команда запуска была `up -d backend` **без `--no-deps`**, поэтому compose, помимо backend, пересоздал и
его зависимости — `postgres` и `redis` (их config-hash разошёлся с текущим `.env`, изменённым 29.11;
в прошлых релизах это скрывалось флагом `--no-deps`). Последствия:

- кратковременная недоступность БД/кэша на время пересоздания (контейнеры стартовали 10:55:26Z,
  backend — 10:55:40Z): окно ≈ 15 с;
- потери данных нет: оба сервиса на именованных томах (`animastor_pg-data`, `animastor_redis-data`);
  в PG те же `3 / 30 / 3` строки, в Redis 14 ключей после старта, `pg` и `redis` — `(healthy)`;
- регрессий в поведении backend не видно (`/health`, старт, сессии).

`down`, `--force-recreate`, prune не выполнялись; nginx и gpu-hub не пересоздавались.

## Откат

```sh
# пин: revert a1179ed в work/ (animastor-deploy) → push → cd prod && git pull --ff-only
#   вернётся sha256:5b4801208e9928f679519fe12751548128302240bb2c4b0b486cf67906531f5b (deploy-679fbaa, 405e955)
cd /home/animastor/prod && docker compose -p animastor --env-file .env up -d --no-deps backend
# данные: бэкап backups/pg-pre-deploy-09bf1c2-20261202T105404Z.dump
```

Миграций схемы, требующих откатa, в релизе нет: изменения — промпты `ai/rules/*.md`, `passport_situational`
в `@animastor/vbook-runtime` (JSON-поле), новых колонок/таблиц нет.
