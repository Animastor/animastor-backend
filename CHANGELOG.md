# Changelog

## 2026-12-19 — `@animastor/player` 0.5.2: ручные тайминги доходят до плеера (ветка `fix/player-manual-timings`)

Разбор `reports/2026-12-19/apk-0.8.15-and-manual-timings.md`.

- `PUT /timings`: все юниты сцены по порядку книги, каждый ≥ 200 мс, без перекрытий; неверный ввод → 400 без записи, нет
  аудио → 409. `/playback-queue`: `?v=` сторибоарда с токеном таймингов (`iu-repo.getSceneTimingTokens`). См. CHANGELOG пакета.
- Тесты: `packages/animastor-player/test/manual-timings.test.js` (sc-42f603b3: а, б, в), `scene-timings.test.js` — «дотянуто до
  конца» теперь отказ.

## 2026-12-19 — версия таймингов сцены для `?v=` сторибоарда; ручные тайминги и новая озвучка (ветка `fix/manual-timings-host`)

Разбор `reports/2026-12-19/apk-0.8.15-and-manual-timings.md`; `animastor-docs` `05-frontend/PLAYER_STATE.md` «Тайминги юнитов».

- `iu-repo.getSceneTimingTokens(buildId, bookId)`: одним запросом на книгу — `"<chapter>/<scene>"` → 12 hex md5 по строкам
  `(unit_id, start_ms, end_ms)`. Читает `@animastor/player` ≥ 0.5.2 для `?v=` сторибоарда в `/playback-queue`: ручная правка
  `PUT /timings` теперь даёт новый URL, и плееры перечитывают сторибоард.
- Тест `orch-v2-video.test.js` «ручные тайминги → новая озвучка»: приёмка нового аудио перезаписывает ручные тайминги своими,
  токен меняется на каждую запись. Код приёмки не менялся: `writeUnitTimings` и раньше писал все юниты сцены.

## 2026-12-19 — `@animastor/player` 0.5.1: одни тайминги юнитов у редактора и плеера (ветка `fix/player-timings-one-source`)

Разбор `reports/2026-12-19/player-subtitles-out-of-sync.md`; `animastor-docs` `05-frontend/PLAYER_STATE.md` «Тайминги юнитов»,
`architecture/VBOOK_V5_API.md`.

- `GET /scene/…/storyboard` (плеер) и `GET /scene/…/timings` (редактор) считают границы одной функцией `sceneTimings`: строки
  `image_units` — только если они есть с `end_ms > start_ms` у **всех** юнитов, иначе доли текста от длительности сцены (как
  `/timings` и раньше). Раньше `/storyboard` брал строки частично и отдавал `start_ms: null`. Новое поле `timing_mode`
  (`measured` | `proportional`). Строки на проде не переписываются: sc-42f603b3 читается по долям текста, как в редакторе.
- Тесты: `packages/animastor-player/test/storyboard-timings-parity.test.js` (строки прода sc-42f603b3 и строки новой приёмки),
  `orch-v2-video.test.js` «чанк на два IU» проверяет `timing_mode`.
- Backend на `@animastor/player` `^0.5.1` из реестра (lock: `integrity sha512-EtMW7LUC…`; тарбол `src/`, `package.json`,
  `CHANGELOG.md`, `README.md`, `LICENSE` побайтно равны `packages/animastor-player` на `fd4a8a96`).

## 2026-12-19 — тайминги юнитов: чанк повествования на несколько юнитов (ветка `fix/unit-timings-segments`)

Разбор `reports/2026-12-19/player-subtitles-out-of-sync.md`; `animastor-docs` `05-frontend/PLAYER_STATE.md` «Тайминги юнитов»,
`architecture/VBOOK_V5_API.md`. Пролог «За пределами алгоритмов», sc-42f603b3: чанк 0001 читает юниты 1–3, а приёмка отдала все
17,904 с юниту 1, юнитам 2 и 3 — нулевую ширину; плеер показывал юнит 3 с начала сцены.

- `audio/segments.js` `assignNarrationUnitIds`: у сегмента повествования `unit_spans` = `[{unit_id, chars}]`, все юниты, которые
  он читает, и сколько символов каждого (`unit_id` — как было, юнит в начале сегмента).
- `orchestration-v2/audio-ports.js`: `unit_spans` идут в `part_meta` чанка и в `chunk_records` merge. `scene_hash` (только
  `workflow_json`) не меняется: готовое аудио не устаревает.
- `orchestration-v2/iu-timings.js` `computeUnitTimings`: запись с `unit_spans` делит длительность чанка между юнитами по символам;
  границы округляются от накопленной суммы (без дрейфа). Запись без `unit_spans` (чанки, принятые раньше) — как было.
- Видео: второй и следующие юниты такого чанка больше не нулевой ширины и входят в группу видео (раньше — «нули на BA»,
  `architecture/ORCHESTRATION_V2.md` §13 п.11 п.5). Юнит без своего аудио (нет в `full_text`) — по-прежнему 0 и без видео.
- Записанные до выкатки `image_units` не пересчитываются; их читает `@animastor/player` 0.5.1 (отдельная ветка
  `fix/player-timings-one-source`, после публикации пакета).
- Тесты: `tests/iu-timings-unit-spans.test.js` (4 юнита sc-42f603b3); `orch-v2-video.test.js` — новый «чанк на два IU» (доли по
  символам, `/storyboard` = `/timings` = `image_units`, группа видео из обоих IU), в прежнем тесте второй IU теперь без аудио.

## 2026-12-19 — тест: ручное закрепление голоса поверх auto (ветка `test/voice-pin-applied`)

Разбор `reports/2026-12-19/voice-pin-not-applied.md`; `animastor-docs` `architecture/AUTO_VOICE_REFERENCE.md` §0.2a. Код не менялся:
по `gen_jobs` прода обе генерации после закрепления ушли с закреплённым референсом (причина — web-плеер, `@animastor/web-player` 0.3.1).

- `orch-v2-integration.test.js` «ручное закрепление поверх auto (narrator | anna)»: auto → «Открепить» → кандидат → закрепление
  человеком → `…/affected` = 1; «Перегенерировать» и новая сцена — `input_files` и `LoadAudio` с `sha256` закреплённого, без
  auto; `scene_hash` новый; поздний `pinAuto` → `pinned_by_person`.

## 2026-12-18 — реф A: подошвы у края — `review` (ветка `fix/image-refs-feet`)

Решение владельца по `reports/2026-12-18/image-refs-auto-live.md` §2; отчёт — `reports/2026-12-18/image-refs-feet.md`;
`animastor-docs` `architecture/IMAGE_REFERENCES.md` §3.5, §5.3, `05-frontend/HERO_CARD.md` §6.

- `outfitCandidateVerdict`: `feet_cut` — единственная проблема и сходство посчитано → `review`, предупреждение `feet_near_edge`,
  `score` = 100 · сходство; закрепляется кодом, как любой `review`. Без сходства, без лица, два лица, пустой кадр — `retry_needed`.
- `GET …/looks/:lookId/image-refs`, `…/image-refs/candidates`: `check_feet` у кандидата A; у `outfit` — закреплён ли такой кандидат.
- Узел-двойник (`facecheck.candidate_verdict`) не менялся — хвост. Кандидаты, принятые до выкатки, не пересчитываются.

## 2026-12-18 — референсы картинок автоматически во всех книгах (`feat/image-refs-auto`)

Решение владельца 18.12.2026: Р1 и Р4 `animastor-docs` `architecture/IMAGE_REFERENCES.md` изменены (§2, §5, §8.1, §9.10); отчёт —
`reports/2026-12-18/image-refs-auto.md`.

- Переключателя профиля нет: путь книги — фактический (`src/image/image-path.js`). `reference`, если в линиях книги есть
  зарегистрированный воркер, хоть раз сообщивший профиль `image/qwen-image-edit` (в т. ч. офлайн — задачи его ждут); иначе
  `passport` с причиной `no_reference_worker`. `PUT …/layer-config` с `image_profile` принимается и игнорируется (web и Android 0.8.9);
  `GET` отдаёт `image_profile` = фактический путь и `image_path_reason`. `image_reference_mode` (`quality`/`draft`) — как было.
- Воркеры сообщают профили установки (claim и beacon, поле `profiles`): `workers.capabilities.profiles` (последний список) и
  `profiles_seen` (все когда-либо). Кадр по референсам несёт `input.requires_profile` и выдаётся только воркеру с этим профилем
  (`@animastor/orchestration` 2.4.0, опубликован 18.12.2026; backend берёт `^2.4.0` из реестра).
- 409 `image_reference_required` / `image_reference_auto_exhausted` в команде больше нет: герой без рефа (серия провалилась,
  лимит серий, реф сломан, `clothes_empty`) рисуется по тексту паспорта, кадр не пропускается. Причина — в `gen_parts[unit].text_heroes`
  и в прогрессе команды (`image_refs_text`: `hero_id`, `look`, `name`, `reason`).
- Кадр, нарисованный по тексту за неимением узла: `gen_parts` `{image_profile: 'passport', image_path: 'text', reason}`; в
  `GET …/image-states` — состояние `no_reference` + `reason` (не `stale`); `missing` перерисовывает такие кадры только при наличии узла.
  Прогресс команды: `image_path` `{image_profile: 'passport', reason}`. Ручная серия кандидатов без узла — 409 `no_reference_worker`.
- Узел пропал или отозван: кадры, нарисованные по рефам, остаются `ready` (сверка с хэшем плана по рефам), план по тексту их
  пропускает, в том числе после правки текста. Ядро не менялось.

## 2026-12-17 — референсы изображений, этап 2: профиль книги `reference` (в main, не выкачен)

Контракт — `animastor-docs` `architecture/IMAGE_REFERENCES.md` (Р14, Р20–Р25, §9.9), `05-frontend/HERO_CARD.md` §6; отчёт —
`reports/2026-12-17/image-refs-stage2.md`.

- `book_layer_config`: `image_profile`, `image_reference_mode`; 400 `invalid_image_profile`, 409 `image_profile_busy`; `GET …/image-profile/affected`.
- Кадры профиля `reference`: `src/image/reference-frame.js` — Edit-2511 по рефу облика, план, обувь, негатив, seed на кадр, метаданные в
  `gen_parts`. Профиль `passport` не изменился.
- Реф облика A и обрезка по пояс, серии всегда из двух кандидатов, автозакрепление, цепочка портрет → A → кадры внутри команды;
  409 `image_reference_required` / `image_reference_auto_exhausted`.
- API `…/image-refs/…` с `kind=full_body`, `GET …/looks/:lookId/image-refs`, `…/outfit`, `…/image-refs/affected`.
- Workflow `img-qwen-edit-quality`, `-draft`, `-outfit`; манифест `image/qwen-image-edit` `2026.12.17-r7`: workflow этапа 2, SFace, узел 0.3.1
  поверх закреплённых коммитов Hugging Face и замера L40S из r5 (r5 уже на проде).
- Пакеты опубликованы 17.12.2026: `vbook-runtime` 0.13.0, `orchestration` 2.3.0, `editor` 0.15.1, `installer` 0.2.20 (манифест r7, узел 0.3.1; `src` тот
  же, что в 0.2.19). Backend берёт их из реестра.
- Узел 0.3.1: обувь у нижнего края больше не считается обрезанной (полоса 0,8 % вместо 1,5 %, пороги те же).
- Выбор портрета из двух: вердикт, затем размер лица. Показатель «зубы» в выборе не участвует (принимал за зубы светлую кожу), остаётся в данных.
- `editor` 0.15.0 ушёл в npm с зависимостью `file:../animastor-vbook-runtime` и отдельно не работает; 0.15.1 — исправление, `src` тот же.

## 2026-12-17 — `@animastor/installer` 0.2.18: воркер при двух профилях и sha256 после `curl` (ветка `fix/installer-worker-missing`)

Отчёт — `reports/2026-12-17/installer-0218.md`; `animastor-docs` `04-planning/INSTALLER_ARCHITECTURE.md`.

- **Ложное «Missing: Animastor worker».** `probeEnvironment` получал тип воркера только при одном профиле; с `image/qwen-image` +
  `image/qwen-image-edit` установленный воркер числился отсутствующим. Тип берётся из манифестов, если он у всех один; то же в `plan`.
  Резолвер держит одну запись на тип воркера, а не на профиль.
- **Установка через `curl | bash` записывает sha256 бандла** в `install-state.json` (`self_update`). Раньше это делало только
  самообновление, и `doctor` не замечал бандл, пересобранный хабом под той же версией (новые манифесты). Хаб не менялся.
- Тесты: `installer-worker-two-profiles.test.js`, `installer-0218-curl-bundle-record.test.js`.

## 2026-12-17 — состояния картинок книги для редактора (ветка `feat/editor-image-states`)

Контракт — `animastor-docs` `VBOOK_V5_API.md` §4.6; отчёт — `reports/2026-12-17/editor-image-states.md`.

- `GET /api/v1/book/:bookId/image-states` (`routes/book/image-states-routes.cjs`): состояние и версия картинки каждого модуля и
  страницы. Источник — `services/readiness`, только слой `image`; доступ — общая проверка книги, `Cache-Control: no-store`.
  Устаревшая запись без файла отдаётся как `pending`. `scene_assets` не читается — 503, а не «вся книга устарела».
- `services/readiness`: у картинки модуля добавлено `file_version` — версия файла на диске в любом состоянии; `version`
  (плеер) по-прежнему только у `ready`. У среза книги — `assets_read`.
- `image/preview`: превью, которое собиралось из старого кадра в момент приёма нового, больше не остаётся: оно несёт время
  исходника и пересобирается, если старше кадра. Файл превью ставится на место целиком.
- Тесты: `image-states.test.js`, `no-store-headers.test.js`. npm-пакеты не менялись.

## 2026-12-17 — манифесты image: модели с закреплённых коммитов Hugging Face (ветка `fix/installer-image-pins`)

Отчёт — `reports/2026-12-17/installer-image-check.md`; `animastor-docs` `04-planning/INSTALLER_ARCHITECTURE.md`, Download Safety.

- `image/qwen-image` `2026.12.17-r1`, `image/qwen-image-edit` `2026.12.17-r5`: `revision` каждой модели — коммит вместо `main`.
  `qwen-image-2512-Q4_K_M.gguf` на `main` заменён 29.10.2026, чистая установка падала бы на sha256; закреплён прежний файл (`1626d753`).
- `image/qwen-image-edit`: замер VRAM на L40S, cfg 2.0 (Р24), UNet Edit-2511 больше не числится за портретом.
- Тест: у моделей обоих профилей `revision` — только коммит. Код установщика и его версия (0.2.17) не менялись, npm не нужен;
  на ноды попадёт с перевыпуском gpu-hub.

## 2026-12-13 — выпуск: `@animastor/editor` 0.14.0 из реестра, пин backend

Отчёт — `reports/2026-12-13/book-events.md`.

- `@animastor/editor` 0.14.0 опубликован; `src` пакета из npm совпадает с `packages/animastor-editor/src`.
- `backend/package.json`: `editor` `^0.14.0`; `package-lock.json` — 0.14.0 из реестра. Включает 400 `scene_fields_in_unit`.
- Тесты: `test-backend.sh --install-packages` exit 0 — backend 3622 passing / 33 pending, пакеты 10/10 (editor 202).
- `APPROVED_COMMIT` — отдельным коммитом: merge этого пина в main.

## 2026-12-13 — событие «книгу изменили», отказ полям сцены в модуле (ветка `feat/book-events`)

Задачи 13г и 13б. Контракт — `animastor-docs` `05-frontend/EDITOR_ENTITY_CRUD.md` «События книги», правила фронта —
`EDITOR_LAYOUT_V2.md` §6.3; отчёт — `reports/2026-12-13/book-events.md`.

- `services/book-events.cjs`: каждая запись книги (редактор, страницы, локации, герои и их референсы, ассистент, импорт,
  окна анализа TXT) и конец команды генерации публикуют `book_changed` в Redis и повышают счётчик книги.
- `GET /api/v1/book/:bookId/events` — SSE (heartbeat 25 с), `GET /api/v1/book/:bookId/version` — `{version}`.
  Только вошедший пользователь, чужая книга — 403.
- Заголовок `X-Client-Id` записи уходит в событие как `client_id`: клиент узнаёт свои правки.
- `@animastor/editor` 0.14.0 (**не опубликован**): `PATCH …/scene` с `unit_id` и полями сцены → 400
  `scene_fields_in_unit`. **APK ≤ 0.7.3 перестанут сохранять правки «Сцены» и «Аудио»** — раньше они портили модуль.
- Пин backend пока `^0.13.0`: события в образе из main заработают, отказ 400 — только после публикации и пина. До них
  падает `packages-published`.

## 2026-12-13 — выпуск: `@animastor/editor` 0.13.0 из реестра, пин backend

Отчёт — `reports/2026-12-13/editor-0.13-pin.md`.

- `@animastor/editor` 0.13.0 опубликован; архив npm совпадает с `packages/animastor-editor/src`.
- `backend/package.json`: `editor` `^0.13.0`; `package-lock.json` — 0.13.0 из реестра.
- `editor-route-registration.test.js`: в список экспортов пакета добавлен `stampRevs`.
- Тесты: `test-backend.sh --install-packages` exit 0 — backend 3580 passing / 33 pending, пакеты 10/10 (editor 191).
- `APPROVED_COMMIT` — отдельным коммитом: merge этого пина в main.

## 2026-12-13 — `rev` / `if_rev` сцены, страницы и локации (ветка `feat/entity-rev`)

Нормативно — `animastor-docs` `05-frontend/EDITOR_LAYOUT_V2.md` §6.3, контракт — `EDITOR_ENTITY_CRUD.md`;
отчёт — `reports/2026-12-13/rev-scene-page-location.md`.

- `@animastor/editor` 0.13.0 (**не опубликован**): целое `rev` у каждой сцены, страницы и локации; `PATCH` принимает
  `if_rev`, чужая правка → 409 `rev_conflict`. Без `if_rev` — как раньше.
- `services/book-persist.cjs`: правки ассистента тоже повышают `rev` (`stampRevs` пакета; в 0.12.0 его нет — шаг пропускается).
- Пин backend пока `^0.12.0`: образ из main работает **по-старому**. До публикации и обновления lock падает
  `packages-published`.

## 2026-12-12 — выпуск: `@animastor/editor` 0.12.0 из реестра, пин backend

Отчёт — `reports/2026-12-12/editor-0.12-pin.md`.

- `@animastor/editor` 0.12.0 опубликован; архив npm совпадает с `packages/animastor-editor/src`.
- `backend/package.json`: `editor` `^0.12.0`; `package-lock.json` — 0.12.0 из реестра.
- Тесты: `test-backend.sh --install-packages` exit 0 — backend 3580 passing / 33 pending, пакеты 10/10
  (editor 159); `packages-published` и `editor-route-registration` зелёные.
- `APPROVED_COMMIT` — отдельным коммитом: merge этого пина в main.

## 2026-12-12 — ручная правка `audio.full_text` не затирается (ветка `feat/fulltext-protect`)

Нормативно — `animastor-docs` `05-frontend/EDITOR_LAYOUT_V2.md` §6.6; отчёт — `reports/2026-12-12/fulltext-protect.md`.

- `@animastor/editor` 0.12.0 (**не опубликован**): состояние `auto | manual` до записи, поле ответа `full_text`,
  вычисляемое `scene.full_text_in_sync` в `GET /book`, команда `POST …/full-text/rebuild`.
- `backend.cjs`: порт `editorPorts.requireUser` (старый 0.11.0 его игнорирует).
- Пин backend пока `^0.11.0`: образ из main собирается и работает **по-старому**. До публикации и обновления lock
  падают три теста — `packages-published` и два в `editor-route-registration` (маршрута нет в 0.11.0 из реестра).

## 2026-12-12 — выпуск: `@animastor/vbook-runtime` 0.12.0, `@animastor/editor` 0.11.0 из реестра, пин backend

- Оба пакета опубликованы владельцем; содержимое архивов npm совпадает с `packages/`.
- `backend/package.json`: `vbook-runtime` `^0.12.0`, `editor` `^0.11.0`; `package-lock.json` — из реестра, зависимостей
  `file:` больше нет.
- Дальше: образ backend (`backend-ghcr-release`, `APPROVED_COMMIT`) → digest в `animastor-deploy`; затем web и APK 0.7.3 (34).

## 2026-12-12 — устаревание референсов героя (ветка `feat/hero-reference-staleness`)

Нормативно — `animastor-docs` `architecture/IMAGE_REFERENCES.md` §7.1; отчёт — `reports/2026-12-12/hero-reference-staleness.md`.

- Состояние референса `fresh | stale | user_uploaded` — одна функция `referenceFreshness` (`@animastor/vbook-runtime` 0.12.0).
- Голос: статус `stale` в `referenceStatus`; `classifyVoice` → `auto` (раньше только у `origin: auto`), `referenceInput` /
  `requireReferences` его отказывают, `pinAuto` заменяет. `selectCandidate` пишет `source_timbre_sha256` от текста
  кандидата, не от текущего тембра; загруженный образец помнит текст на момент загрузки (`source_sha256`).
- Портреты: `usableReference` — единственный отбор для генерации; загруженный портрет получает `appearance_sha256`.
- Списки кандидатов: `reference_freshness`, `reference_warning`.
- **До публикации** `vbook-runtime` 0.12.0 и `editor` 0.11.0 зависимости backend — `file:../packages/…`: образ с ними
  не запустится, а `tests/packages-published.test.js` падает. После публикации — вернуть `^0.12.0` / `^0.11.0` и обновить lock.

## 2026-12-12 — выпуск: `@animastor/assistant` 0.7.2 из реестра, пин backend

- `@animastor/assistant` 0.7.2 опубликован владельцем. `backend/package.json`: `assistant` `^0.7.2`;
  `backend/package-lock.json` обновлён из реестра (`resolved` на `registry.npmjs.org`, версия 0.7.2), затем
  `npm install`; `node_modules/@animastor/assistant/src` совпадает с `packages/animastor-assistant/src`.
- `./scripts/test-backend.sh` (без `--install-packages`): backend 3576 passing, 0 failing; пакеты 10/10,
  включая `tests/packages-published.test.js` (`assistant@0.7.2`).
- Дальше: образ backend (`backend-ghcr-release`, `APPROVED_COMMIT`) → digest в `animastor-deploy` → проверки.
  Web и APK не менялись.

## 2026-12-12 — смена режима в истории чата, заблокированная книга (ветка `fix/assistant-mode-switch`)

Нормативно — `animastor-docs` `architecture/AI_ASSISTANT_HISTORY.md` §8 и `architecture/ai-assistant-extraction.md`
§15; отчёт — `reports/2026-12-12/assistant-mode-switch.md`. Разведка прод-случая (книга `ba_1796839257586`):
режим `edit` доходил до backend, `edit_book` предлагался, но модель дословно повторяла свой ответ из Conversation —
история не сообщала, что режим сменился.

- `@animastor/assistant` 0.7.2: сообщение ассистента в сессии хранит `mode` своего хода; при смене режима перед
  последним сообщением пользователя в запрос к модели вставляется системная записка (Edit: инструмент есть и его
  нужно вызвать; Conversation: инструмента нет; ответы другого режима устарели). Записка не сохраняется в истории.
- Заблокированная книга: и промпт, и отказ называют блокировку, а не «переключитесь в режим Редактор»; в
  Conversation-промпте просьба изменить книгу → короткий совет переключиться в Edit без готовых текстов правок.
- После сохранённой правки героя (`/heroes/<id>/…`, `look_patch/<id>/…`) сервер называет остальные неанглийские
  поля этого героя: «Ещё не на английском: … Перевести?».
- Тесты: `tests/assistant-mode-switch.test.js` (5 сценариев); `packages/animastor-assistant/test/prompt-lang.test.js`
  обновлён под новую строку.

## 2026-12-12 — выпуск: пакеты из npm, пин backend

- **`@animastor/assistant` 0.7.1** и **`@animastor/vbook-runtime` 0.11.2** опубликованы. `backend/package.json`:
  `assistant` `^0.7.1`, `vbook-runtime` `^0.11.2`; `backend/package-lock.json` обновлён из реестра
  (`resolved` на `registry.npmjs.org`), затем `npm ci`.
- `./scripts/test-backend.sh` (без `--install-packages`): backend 3571 passing, 0 failing; пакеты 10/10,
  включая `tests/packages-published.test.js` (установленный `src` совпадает с `packages/<pkg>/src`).
- Дальше: образ backend (`backend-ghcr-release`, `APPROVED_COMMIT`) → digest в `animastor-deploy` → web → APK.

## 2026-12-12 — история чата ИИ-ассистента (ветка `fix/assistant-chat-history`)

Нормативно — `animastor-docs` `architecture/AI_ASSISTANT_HISTORY.md` (создан в этой задаче); разведка —
`reports/2026-12-12/assistant-chat-history-and-prompt-lang-recon.md` §1.7–1.8.

- `middleware/no-store.js` — `GET /ai/sessions` и `GET /ai/sessions/:id/messages` в `NO_STORE_PATHS`: без
  `Cache-Control: no-store` браузер/прокси отдавал старый пустой список, и клиент создавал новую пустую сессию
  вместо восстановления истории.
- `chat-session-repo.js` `listSessionsForBook` — только сессии с сообщениями (`jsonb_array_length(messages) > 0`),
  порядок `updated_at DESC`, новое поле `preview` (первые 40 символов первого сообщения пользователя). Сессии
  из БД не удаляются, пустые просто скрыты.
- `chat-session-repo.js` `setMessages` — необязательный `mode`; `@animastor/assistant` 0.7.1 передаёт режим
  последнего хода (успех, неудача, таймаут), поэтому `mode` сессии больше не заморожен на создании.
- Тесты: `tests/no-store-headers.test.js` (новые пути), `tests/chat-session-list.test.js` (порядок, скрытие
  пустых, `preview`, `mode`).

## 2026-12-12 — ассистент пишет поля для моделей по-английски (ветка `feat/assistant-prompt-lang`)

Нормативно — `animastor-docs` `07-agents-and-generators/LANGUAGE_ARCHITECTURE.md` §8.

- **`@animastor/vbook-runtime` 0.11.1** и **`@animastor/assistant` 0.7.0** (оба не опубликованы) — см. CHANGELOG пакетов.
- `backend.cjs` передаёт в движок чата `promptLangLint` (`@animastor/vbook-runtime/prompt-lang-lint`).
- **Порядок выпуска:** опубликовать оба пакета → `backend/package.json` (`assistant` `^0.7.0`, `vbook-runtime` `^0.11.1`)
  и lock → образ. С прежним lock backend не запустится: в 0.11.0 нет `./prompt-lang-lint`; до публикации падает и
  `tests/packages-published.test.js`.

## 2026-12-12 — hotfix: команды от вошедшего пользователя (ветка `fix/image-refs-user-id`)

- `orchestration-v2/image-ref-routes.js`, `voice-routes.js`, `routes.js` — `userIdOf` читает `req.user.userId`. Это
  форма сессии `@animastor/auth` (`resolveSession` → `{userId, username, displayName, role}`); `user_id`/`id` оставлены.
- Было: `POST …/heroes/:heroId/image-refs/candidates` (ручная серия портрета) отдавал вошедшему пользователю
  **401 «no user for the command»** — прод 12.12, deploy-3e8ffb1. Generate, cancel, stop и голос работали через
  запасной вариант — владельца пространства, поэтому команда приписывалась владельцу, а не вошедшему участнику.
- Тест `image-references.test.js` теперь ставит настоящую форму сессии и проверяет `gen_commands.user_id`. Без
  исправления падают 6 тестов серии.

## 2026-12-11 — референсы облика героя, этап 1 (IMAGE_REFERENCES; ветка `feat/image-refs-stage1`)

Нормативно — `animastor-docs` `architecture/IMAGE_REFERENCES.md` §3, §5, §6, §9 (строка «1. Референсы облика»).
Кадры (`iu_image`), профили книги и автосоздание в команде картинок не тронуты (этапы 2–3).

- **Ядро `@animastor/orchestration` 2.2.0** (опубликован 11.12.2026): kind `image_reference` (executor `gpu:image`, слой
  `image`, NON_SCENE, таймаут 15 мин), миграция `007-image-reference`; команда `kind=image_reference` планирует только
  свои задачи (`scope.image`); переход «серия» после приёма или окончательного провала задачи референса
  перепланирует команду (`planUnits(…, 'image', {afterRef, afterUnit})`) — второй кандидат только из перехода (I1).
- **`@animastor/vbook-runtime` 0.11.0** (опубликован 11.12.2026): порт `image-refs.cjs` — внешность облика, `appearance_sha256`,
  портрет облика (Р10: облик с базовой внешностью берёт базовый), запись `image_refs[]` / `look.image_ref`,
  безопасный путь, состояние `ok | missing | mismatch | outdated`; поля `imageRef` `origin`, `auto_verdict`,
  `appearance_sha256` в схеме и валидаторе.
- **`@animastor/editor` 0.10.0** (опубликован 11.12.2026): состояние портретов (`image_refs[].state`, `looks[].image_ref.state`)
  считает порт runtime; имя файла с обликом (`base.m-1-1.png`) больше не даёт ложный `missing`.
- **backend**:
  - workflow `img-qwen-image-portrait` (= `img-qwen-image` 2512, выходной узел `SaveImageAnimastorReference`) и
    коннектор `conn-image-reference.json` (без коннектора загрузчик останавливает backend);
  - `src/image/image-references.js`: кандидаты `build_<id>/refs/images/<hero>/<look>.<candidate>.<ext>` + `.json`,
    `imageCandidateVerdict` (политика 1 из `check` узла), каноничный PNG (без text-чанков), ручная серия
    `m-<серия>-<n>` (≤ 2 кандидата последовательно, ≤ 2 серии в сутки на облик и внешность), закрепление / снятие,
    `auto-reset`, загрузка без проверки лица (`review`), отказы 409 с причиной;
  - `orchestration-v2/image-ref-ports.js`, маршрутизация kind в хосте, `_image_refs` не сцена в прогрессе;
  - маршруты `…/heroes/:heroId/image-refs…` (§6.4 ADR + индексные маршруты web / Android) и
    `…/looks/:lookId/image`; запись — только вошедший пользователь;
  - «Очистить кэш» сохраняет `refs/` (как `voices/`);
  - пакеты ядра, runtime и editor из реестра: `^2.2.0` / `^0.11.0` / `^0.10.0` (на ветке до публикации были
    `file:../packages/…`).
- `@animastor/editor` 0.10.0: зависимость `@animastor/vbook-runtime` `file:../animastor-vbook-runtime` → `^0.11.0` из
  реестра (runtime 0.11.0 опубликован 11.12.2026), lock обновлён.
- **Манифест `image/qwen-image-edit` r4** (r3 — та же зависимость, но со старым именем workflow; r3 не выпускался):
  зависимость Turbo-LoRA Wuli (та же запись и файл, что в `image/qwen-image`) для портрета; бюджет диска
  37 823 807 347 Б; новые байты на ноде с `image/qwen-image` не изменились.
- **Workflow портрета переименован** `img-qwen-edit-portrait` → `img-qwen-image-portrait`: он на Qwen-Image 2512
  (txt2img), не на Edit-2511. Имя `img-qwen-edit-portrait` осталось только в r2 (этап 0, `provenance.workflows`).
- Тесты: `backend/tests/image-references.test.js` (54), ядро `test/gen/image-reference.test.js` (10), runtime
  `test/image-refs.test.js` (12), editor `hero-routes.test.js` (+1), installer `installer-image-edit-profile.test.js`
  (Turbo-LoRA с r3, ревизия r4); `workflow-model-names-manifest.test.js`: `img-qwen-image-portrait` убран из `PLANNED_WORKFLOWS`.
- `refs/` живёт как `voices/`: тесты `image-references.test.js` («refs/ survives cache clear and cleanup, goes with the
  book»: cleanup-service `cleanupBuild`, опции «Очистить кэш» в своей и общей папке сборки, удаление книги, проводка
  `cache-routes` / `backend.cjs`) и `vbook-v5-cache-clear.test.js` (настоящий `DELETE /cache` оставляет `refs/` и
  `voices/`).

## 2026-12-11 — манифест установки `image/qwen-image-edit`, энкодер Mungert в `image/qwen-image` (IMAGE_REFERENCES, этап 0; ветка `feat/image-refs-stage0`)

Нормативно — `animastor-docs` `architecture/IMAGE_REFERENCES.md` §0 (Р4, Р16–Р19), §2.2, §5.3, §8, §9; отчёты
`reports/2026-12-11/image-refs-stage0-prep.md`, `image-refs-stage0.md`, `image-refs-stage0-final.md`.

- Новый профиль `packages/animastor-installer/ai/install-manifests/image/qwen-image-edit.json`, revision
  2026.12.11-r2, `status: internal` (скрыт из setup UI), `provenance.builds_on_profile: image/qwen-image`.
  Модели:
  - Qwen-Image-Edit-2511 Q4_K_M, `models/unet`, 12 842 830 432 Б — кадры;
  - Lightning LoRA 4 steps, `models/loras`, 849 608 296 Б — только режим draft;
  - mmproj Qwen2.5-VL f16, `models/clip` рядом с энкодером, 1 354 162 912 Б;
  - Qwen-Image 2512 Q4_K_M — портреты героев (Р16), та же запись и тот же файл, что в `image/qwen-image`;
  - YuNet `face_detection_yunet_2023mar.onnx`, `models/facedetection`, 232 589 Б, sha256 `8f2383e4…`,
    HF `opencv/face_detection_yunet` rev `3cc26e7`, MIT (`license` в записи) — проверка портрета кодом (Р17).
- UNet 2512, энкодер, VAE и ComfyUI-GGUF совпадают с `image/qwen-image`: на ноде одна копия. Новые байты на ноде с
  `image/qwen-image` — 15 046 834 229 (≈ 14,0 ГиБ) + колесо opencv ≈ 50 МБ.
- Кастомный узел `custom-node:animastor-image-ref` 0.2.0 (класс `SaveImageAnimastorReference`): проверка портрета
  кодом — одно лицо, доля лица, не пустой кадр, JSON в PNG `tEXt` (схема `animastor.image_ref.v2`); VLM нет (Р4).
  `python_requirements`: `opencv-python-headless==4.11.0.86`. Закреплён на merge-коммите main
  animastor-worker `6f8f118` (узел 0.2.0 = `c9f149e`).
- **Энкодер в обоих профилях** — `Mungert/Qwen2.5-VL-7B-Instruct-GGUF`, `Qwen2.5-VL-7B-Instruct-q8_0.gguf`, rev
  `836d917`, 8 098 525 088 Б, sha256 `0e7c41be…`, apache-2.0; локальное имя прежнее
  (`Qwen2.5-VL-7B-Instruct-Q8_0.gguf`). Это файл, который реально стоит на image-нодах (sha256 снят мини-прогоном
  этапа 0); до этого манифест называл ggml-org (8 098 523 680 Б, `e191b017…`) — решение владельца 11.12.2026.
  `image/qwen-image` revision 2026.11.07-r2 → 2026.12.11-r1. mmproj f16 побайтно одинаков в ggml-org и Mungert,
  источник не менялся.
- Канонических workflow Edit (`img-qwen-edit-quality|draft|portrait`) ещё нет. Каждому workflow в
  `backend/ai/workflows` нужен коннектор, иначе загрузчик останавливает backend; коннекторы — работа этапа 2.
  Поэтому у профиля пока нет секции `workflows` и `baseline_sha256`.
- Тесты:
  - `install-manifest.test.js`: профиль internal может не иметь workflows, пока он internal; у `qwen-image-edit`
    есть необязательная зависимость (ComfyUI-Manager, как в `image/qwen-image`);
  - `installer-image-edit-profile.test.js` (8): пины, mmproj рядом с энкодером, общие UNet 2512 / энкодер / VAE,
    энкодер Mungert в обоих профилях, YuNet, пин узла без VLM-зависимостей, бюджет диска;
  - `installer-phase15.test.js`, `installer-resolver.test.js`: размер энкодера в фикстурах «рабочей» ноды —
    8 098 525 088;
  - `backend/tests/workflow-model-names-manifest.test.js`: список `PLANNED_WORKFLOWS`, разрешён только для
    internal-манифеста и только пока файла нет.
- `baseline_sha256` у `img-qwen-image` уже совпадал с каноническим файлом (`d2cb4c4e…d5be`); правка не нужна.

## 2026-12-11 — одежда с цветом и фасоном, приметы без гипертрофии (IMAGE_REFERENCES §11, ветка `feat/analysis-clothes-specific`)

Нормативно — `animastor-docs` `architecture/IMAGE_REFERENCES.md` §11; основание —
`reports/2026-12-10/image-refs-spike-2.md` §3.2–3.3 (одежда «плывёт» от кадра к кадру; `faint vertical crease`
даёт красный «шрам» на лбу). Отчёт — `reports/2026-12-11/analysis-clothes-specific.md`.

- `backend/ai/rules/characters.md` (поле `clothes`) и `backend/ai/rules/imagined_passport.md` (поле `clothes`):
  каждая вещь называется с **цветом и фасоном** — «light grey button-up shirt, dark navy trousers, brown
  leather shoes»; общие слова («plain shirt», «simple clothes», «dark clothes», «modest dress») запрещены.
  `appearance_search.md` не менялся: он только пересказывает текст и не вправе выдумывать цвет.
- Оба промпта получили общий блок «Distinctive marks — softly, and only when they matter»: примета
  (складка, морщина, шрам, родинка) называется мягко и только когда она важна; интенсивность (deep, prominent,
  sharp, angry, jagged) запрещена; `video_tokens` предпочитают нейтральные якоря приметам.
- `@animastor/vbook-runtime` 0.10.4 (опубликован 2026-12-11): новый `./appearance-marks.cjs` — `cleanAppearanceMarks`
  (правила, не LLM, версия правил 2). Сужает очистку до того, что модели действительно раздувают:
  crease/furrow/line between (above) the brows → «slight frown lines»; у шрама снимается только усилитель
  (deep, angry, raw, red, ugly, disfiguring, prominent) — длина и форма (`long jagged … across the cheek`)
  сохраняются; у родинки размер → «small», а цвет (`dark mole`) остаётся. Морщины и линии не трогаются
  вовсе: это признак возраста, и «an old man with deep wrinkles» должен остаться старым. Поле с провенансом
  origin `user` не переписывается.
- `lazy-book/create.js` применяет очистку на write barrier к `passport.appearance` (описанный и воображённый
  облик) и к `appearance` облика в `scene.look_patch`; в паспорт пишется `appearance_rules_version`.
- `backend/package.json` поднят на `@animastor/vbook-runtime@^0.10.4` (lock обновлён). Паспортные тесты
  `imagined-passports*.test.js` читают `MARK_RULES_VERSION` из опубликованного пакета и ожидают поле
  `appearance_rules_version`.
- Тесты: `packages/animastor-vbook-runtime/test/appearance-marks.test.js` (правила v2, стражи против
  омоложения, форма шрама, цвет родинки, origin user, идемпотентность), `vbook-v5-format.test.js`
  (барьер паспорта и look_patch), `backend/tests/analysis-clothes-marks.test.js` (снимок правил промптов).
  Полный `scripts/test-backend.sh --install-packages`: 3499 passing, 0 failing, 10/10 пакетных сьютов.

## 2026-12-10 — черновой просмотр в плеере без mp3-заглушек (VBook 5, решения 21-поправка и 23; ветка `feat/player-preview`)

Нормативно — `animastor-docs` `architecture/VBOOK_FORMAT_V5.md` (решения 21, 23), `05-frontend/VBOOK_V5_API.md` §4;
разведка `reports/2026-12-10/player-preview-recon.md`, отчёт `reports/2026-12-10/player-preview.md`.

- `@animastor/player` 0.4.0 (не опубликован; backend берёт `file:` до публикации): `GET /playback-queue` — у элемента
  `mode` (`ready` | `preview` | `none`), `preview_duration_sec`, у страницы в preview — `preview_text` (= `page.text`);
  счётчик `preview`. `playable`, `total`, `duration_sec` не менялись (их читают навигатор и гейты генератора).
  Сцена: ready ⇔ аудио ready; иначе preview при оценке по тексту > 0 (`readiness.estimate` — то же число, что
  раскладывает тайминги `/storyboard`); иначе none. Страница: ready ⇔ `playable`; иначе preview при непустом
  `page.text`, длительность max(оценка чтения, `hold_seconds` / `PAGE_HOLD_SECONDS`); иначе none.
- mp3-заглушки тишины больше не создаются: удалены `services/placeholder-audio.js` и `audio/silence.js`
  (склейка книги делает тишину страниц своей `makeSilenceMp3`), вызовы при импорте `.vbook`/TXT, бутстрапе,
  следующем окне и в `window-generator`, `placeholderAudio` в точке сборки. Писатель маркера
  (`writePlaceholderMarker`) удалён; чтение маркера оставлено как защита от старых файлов
  (validation, видео-планировщик, снятие маркера при публикации аудио).
- readiness: состояния `placeholder` больше нет; старый файл-тишина (маркер или строка `placeholder`) → `stale`
  (`reason: legacy_placeholder`), без файла → `pending`; никогда не ready. `GET /assets-state`: убраны
  `audio_placeholder` и `states.*.placeholder`.
- Оценка длительности по тексту — `services/text-duration.js` (`estimateDurationFromSceneText`: сцена — 0,3 с/слово,
  минимум 2 с, без текста **0** (было 5 с); страница — max(оценка `page.text`, hold)).
- `scene-assets-repo.ensureSyntheticStaleAsset`: у элемента без строк ассетов синтетическая NULL-строка `stale`
  больше не создаётся (отчёт `v5-check-algorithms-book.md` §3.1); readiness её не читала (`build_id` сборки).
- Каскад удаления книги: `animastor:vbook-scene-idx:<book_id>` в `book-redis.bookKeyPatterns`
  (отчёт `v5-release.md` §5.1); `delete-book.cjs` проверяет остаток по `*<id>*`.
- `scripts/purge-legacy-placeholders.cjs <book_id> [--synthetic-stale] --dry-run | --yes` — удаление остатков
  заглушек названных книг (помеченные mp3 + `.placeholder.json`, строки `placeholder`, по флагу — синтетические
  NULL-строки `stale`): dry-run печатает план с полными строками (бэкап), `--yes` — одна транзакция по id с
  проверкой числа строк, затем файлы и повторная проверка.
- Тесты: `vbook-v5-player-queue` (mode/preview сцен и страниц, none, счётчики, одно число с storyboard),
  `vbook-v5-no-placeholders` (нет производителя заглушек, text-duration), импорт/бутстрап/окно без заглушек,
  readiness legacy, book-merge, синтетические строки, Redis-каскад.

## 2026-12-06 — референсы голоса: вердикт approved / review / retry_needed, проверка начала и хвоста (policy 3, ветка `feat/voice-ref-verdict-tail`)

Нормативно — `animastor-docs` `architecture/VOICE_REFERENCES.md` §5.6; отчёт `reports/2026-12-06/voice-ref-verdict-tail.md`.

- `backend/src/audio/voice-references.js`: `candidateVerdict(input, policy)` — одно ядро без привязки к источнику
  кандидата (приём, пересчёт, будущий автореференс). CER ≤ 0.05 — approved, ≤ 0.08 — review, выше —
  `transcript_mismatch`; звук до первого и после последнего выровненного слова по word-timestamps ноды
  (запас 0.4 с, review > 0.5 с, retry > 1.0 с → `head_excess` / `tail_excess`, без override); `format` /
  `too_short` / `too_long` → retry_needed. Пороги — параметры (`VERDICT_POLICY`), пишутся в метаданные
  (`verdict_policy`). `measureEdges`, `verdictIsBetter` (ранг, затем score).
- `applyVerdict`: approved / review → `verification: passed`, retry_needed → `failed` (совместимость со старыми
  клиентами). `COMPARISON_POLICY_VERSION` 3; сохранённые кандидаты пересчитываются без синтеза (2 → 3).
- `GET …/voice/candidates`: `verdict`, `verdict_warnings`, `head_check`, `tail_check`, `transcript_cer_review_max`.
- Идея трёхуровневого итога и проверки хвоста — LocalText2Voice (MIT); код свой.
- Тесты: `voice-references.test.js` (пороги, хвост/начало на синтетических таймингах, пересчёт 2 → 3, три реальных
  кандидата BA → approved, фикстура `tests/fixtures/voice-ref-ba-narrator-20261205.json`), `orch-v2-integration`.

## 2026-12-05 — сцена без аудио: длительность раскадровки по тексту (ветка `fix/player-placeholder-fallback`)

Факт: книга `ba_1796217350210` — после озвученной главы плеер (web и Android) останавливался на неозвученной
«Audio not ready for ch-476d0704:sc-c52e7399». Причина на backend: с `37fd376` (28.11, editor 0.6.0)
`GET /book` не делает read-repair заглушек (их создают только импорт / parse / окно генератора); в build-каталоге
книги mp3 есть только у озвученной главы `ch-663aa407`, у `ch-476d0704` — ни аудио, ни заглушки, и
`GET /scene/…/status` отдаёт `audio_ready:false`. Плееры теперь играют такую сцену как заглушку по таймлайну
раскадровки (`animastor-docs` `05-frontend/PLAYER_STATE_MACHINE_DESIGN.md` §«Сцена без готового аудио»);
отчёт `reports/2026-12-05/player-placeholder-fallback.md`.

- `image/iu-workflow.getSceneDuration`: приоритет 5 — оценка по тексту сцены
  (`placeholder-audio.estimateDurationFromSceneText` → `estimateSpeechDurationSec`, та же эвристика, что у
  длины заглушки). Раньше без аудио и заглушки — 0, и `GET …/storyboard` давал каждому юниту 1 с
  независимо от текста. Приоритеты 1–4 (файл, `ready`, `image_units.scene_duration_sec`, `placeholder`)
  не меняются; реальное аудио при коммите переписывает тайминги юнитов, как и раньше.
- Тест: `tests/scene-duration-text-estimate.test.js`.

## 2026-12-05 — референсы голоса: сверка по CER, «Использовать всё равно», пересчёт (ветка `feat/voice-ref-cer-override`)

Факт: два кандидата диктора (книга `ba_1796217350210`, Whisper small CPU int8) отбракованы
`transcript_mismatch`, владелец прослушал — текст точный. Расхождения: «не громкая» вместо «негромкая»
(в обоих), лишнее «В» в начале одного; CER 0.007 и 0.021. Нормативно — `animastor-docs`
`architecture/VOICE_REFERENCES.md` §5.2, §5.4; отчёт `reports/2026-12-05/voice-ref-mismatch-override.md`.

- `audio/voice-references.js`: `COMPARISON_POLICY_VERSION` 2 — совпадение = CER после нормализации
  ≤ `TRANSCRIPT_CER_MAX` 0.05 (было: равенство). Одно ядро `compareTranscript(expected, actual, {maxCer})`
  для ручных кандидатов, пересчёта и будущего автореференса; `transcriptDiff` — пословный diff для UI.
  В метаданных кандидата — `transcript_cer`, `transcript_cer_max`, `comparison_policy_version`.
- Пересчёт без синтеза: готовый designed-кандидат со старой политикой сверяется заново из сохранённых
  `ref_text` + `asr_transcript` при чтении списка и перед закреплением (`rechecked_from_policy_version`,
  `rechecked_at`); прочие проблемы (format, длительность) сохраняются.
- `POST …/voice/reference {override: true}` — закрепить кандидата, не прошедшего только сверку текста
  (`transcript_mismatch` / `no_transcript`); без флага — 409 `candidate_not_verified` (+ `overridable`),
  формат и длительность — 409 `candidate_not_overridable`. Override пишется в метаданные кандидата
  (`verification_override*`) и передаётся порту как `reference.verification_override` (vbook-runtime 0.8.0
  его отбрасывает, ≥ 0.8.1 хранит). Ответ пина — `verification_override`.
- `GET …/voice/candidates`: у кандидата `asr_transcript`, `transcript_cer`, `transcript_cer_max`,
  `comparison_policy_version`, `transcript_diff`, `overridable`, `verification_override`; в ответе —
  `reference_verification_override`.

## 2026-12-05 — референсы голоса: faster-whisper на CPU, установщик 0.2.15, сбой кандидата (ветка `fix/installer-0215-voice-ref`)

Факт: на V100 (sm_70) CUDA-путь faster-whisper в ноде `animastor-voice-ref` ронял весь ComfyUI
(задача 28db6389), воркер ждал `timeout_ms`, кандидаты висели «создаётся…». Нормативно —
`animastor-docs` `architecture/VOICE_REFERENCES.md`; отчёт `reports/2026-12-05/voice-ref-whisper-cpu.md`.

- `@animastor/installer` **0.2.15** (не опубликован): манифест `audio/qwen-tts` (ревизия
  `2026.12.05-r1`) пинит `animastor-voice-ref` на animastor-worker `3e8faab` (нода 1.1.0: whisper на CPU
  int8 по умолчанию, `ANIMASTOR_WHISPER_DEVICE=cpu|cuda|auto`). Нода, скопированная установщиком
  (маркер `.animastor-source.json`) на старом commit, обновляется автоматически и в mode `existing`
  (resolver: `installed`/`outdated`, action `update`; копия → `.prev`; рестарт ComfyUI, платформенного —
  если разрешён). git-чекаут на другом commit — по-прежнему review.
- voice-routes `GET …/voice/candidates`: pending-кандидат, чья задача ушла на повтор после ошибки, несёт
  `retry {attempt, max_attempts, error_class, error, not_before}`; failed — `error` + `error_class`;
  pending без строки `gen_jobs` старше 10 мин → failed `job_missing`.
- метаданные кандидата: `whisper_device_source` (env | node_input | default) рядом с `whisper_device`,
  `whisper_compute_type`.

## 2026-12-01 — паспорт героя = постоянная внешность (ветка `fix/passport-permanent-look`)

Нормативно — `animastor-docs` `architecture/VBOOK_FORMAT_V4.md` §4/§4b. Разведка
`reports/2026-12-01/ba_1796101363443-recon.md` §3–§4.

- Промпты `backend/ai/rules/characters.md`, `appearance_search.md`, `imagined_passport.md`: общий блок
  «Passport = permanent look» (нейтральный лист персонажа, верно в любой сцене; поза, место, предметы,
  эмоция момента — у кадра; вопрос-самопроверка); `expression` → «permanent facial features»; одежда —
  обычный повседневный наряд, рабочие аксессуары — только если герой носит их всегда;
  `imagined_passport.md` больше не приглашает «posture and expression», есть пример хорошего/плохого
  паспорта; `appearance_search.md` — ситуация из текста не переносится в поля, quote дословный.
- `@animastor/vbook-runtime` **0.8.0** (опубликован): `passport-lint`, `hero_issues`
  `passport_situational` (не блокирует, только предупреждает).
- `@animastor/ai-analysis` **0.3.2** (опубликован): `console.warn` по героям с ситуативным паспортом.
- backend: `@animastor/vbook-runtime` ^0.8.0, `@animastor/ai-analysis` ^0.3.2 (lock обновлён, у ai-analysis lock-узел
  vbook-runtime тоже 0.8.0).
- `backend/ai/examples/characters/` (идут в промпт как «Reference Examples»): паспорта `anna_smirnova` и
  `dmitry_orekhov` переписаны на постоянный облик — убраны «calm focused expression», «calm reserved presence»,
  «thin ironic smile», «newspaper editor»; тест «ai/examples builds as a v4 bundle» требует книгу без `hero_issues`.

## 2026-11-28 — удалена legacy-оркестрация (ветка `chore/remove-legacy-orchestration`)

Нормативно — `animastor-docs` `architecture/ORCHESTRATION_V2.md` §4.3, §11.3, §12 этап 4. Все книги — v2.

**Шаг 4 — развязка.** `workerHealth` перенесён в хост (`src/runtime/worker-health.js`), `GET /worker/counts`
работает без пакета (`active_scenes` в ответе — всегда 0). `isV2Book` / `book-flag` убраны: v2-ветки работают без
условия, legacy-ветки удалены (PUT layer-config, cancel-worker — vbook остаётся до задачи H, `DELETE /book/:id/cache`,
каскад удаления книги без хаба, progress-stream, window-generator, read-repair заглушек, generate API и голосовые
референсы без `409 book_not_v2`). Колонка `books.orchestration` (DEFAULT `'v2'`, CHECK) оставлена как след миграции.

**Шаг 7 — удаление.**
- `@animastor/orchestration` **2.0.0** (не опубликован — готов к публикации): удалён `src/legacy/`, корень экспортирует
  только `gen`, зависимостей нет, тесты — только `test/gen`. `gen.createCommand` больше не отвечает `book_not_v2`.
- `@animastor/editor` **0.6.0** (готов к публикации): `GET /book` без read-repair (заглушки + Redis-чанки),
  `read-recovery.cjs` удалён, `editorPorts` без `placeholderAudio` / `recoveryCtx`.
- `@animastor/player` **0.1.6** (готов к публикации): `GET /chunk/:id` без legacy-передиспетчеризации и без чтения
  `asset-state:*`; `state` / `activeScenes` из deps не читаются.
- `@animastor/installer` **0.2.12** (готов к публикации): `job-protocol-v2.cjs` убран из `WORKER_CONFIG_FILES`.
- Хост: удалены 8 адаптеров портов, `task-handler`, `audio-orchestrator`, `video-orchestrator`, `gpu-retry-policy`,
  `audio-recovery`, `stage-cancellation`, `cancel-scene-state`, `generation-progress`, `gpu-error-classifier`,
  `result-publication`, `publication-lock`, `scene-asset-registry`, `runtime-loop`, `gpu-dispatcher`,
  `orchestration-seams`, `queue-idempotency`, `redis-helpers`, `state/*`, `image/iu-processor`, `startup-resume`,
  `orchestration-v2/book-flag`, `contracts/runtime-result`, `storage/asset-registry`, репозитории `task-repo`,
  `generation-cancel-repo`, `iu-image-pointer-repo`.
- Вынесено живое: `runtime/worker-lanes.js` (поиск полос для v2), `helpers/chunk-store.cjs` (записи чанков для
  импорта и плеера), `services/book-snapshot.cjs`, `services/window-sessions-startup.js` (VBook-сессии на старте),
  `image/iu-workflow.js` (`buildIUWorkflow` для v2, `getSceneDuration` для плеера). Retry pending-purge и зеркало
  liveness воркеров в PG — на таймере composition root (60 с).
- Роуты: удалены `POST /gpu/task/result`, `POST /gpu/task/error`, `POST /debug/audio/recover`, вся
  `/debug/runtime/*`, `/debug/scene-states`, `/debug/asset-states`, `/debug/scene-events`, `/debug/asset-registry/*`.
  Хаб `DELETE /queue/clear` больше не вызывается. `/health` — без `loop`, поле `orch_v2`, 200 по Redis PING.
  `/metrics` — только метрики процесса.
- Слой IU `IU_IMAGE_VERSIONED` (pointer-таблицы) удалён: читатели `image/registry` отвечают как при выключенном флаге.
- PG: миграция `dropLegacyOrchestrationTables()` (`schema.js`) удаляет `generation_tasks`, `asset_states`,
  `generation_cancellations`, `reconciliation_events`, `cache_entries`, `asset_dependencies`, `output_manifests`,
  `iu_image_fence_reservations`, `iu_image_pointers`; живая строка → ошибка `legacy_tables_not_empty`, ничего не
  удаляется. Книги и `book_generation_sessions` не трогаются.
- Redis: `scripts/purge-legacy-redis.cjs` (dry-run по умолчанию, `--apply --confirm=<host:port/db>`,
  `--include-hub-v2`). Реестр `tests/architecture/redis-registry.js` сокращён до остатка (94 → 39 семейств).
- Тесты: удалены тесты удалённого кода; стражи переписаны; новый страж
  `tests/architecture/legacy-orchestration-removed.test.js`.

## 2026-11-28 — удалены legacy-эндпоинты генерации и импорта (ветка `chore/remove-legacy-endpoints`)

Нормативно — `animastor-docs` `architecture/ORCHESTRATION_V2.md` §11.3. Решение владельца 27.11: APK ≤ 0.3.4 не
поддерживаются.

- **Удалены роуты** (отвечают 404 стандартным обработчиком): `POST /api/v1/generate`, `POST /book/:id/generate-next`,
  `POST /book/load-vbook`, `POST /book/import-txt`, `POST /book/import-text`, `POST /book/:id/recover-placeholders`,
  `GET /book/:id/generation-state`, `GET /worker/status`, `POST /book/:id/regenerate`,
  `POST /book/:id/cancel-generation`, `GET /book/:id/progress-panel` — вместе с v2-обработчиками `regenerate`,
  `cancelGeneration`, `progressPanel` (`orchestration-v2/routes.js`) и `panel()` адаптера прогресса.
- **Удалены файлы:** `routes/book/progress-panel.cjs`, `routes/book/recovery-routes.cjs`,
  `services/regenerate-hub-sweep.cjs`. Оставлены живые: `routes/book/status-routes.cjs` (`/status` — web и Android,
  `/chapters-summary` — Android), `routes/book/iu-progress-utils.cjs` (`computeIuReady` → `@animastor/player`).
- **Оставлены до задачи H / шага 6:** `progress-stream`, `cancel-worker`, `bootstrap`, `bootstrap-next-window`,
  `resume-bootstrap`, `trigger-next-window`, `worker/counts`, `/gpu/task/*`. Импорт — единый `POST /book/import`.
- `no-store`: из регэкспа убраны `progress-panel` и `generation*`; `CREATE_BOOK_SUBPATHS` — только `import`, `blank`.
- Тесты: v2-интеграционные сьюты (`orch-v2-integration`, `-image`, `-video`) переведены на generate API v2
  (`tests/helpers/v2-generate.js`); тесты удалённых роутов удалены; страж `tests/removed-legacy-endpoints.test.js`.

## 2026-11-27 — LISTEN `gen_progress` переживает обрыв PG; no-store для `/book/:id/generate/*` (ветка `fix/gen-listen-nostore`)

- **`@animastor/orchestration` 1.4.3** (`packages/`, **опубликован**; `backend/package.json` → `^1.4.3` + lock,
  установлен из реестра — без ручной синхронизации `node_modules`): `listenProgress(onEvent, {onReconnect, onDisconnect, delaysMs})` —
  обработчик `'error'` на выделенном клиенте, `release(err)` + повторный `LISTEN` с паузой 1→2→5→10→30 с,
  `close()` останавливает переподключения; состояние — на получение клиента, а не на клиенте пула. Тест пакета
  `test/gen/listen-reconnect.test.js` (7).
- **Хост:** `orchestration-v2/index.js` передаёт колбэки — одна строка `[ORCH-V2] progress LISTEN lost: … —
  reconnecting` (warn) на обрыв, одна `[ORCH-V2] progress LISTEN restored — fresh progress sent for N book(s)` на
  восстановление; `progress-hub.resync()` рассылает подписчикам свежий агрегат (`reason:"resync"`) и текущие события
  старого `/progress-stream`. `host.progressListener()` — ручка слушателя (диагностика). Со старым ядром 1.4.2 второй
  аргумент игнорируется.
- **no-store:** `middleware/no-store.js` — `/book/:id/generate(/…)` (не `/generate-next`); `GET /book/:id/generate/progress`
  теперь `Cache-Control: no-store` без ETag (О1).
- **Тесты:** `orch-v2-generate-api` +1 (обрыв LISTEN через `pg_terminate_backend` → строка в лог, переподключение,
  SSE `resync` с командой, созданной во время обрыва, NOTIFY снова доходит; пропускается, если ядро в `node_modules` < 1.4.3)
  и заголовок `no-store` на реальном роуте; `no-store-headers` +5. Прогон `test-backend.sh --install-packages` на
  реестровом 1.4.3: 4380 passing / 29 pending / 0 failing, пакеты 10/10 (`test:gen` 94), страж `packages-published`
  зелёный (`@animastor/orchestration@1.4.3 (lock)`).

## Unreleased — generate API v2 (ADR ORCHESTRATION_V2 §11.1, этап 2 API; ветка `feat/generate-api-v2`)

Основание: `animastor-docs architecture/ORCHESTRATION_V2.md` §11.1–11.2, `reports/2026-11-26/legacy-removal-recon.md`
§2, §6.1, §8 шаг 1. Legacy-код и старые роуты не удалялись (шаг 5); пакет `@animastor/orchestration` не менялся (1.4.2).

- **Новые эндпоинты** (тонкие обёртки над теми же вызовами ядра, что и v2-ветка старых имён;
  `orchestration-v2/routes.js` `mountGenerateRoutes`, монтируются в `backend.cjs` после гарда
  `/api/v1/book/:bookId` — те же права, что у `/regenerate`; ошибки `{code, error}`):
  - `POST /api/v1/book/:bookId/generate` `{scope, layers, mode: "missing"|"all", client_action_id}` →
    `{command_id, existing, status, mode, layers, scope, summary, skipped_layers}`. `mode` по умолчанию
    `missing`, `all` = `force`; `client_action_id` обязателен (400 `client_action_id_required`), повтор → тот же
    `command_id`, `existing:true`, без новых работ. `scope.level`: `book|chapter|scenes|scene|unit` + хостовый
    `from_current_scene` (разворачивается в `scenes`, как у `/regenerate`); `unit_key` — синоним `unit_id`.
    Те же отказы, что у `/regenerate` v2: 422 `book_has_no_text`, 409 `layer_disabled`, `v2_image_unavailable`,
    `v2_video_unavailable`, `orch_v2_disabled`. `build_id` в ответе нет.
  - `POST /api/v1/book/:bookId/generate/stop` `{command_id}` | `{layer}` | `{}` — стоп команды (только своей книги:
    чужая → 404 `command_not_found`), слоя, всей книги (+ VBook-сессии, как `cancel-generation`).
  - `GET /api/v1/book/:bookId/generate/progress` — агрегат ADR §9: команды (активные + завершённые за 10 мин) ×
    слои (`queued/running/done/failed/cancelled/retrying`, `ready/total/percent`) × сцены, `mode`, `summary`,
    `skipped`, метки главы/сцены.
  - `GET /api/v1/book/:bookId/generate/stream` — SSE: `{type:"gen_progress", reason:"connect"|"notify",
    command_ids, progress}`; при подключении и переподключении — сразу свежий агрегат.
  - Legacy-книга → **409 `book_not_v2`** на всех четырёх.
- **Прогресс только через PG NOTIFY** (ADR §4.3/§9): `orchestration-v2/progress-hub.js` — один
  `LISTEN gen_progress` на процесс, раздача клиентам книги внутри процесса (агрегат для `/generate/stream`,
  прежние события для `/progress-stream`), склейка NOTIFY одной книги за `ORCH_V2_PROGRESS_COALESCE_MS`
  (150 мс). Redis pub/sub `animastor:progress:*` для v2 больше не публикуется (`publishProgress` из v2-хоста убран).
- **Старый `GET /progress-stream`** v2-книги берёт генерационные события из того же слушателя; Redis-подписка
  осталась для VBook/импорта (pipeline-runner, bootstrap) и legacy-книг и для v2-книги больше не закрывает поток
  при недоступном Redis. `/regenerate`, `cancel-worker`, `cancel-generation`, `progress-panel` — без изменений.
- **Тесты:** `tests/orch-v2-generate-api.test.js` (16: успех, повтор `client_action_id` (последовательный и
  параллельный), `missing`/`all`, `from_current_scene`, 400, `layer_disabled`, стоп ×3 + чужая команда, 409
  `book_not_v2` ×4, агрегат, SSE «работа завершена → событие», SSE при недоступном Redis (оба стрима),
  SSE-переподключение, старый стрим без Redis pub/sub, старые имена); `orch-v2-observability` — строка
  предупреждения в `progress-hub.js`. Прогон `scripts/test-backend.sh --install-packages`: 4374 passing / 29 pending /
  0 failing, пакеты 10/10.

## Unreleased — stage166: worker logs always reach the owner (WLOG-2) + workflow model names follow the manifests

Owner decision 2026-11-07; ADR `animastor-docs architecture/ORCHESTRATION_V2.md` §8.5.
Branch `feat/worker-logs-owner` merged via `release/stage166` into `main`; deployed in the stage166
release (migration WLOG-2 runs at backend start).

- **stage166 (A):** `backend/ai/workflows` model names follow the install manifests — `img-qwen-image`
  node `1010 LoraLoaderModelOnly.lora_name` → `Wuli-Qwen-Image-2512-Turbo-LoRA-4steps-V3.0-bf16.safetensors`;
  `video-ltx-{1,2,3,4}p` node `141 UnetLoaderGGUF.unet_name` → `LTX-2.3-22B-distilled-1.1-Q4_K_M.gguf`
  (HF API tree: `size 17763015328`, sha256 `cfebeb7ac973230d61f6f51ba668c236587571461a4f57c72bb6d71ce1f75fbd`
  = manifest `video/ltx-2.3.json`). Guarantee test `tests/workflow-model-names-manifest.test.js`: every
  model-file `*_name` of a manifested workflow must be a `filename` dependency of that manifest;
  manifest-less `old_*` workflows are an explicit list; known exceptions are `KNOWN_EXCEPTIONS`
  (TODO + report link), never a skipped suite. Manifests: only derived fields — `baseline_sha256`
  recomputed for 5 artifacts, `revision` `2026.08.27-r1` → `2026.11.07-r1`; `@animastor/installer`
  0.2.8 → **0.2.9** (registry `dist.shasum 5ebe25137e91365ebb209effb7b9e900dbfeab0c`).
- **stage166:** `backend/package.json` → `"@animastor/installer": "^0.2.9"` + lockfile
  (`integrity sha512-PM29ECk8H4r9Ahu165rLLlheXLptBjXyThYKk6EpWcEIQF0WXH2u5Olqe6g6tUu4TwnlUxhmweH6ouNB/J0Tqw==`);
  `npm ci` installs 0.2.9 from the registry (no local copy).
- `storage/postgres/schema.js`: **WLOG-2** — `workers.log_shipping` default → `TRUE`, plus a one-time
  `UPDATE … WHERE revoked_at IS NULL AND log_shipping = FALSE` (logged with the row count). The
  update runs only while the column default is still `FALSE`, so an operator's later `false` is
  never re-flipped on restart. The column stays as the kill switch: `false` → ingest answers `204`
  without writing a byte.
- `repositories/worker-repo.js`: `createWorker` no longer derives the initial value from the
  workspace owner's `role` — every new worker starts with `log_shipping = TRUE`.
- `tests/worker-logs.test.js`: defaults are `TRUE` for tenant, admin-owned and system workers; the
  kill switch is exercised explicitly (set `false` → `204` + nothing on disk); the WLOG-2 column
  default is pinned; the access matrix is pinned — workspace owner `200`, platform admin `200`,
  `users`-grant holder `404`, `public`-policy participant `404`, anonymous `401`, both for
  `GET /api/v1/workers/:id/log` and `POST /api/v1/workers/:id/request-log`.

## Unreleased — orchestration v2, stage 2a: images (IU) on the gen core for `books.orchestration='v2'`

ADR animastor-docs `architecture/ORCHESTRATION_V2.md` (§12 «2a», §13 п.9); recon
`ORCHESTRATION_V2_RECON_IMAGE.md`. Branch `orch-v2/2a-image`; not deployed. **Needs
`@animastor/orchestration` 1.1.0** (this repo, `packages/`): publish it, then bump
`backend/package.json` to `^1.1.0` + lockfile — until then the backend keeps 1.0.0 from the
registry and the image layer of a v2 book answers 409 `v2_image_unavailable` (fail-closed).

- **stage165:** `backend/package.json` → `"^1.1.0"` (registry shasum `40722394495eb15f313af9acac8ac7e36589c6d5`),
  lockfile resolves the 1.1.0 tarball with the registry integrity; the image layer of a v2 book
  runs on the gen core.

- `orchestration-v2/image-ports.js`: `planUnits(image)` — one `iu_image` per scene unit
  (`units[]` + `dialogue_blocks[].units[]`, legacy order), `unit_key` = unit id, payload = the
  workflow of `image/iu-processor.buildIUWorkflow` (extracted from `processSingleIU`, no behaviour
  change; same bytes as the legacy dispatch), `input.part_hash` = sha256 of that workflow,
  `input.scene_parts`; `artifactPath` = `{OUTPUT_DIR}/{build}/{book}_{ch}_{sc}_{unit}.png` (the
  canonical IU file every reader serves); `onArtifactPlaced` drops the stale preview `…_pr…png`.
  No side effects at planning (no `image_units`, no Redis).
- `orchestration-v2/index.js`: audio + image ports by kind; PNG check threshold
  `ORCH_V2_MIN_LUMA_STDDEV` (default 2.0); `imageUnsupportedReason()` — `IU_IMAGE_VERSIONED` on, or
  a core without `inspectPng` → image refused.
- `/regenerate` of a v2 book: `worker_types` ⊂ {audio, image, video}; video → no work,
  `summary.skipped_unsupported` + `skipped_worker_types`; only video → 409
  `v2_layer_not_supported_yet`; image unavailable → 409 `v2_image_unavailable`; unknown type → 400;
  `tasks[]` one row per layer; `skipped_worker_types` = requested layers the command does not run
  (video + disabled in layer-config); `layer_disabled` lists the requested layers.
  `cancel-worker {task_id}` → `cancelled` = the command's layers.
- `progress-adapter`: the image layer has no merge — `total` = planned IUs.
- Tests: `orch-v2-image.test.js` (fake image worker over HTTP + player read routes),
  `orch-v2-image-isolation.test.js` (every legacy image point), `orch-v2-integration` (video → 409).

## Unreleased — fix (legacy): `cleanBookRedisKeys` covers the legacy key families of a book

reports/2026-11-06/orch-v2-1d-release.md §18: after `DELETE /api/v1/book/<id>` a book generated
through the legacy path kept 35 Redis keys — `artifact-manifest` (TTL −1), `assets` (TTL −1),
`fence-journal`, `fence-publish`, `intent`, `dispatch-intent`, `idempotency:ref`,
`idempotency:stage-epoch`, `job`, `result-processed`, `dispatch-completed`, `cancelled-workers`.
`helpers/redis-helpers.cjs` now has a MATCH pattern for each family, scoped to THIS book id
(formats taken from the writers; book id glob-escaped, percent-encoded where the writer encodes it):

- `animastor:assets:{book}:*` (asset-registry, no TTL);
- `animastor:artifact-manifest|fence-journal|fence-publish|fence-unrecoverable:{enc(book)}:*`
  (`fence-unrecoverable` has the same durable shape as the manifest and was unreachable too);
- `animastor:intent:{enc(book)}:*`, `animastor:dispatch-intent:*:{enc(book)}_*`
  (the receipt is keyed by `dispatch_id` first, the book lives inside the encoded job id);
- `animastor:idempotency:stage-epoch:{enc(book)}:*`;
- `animastor:job:*:{book}_*` — the hub dedup key is `job:{dispatch_id}:{job_id}`, so the old
  `job:{book}_*` pattern could never match (that is why the §18 `job` keys survived);
- `animastor:result-processed:{book}_*`, `animastor:dispatch-completed:{book}:*`,
  `animastor:cancelled-workers:{book}`.

`animastor:idempotency:ref` is **not** a raw pattern: the ref is the ownership index of the
7-day completion marker (Stage 118 · B1), so it is released together with claim + marker by
`queue-idempotency.releaseClaimsForBook` — via the new `options.releaseClaims` of the helper,
passed only by `services/book-deletion.cjs` (the book is gone). The cache-clear route keeps the
default: it releases claims only AFTER the hub lane clear (Stage 116/118 ordering).

`book-deletion.cjs` re-arms `cancelled-workers:{book}` (1 h TTL) right after the purge, so the
cancellation signal still reaches a running VBook agent. Tests:
`tests/book-cleanup-legacy-key-families.test.js` (two books + a prefix-neighbour book; only the
deleted book reaches 0; no global pattern; glob escaping; paired ref/claim/marker release).

## Unreleased — orchestration v2, stage 1d: `@animastor/orchestration` 1.0.0 from the registry

- `backend/package.json`: `"@animastor/orchestration": "^1.0.0"` (published 2026-11-06, shasum
  `780370157265e203c84c8903f8d7e6ee3832ac18`); `backend/.npmrc` (`install-links`) removed; the lockfile
  resolves the registry tarball with its integrity. The image builds from the `./backend` context again.

## Unreleased — orchestration v2, stage 1c: tails of 1b (scope `from_current_scene`, cache clear)

ADR animastor-docs `architecture/ORCHESTRATION_V2.md` (§11.1, §13 п.8). Branch `orch-v2/1c`; not deployed.

- `/regenerate` of a v2 book with `scope: from_current_scene` (+ `chapter_id`, `scene_id`) is expanded
  in the route into `{level:'scenes', scene_ids}` — book order, from the current scene to the last one
  (the legacy `services/gen-scope.scopeBounds`); unknown scene → 404 `scene_not_found`, missing ids → 400.
  Core: `scope.level='scenes'` + migration `003-scope-scenes`.
- `DELETE /api/v1/book/:id/cache` of a v2 book never calls the hub (no `/queue/clear`, no legacy claim
  release): the book's gen commands / jobs are cancelled first (`orchV2.cancelBook`), then the cache is
  wiped; answer `{cleared, orchestration:'v2', hub_skipped, commands_cancelled, jobs_cancelled}`.
  Legacy books: unchanged.
- Tests: from_current_scene and cache clear (integration), window-generator isolation (legacy-isolation).
- Fix (legacy, stage 1d, owner decision): `services/window-generator.cjs` — `let chunkCount = 0;` was
  inside the comment line «— 3. Create chunks…» since 779cc3e, so a legacy book's next window threw
  ReferenceError right after `saveChunk` (no placeholder, no scene counters). Split into two lines; the
  isolation test's legacy control now expects the placeholders and the counters.

## Unreleased — orchestration v2, stage 1b: audio on the gen core for `books.orchestration='v2'`

ADR animastor-docs `architecture/ORCHESTRATION_V2.md` (редакция 06.11). Branch `orch-v2/1b`; not
deployed; `@animastor/orchestration` 1.0.0 consumed from `packages/` (`file:` link +
`backend/.npmrc install-links=true`) until the owner publishes it.

- Master flag `ORCH_V2_ENABLED` (off by default): migration + sweeper + local runner + `/internal/gen/*`
  only when on, with `ORCH_V2_UPLOAD_SECRET` (>= 32 bytes) and ffmpeg present (`src/orchestration-v2/index.js`).
- Audio ports (`src/orchestration-v2/audio-ports.js`) call the existing code: vbook `collectScenes`,
  `audio/segments.buildSegments`, `audio/generation.buildMergedDialogueWorkflow` /
  `buildSegmentWorkflow` (extracted from `sendPerSegmentAudio`, legacy payload byte-identical),
  `artifactNaming`, `audio/pipeline.buildSceneAudio`, `placeholder-marker.clearPlaceholderMarker`.
- Routes for v2 books: `/regenerate` (audio only; image/video → 409 `v2_layer_not_supported_yet`),
  `cancel-generation`, `cancel-worker` (type / `task_id` = `command_id`), `PUT layer-config`,
  `progress-panel` (same response contract), progress-stream (NOTIFY → existing Redis channel),
  book deletion (gen_* + `.incoming`, hub untouched). Internal: `POST /internal/gen/claim`,
  `POST /internal/gen/beacon` (x-api-key required), `PUT /internal/gen/jobs/:id/result`,
  `POST /internal/gen/jobs/:id/error` (Bearer upload token). Legacy books: unchanged.
- Legacy isolation — one predicate `orchestration-v2/book-flag` (fail-closed): command gate,
  reconcile phases A/B1/B2/C1/C1b/C2/C4/C8/D, scheduler, scene window, gpu-retry-policy,
  startup-resume, window-generator skip v2 books.

## Unreleased — audio: `ready` means a fenced GPU commit, not a file

**Fixed (2026-11-04, `ba_1788172242081` / `ch-5e5a8c76` / `sc-4bb85e02`):** a scene whose
audio was a 10.85 s silent placeholder (87 021 B, `max_volume: -91.0 dB`) was reported `ready`
with `worker_id = NULL`; every “audio” command answered `already_ready` / `already_done` and no
GPU job was ever created.

- Added an explicit placeholder sidecar (`<canonical>.placeholder.json`) written by
  `generateSilentAudio`; a marked file is never treated as real audio.
- Added `validation.isSceneAudioCommitted()`: `ready` now requires the scene’s committed chunk
  artifact(s) of the current generation, a valid canonical file without a placeholder marker,
  and a `ready` asset record. `generateSceneAudio`, the completion callback and the
  `AUDIO_ALREADY_DONE` guard all use it; the guard resets a `DONE` record that no commit backs.
- Removed the `size > 8192 B ⇒ register as ready` safety branch in
  `services/placeholder-audio.js`; an existing file is left untouched and **not** registered as
  ready. `replacePlaceholderWithRealAudio` refuses marked placeholders and requires a
  `{ committed: true }` proof before upgrading a `stale`/`pending` record.
- The `already_ready` fast path no longer writes `audio_status: 'ready'` for chunks that do not
  exist on disk.
- Docs: `docs/audio/ready-semantics.md`. Data cleanup (not executed):
  `scripts/fix-fake-ready-audio-20261104.sql`.
- `hasRealAudio` (reconcile / scene-window / scene-restoration) uses the same predicate:
  `status='ready'` **and** `isSceneAudioCommitted` — an old placeholder without a sidecar under a
  `ready` row is not real audio (integration A+B).
- Publishing real audio (merge / recovery / single-chunk fallback) over a placeholder clears its
  sidecar marker — otherwise the scene would read `placeholder_marker` forever (integration A+B+C).
  Note: the commit proof is the chunks on disk — `KEEP_AUDIO_CHUNKS` must be set wherever this
  backend runs (code default: off).
- Ships in `@animastor/orchestration` **0.3.4** (together with the unpublished 0.3.3 hub-sweep fix).
- Tests: `backend/tests/audio-placeholder-ready.test.js`, `backend/tests/worklist-rebuild.integration.test.js`
  (real-audio fixture now carries its chunk; new case: `ready` row + canonical file without chunks).
