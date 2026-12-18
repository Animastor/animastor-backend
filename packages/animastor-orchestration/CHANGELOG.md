# Changelog

## 2.4.0 (2026-12-18, опубликован 18.12.2026)

Minor: выдача задачи по профилю воркера (animastor-docs `architecture/IMAGE_REFERENCES.md` §8.1, Р1/Р4 изменено 18.12.2026). Без миграции.

- **`claimNext({…, profiles})`**: задачу с `input.requires_profile` получает только воркер, назвавший этот профиль установки
  в claim (воркер 3.1.0 → gpu-hub v0.4.12). Задачи без `requires_profile` — как раньше, любому воркеру своего типа.
  Воркер без списка (старше 3.1.0) считается узлом только с базовым профилем: задачи с `requires_profile` ему не выдаются.

## 2.3.0 (2026-12-17, не опубликован)

Minor: автореференсы изображений внутри команды картинок (animastor-docs `architecture/IMAGE_REFERENCES.md` §5, этап 2).
Механика голоса (2.1.0–2.1.1) обобщена на слой `image`. Без миграции.

- **План `image` обычной команды** может вернуть `{units, waits, skipped}`: единицы `image_reference` с `unit_key`
  `auto-…` (другие `image_reference` в обычной команде — `bad_plan`), `waits` — живые автозадачи (`_image_refs`,
  `<hero.look>`), к которым команда присоединяется, `skipped` — сцены с причиной.
- **Переход после автозадачи** (принята или окончательно провалилась): каждая активная команда со слоем `image`
  перепланирует свой scope с `ctx.afterRef` / `ctx.afterUnit`; берутся кадры, следующая автозадача (кандидат или реф
  облика после портрета), ожидания и пропуски. Без `force` готовые кадры не повторяются (`part_hash`). Живым задачам
  кадров той же сцены обновляется `scene_parts` / `scene_hash`: сцену закрывает последний приём. Ошибка планировщика —
  событие `image_ref_stage_plan_failed`, приём не откатывается.
- **Блокировка** `lockImageRefs` на `(book, hero.look)`, порядок прежний: реф → команды → задача; гонка присоединения
  закрыта так же, как у голоса (событие `image-ref-wait code=resolved_at_join`).
- **`ctx` планировщика**: добавлены `force` и `layers` команды.
- **Порт `onJobFailed(job, {db})`** (необязательный): окончательный провал, до перехода; ошибка порта откатывается отдельно.
- **`input.asset_meta`** единицы кадра копируется в `scene_assets.metadata.gen_parts[unit_key]`; поля ядра важнее.
- **Страховка** `skipped_image_reference_wait_lost`: порт `scopeScenes(…, 'image')` (пустой список — проверки нет).
- Тесты `test/gen/auto-image-ref.test.js` (8); в `image-reference.test.js` запрет проверяется на ручном `unit_key`.

## 2.2.0 (2026-12-11, не опубликован)

Minor: kind `image_reference` — портрет-референс облика героя (animastor-docs `architecture/IMAGE_REFERENCES.md`,
этап 1, решения владельца Р1–Р19). Миграция `007-image-reference` (только CHECK-ограничения, без данных).

- **Kind `image_reference`:** executor `gpu:image`, слой `image`, **не** ассет сцены (`NON_SCENE_KINDS`, как
  `voice_reference`): приём не пишет `scene_assets`. Таймаут по умолчанию 15 мин (`TIMEOUT_MS`, ADR §4.4 — не меньше
  5 мин из-за холодного старта). Результат проверяется как PNG (`validatePng`, тот же порог яркости, что у `iu_image`).
- **Команда `image_reference`:** `layers` строго `['image']`, `scope = {level: 'book', image: {…}}` (`image` —
  непрозрачные данные хоста ≤ 16 КиБ, как `scope.voice`); layer-config книги не применяется
  (`util.REFERENCE_COMMAND_KINDS`). Такая команда планирует только единицы `image_reference`; любая другая команда
  единицы `image_reference` планировать не может (автопортрет в команде картинок — этап 3).
- **Переход «серия»:** задача `image_reference` принята **или окончательно провалилась** → каждая активная связанная
  команда `image_reference` перепланирует свой scope на той же транзакции:
  `planUnits(book, scope, 'image', {db, kind, afterRef: <hero.look>, afterUnit: <unit_key>})`. Хост возвращает
  следующего кандидата серии (2-й — только если 1-й не `approved`, Р14) или ничего. Берутся только единицы
  `image_reference` того же `scene_id`. Ошибка планировщика — событие `error code=image_ref_stage_plan_failed`
  (SAVEPOINT), приём / провал задачи она не откатывает. Повтор попытки (retry) переходом не считается.
- Миграция 007 переопределяет `gen_jobs_kind_check`, `gen_jobs_kind_executor_check`, `gen_jobs_layer_kind_check`,
  `gen_commands_kind_check` с теми же именами (приём 005); идемпотентна.
- Тесты `test/gen/image-reference.test.js` (10): задача и команда, проверка слоёв и scope, запрет чужих единиц,
  claim / приём без `scene_assets`, переход серии после приёма и после окончательного провала, ошибка планировщика,
  невалидный PNG, миграция 007, константы. `default-v2.test.js`: 007 идёт сразу за 006.

## 2.1.1 (2026-12-06, не опубликован)

Patch: гонка присоединения к auto-задаче голоса (reports/2026-12-06/auto-voice-reference-stage1.md, «Известные
ограничения»). Без миграции.

- **Причина.** План аудио видел auto-задачу живой, а между этим SELECT и `linkSceneLive` её могли принять / окончательно
  провалить: привязка не находила живой задачи, команда завершалась без сцен этого голоса, без пропуска и ошибки.
  Обратный случай: приём читал связанные команды до блокировки задачи и не видел команду, привязавшуюся, пока он ждал.
- **Сериализация на голос.** `util.lockVoices` — `pg_advisory_xact_lock` по `(book, voice)`. Порядок блокировок
  везде: **голос → команды `FOR SHARE` → задача `FOR UPDATE`**. Приём (`finishAcceptInner`) и `failAttempt`
  auto-задачи берут блокировку голоса первой (до чтения команд). `createCommandTx` после плана аудио и **до вставки
  своих задач** берёт блокировки голосов из `waits` и перечитывает статус: живая → присоединение (переход `voice`
  её приёма увидит команду); уже принята / провалилась → тот же переход для этой команды в её транзакции
  (`planUnits(…, {afterVoice})`: чанки, следующий кандидат или `skipped`). Событие `voice-wait code=resolved_at_join`.
- **Страховка инварианта** в `sweeper.finishCommands`: команда со слоем `audio` (не `voice_reference`, без отменённых
  задач) перед завершением — сцены её области из необязательного порта `scopeScenes(book, scope, 'audio')` без
  аудио-задачи команды, без пропуска и без готового аудио → `skipped_voice_wait_lost` + событие
  `error code=voice_wait_lost scenes=…`. Без порта проверка не выполняется.
- Порт `scopeScenes` (необязательный); `createSweeper({ports})`; поля лога `voice`, `skipped`, `scenes`.
- Тесты `test/gen/auto-voice.test.js`: гонка «принята» / «провалилась» между планом и присоединением (хук
  планировщика), приём, начатый после присоединения, ждёт команду; страховка и её исключения. Без правки 4 из
  них падают.

## 2.1.0 (2026-12-06)

Minor: автореференс голоса (animastor-docs `architecture/AUTO_VOICE_REFERENCE.md`, решения владельца 06.12).
Команда аудио, которой не хватает референса голоса, сама создаёт его кандидатов и озвучивает сцены этого
голоса после закрепления. Без миграции: ожидание держит сама auto-задача, привязанная к команде
(`gen_command_jobs`), — команда не завершится, пока она жива.

- `checkUnit`: команда, отличная от `voice_reference`, может планировать единицы `voice_reference` только в слое
  `audio` и только с `unit_key` `auto-…` (`util.AUTO_VOICE_PREFIX`, `isAutoVoiceUnit`); грамматика после
  префикса — хоста. Дедуп между командами — существующий частичный уникальный индекс живых задач.
- Переход `voice`: auto-задача принята **или окончательно провалилась** → каждая активная команда, связанная с ней
  (не `voice_reference`, со слоем `audio`, слой включён), перепланирует аудио своего scope на той же транзакции:
  `planUnits(book, scope, 'audio', {db, kind, afterVoice: <voice id>})`. Хост возвращает чанки сцен, которые
  теперь можно озвучить, следующего кандидата серии и `skipped` со своей причиной. Ошибка планировщика
  записывается событием `error code=voice_stage_plan_failed` (SAVEPOINT) и не откатывает приём / провал задачи.
- `failAttempt` берёт связанные команды `FOR SHARE` до строки задачи (порядок блокировок приёма и `cancel`) и при
  окончательном провале auto-задачи вызывает переход `voice` в той же транзакции. Повторяемая попытка
  (retry) переход не вызывает.
- `createCommand`: `skipped` из объектной формы плана записываются для любого слоя (раньше — только видео);
  `waits` плана аудио — `{chapter_id: '_voices', scene_id: <голос>}`: команда присоединяется к живой
  auto-задаче голоса (`linkSceneLive` с видом `voice_reference`), не создавая единицу с тем же ключом (так
  повтор уже принятого кандидата невозможен даже в гонке). То же в переходе `voice`.
- Отмена, retry policy, lease, таймауты — без изменений.

## 2.0.0 (2026-11-28, не опубликован — готов к публикации)

Major: удалена legacy-оркестрация 0.3.x (animastor-docs `ORCHESTRATION_V2.md` §12 этап 4, шаг 7).

- Удалён `src/legacy/` целиком (32 файла): dispatch / reconcile / lease / FSM, порты O-2…O-10, host-bindings,
  фасад оркестратора, пространство `runtime` (вкл. `workerHealth` — он теперь в хосте backend).
- Корень пакета экспортирует только `gen` (ленивый геттер). Прежние корневые экспорты (`ports`,
  `bindHostModules`, `runtime`, фасад, `createRuntimeResultConsumer`) — удалены: это ломающее изменение API.
- `gen.createCommand` больше не читает `books.orchestration`: `409 book_not_v2` убран. Все книги — v2
  (миграция `006-default-v2`); колонка остаётся следом миграции.
- Зависимостей нет (`@animastor/contracts`, `@animastor/generation`, `music-metadata` нужны были только legacy).
- Тесты пакета — только `test/gen/*` (`npm test`); скрипт `test:gen` убран. Удалены 6 тестов legacy и
  `test/test-bindings.js`, `test/mocks/`.

## 1.4.4 (2026-11-27, не опубликован — готов к публикации)

Patch: layer-config книги хранится в PG хоста (`book_layer_config`, animastor-docs `ORCHESTRATION_V2.md` §11.1);
legacy-рантайм больше не знает Redis-ключ layer-config. Код `gen/*` (v2) не менялся: v2 получает
`isLayerEnabled` от хоста, как и раньше.

- **O-10 `LayerConfigPort`:** контракт сокращён до одной операции `get(redis, bookId)` (`redis` хост игнорирует).
  `restoreFromBooks` убран из `OPS` — `setLayerConfigPort` больше его не требует.
- **reconcile PHASE C6** (восстановление Redis-ключей layer-config из `book.json`) удалена: Redis-копии нет.
- **Сырые чтения Redis-ключа layer-config** переведены на порт: `command-gate.getLayerConfig`
  (и реэкспорт `runtime-scheduler`), `scene-window` (`isWindowComplete`, `isSceneWindowDone`, `startScene`),
  порог застоя видео в reconcile. Флаги слоёв читаются так же (`*_enabled !== false`); порог застоя видео
  теперь учитывает `video_timeout_minutes` и для книги без сохранённого конфига (дефолт 60 мин хоста).
- Таблица `book_layer_config` — в хост-миграциях backend (`schema.js`), не в `gen/sql`: пакет её не читает
  и не пишет; миграции `007` в пакете нет.
- Совместимость: хост, собранный под этот релиз, работает и с 1.4.3 (адаптер хоста пока отдаёт заглушку
  `restoreFromBooks → 0` для порта 1.4.3; убрать при подъёме backend до `^1.4.4`).

## 1.4.3 (2026-11-27, опубликован)

Patch: `listenProgress` переживает обрыв соединения PG (animastor-docs `ORCHESTRATION_V2.md` §9 «Доставка»).
Сигнатура совместима: второй аргумент необязателен, прежние вызовы работают как раньше.

- На выделенном клиенте `LISTEN gen_progress` висит обработчик `'error'`: обрыв соединения (рестарт PG,
  `pg_terminate_backend`, сеть) больше не превращается в необработанное событие `'error'` и не роняет процесс.
- При `'error'` / `'end'` клиент возвращается в пул с ошибкой (`release(err)` — пул его уничтожает), затем
  переподключение с паузой `1 → 2 → 5 → 10 → 30 с`, дальше 30 с (`DEFAULT_RELISTEN_DELAYS_MS`, переопределяется
  `opts.delaysMs`), и `LISTEN` заново. Неудачная попытка (нет соединения) — следующая пауза.
- `opts.onReconnect()` — после успешного повторного `LISTEN`: уведомления, отправленные во время обрыва, потеряны,
  хост перечитывает состояние. `opts.onDisconnect(err)` — один раз на потерю живого соединения (не на каждую
  неудачную попытку).
- `close()` останавливает переподключения (в том числе во время паузы) и отпускает текущий клиент; сломанный
  клиент отпускается с ошибкой.
- Ручка получила `connected()` и `pid()` (pid backend-соединения слушателя — диагностика и тесты).
- Первое подключение по-прежнему бросает ошибку вызывающему.
- Состояние слушателя хранится на каждое получение клиента из пула, а не на самом клиенте; при штатном `close()`
  обработчики снимаются — исправный клиент возвращается в пул чистым и может снова стать слушателем (тест: 15
  открытий/закрытий на одном пуле с `max: 10`).
- Тест `test/gen/listen-reconnect.test.js` (реальный PG тестового стека, 7 кейсов): `pg_terminate_backend` →
  процесс жив → `onReconnect` → `NOTIFY` снова доходит; два обрыва подряд; неудачное переподключение; `close()` в
  паузе и в работе — ни одного клиента не остаётся занятым; многократное открытие на одном пуле.

## 1.4.1 (2026-11-17, unpublished)

Только зависимость: `@animastor/generation` ^0.3.0 (VBook 4, шаг 3 — реестр инвалидации на героях).
Кода оркестрации изменение не касается.

## 1.4.0 (2026-11-12, unpublished) — kind `voice_reference`

Основание: animastor-docs `architecture/VOICE_REFERENCES.md`. Minor: прежние порты не меняются.

- **Kind `voice_reference`** — кандидат референса голоса героя (или нормализация загруженного файла)
  на аудио-воркере: executor `gpu:audio`, слой `audio`, таймаут 15 мин. Не сценовый ассет: приём
  не пишет `scene_assets`, переходов стадий нет (`NON_SCENE_KINDS`).
- **Команда `kind: 'voice_reference'`**: `layers: ['audio']`, `scope = {level:'book', voice:{…}}`
  (`voice` — непрозрачные данные хоста, ≤ 16 КиБ); layer-config книги не применяется. Планировщик
  получает `planCtx.kind`; команда `voice_reference` принимает только units `voice_reference`, другие
  команды — только прочие kinds (`bad_plan`).
- **Миграция `005-voice-reference`** — новые определения `gen_jobs_kind_check`,
  `gen_jobs_kind_executor_check`, `gen_jobs_layer_kind_check`, `gen_commands_kind_check` (имена прежние,
  идемпотентно).
- **WAV-валидатор** `createWavValidator` / `media.inspectWav`: RIFF/WAVE, PCM s16, непустой `data`,
  не тишина (RMS по PCM, без ffmpeg). `createDefaultValidateResult` диспатчит `voice_reference` → wav.
- Экспорт `KINDS`.

## 1.3.0 (2026-11-09) — этап 3a: видео (`video_group` + `video_merge`)

Основание: ADR `ORCHESTRATION_V2.md` §6.3, §6.5, §8.1, §13 п.11. Minor: порты 1.0–1.2 не меняются,
новое — дополнительно (лишний аргумент `ctx`, объектная форма ответа планировщика video, порт `inputFiles`).

- **Планирование на транзакции.** `planUnits(book, scope, layer, ctx)`, `ctx.db` — клиент транзакции
  команды или приёма. Слои audio / image планируются и вставляются первыми, video — последним, чтобы
  планировщик видел только что созданные работы этой же команды.
- **Ответ video `{units, waits, skipped}`.** `waits` — сцена ждёт живые `iu_image` / `audio_chunk` /
  `audio_merge`: команда присоединяется к ним (`gen_command_jobs`), группы появятся переходом.
  `skipped` — `{chapter_id, scene_id, reason: 'skipped_*'}` → `summary[reason] = [scene_id…]` и таблица
  **`gen_command_skips`** (миграция `004-command-skips`, insert-only — приём не обновляет `gen_commands`).
  `progress().commands[].skipped`.
- **Переходы (§6.3).** `audio_chunk → audio_merge` также для видео-команд, ждущих это аудио;
  `audio_merge → ступень video`; `iu_image → ступень video`; `video_group → video_merge` по
  `input.merge_parts` (все части плана сцены `done` с тем же `part_hash`, ни одной живой), иначе прежнее
  правило. Ступень video уважает `part_hash` готовых групп; все группы готовы, склейки для этого контента
  нет → только `video_merge` (и при создании команды без `force`).
- **Хуки.** `onArtifactPlaced(job, finalPath, {db, meta})`: `db` — транзакция приёма, `meta` — то, что
  `runLocal` вернул рядом с `{path}`.
- **Входные файлы (§8.1).** Необязательный порт `inputFiles(job)` → `[{name, path, sha256, bytes}]`;
  задача выдачи несёт `input_files: [{name, sha256, bytes}]`; `orch.openInput(jobId, attempt, token, name)`
  — тот же токен, только текущая `running`-попытка (`409 stale_attempt`), только имена из списка (`404`),
  байты = sha256 снимка (`409 input_changed`).
- Тесты: `test/gen/video.test.js` (10).

## 1.2.0 (2026-11-07) — наблюдаемость v2 (О3)

Основание: `reports/2026-11-07/orch-v2-image-scene-run.md` О3 и «мелочи». Minor: только
добавления, контракт портов 1.0.0 не меняется.

- **Строки `[gen-v2]`** через порт логгера (`createOrchestration({ logger })`, метод `info`,
  иначе `log`; без логгера — молча): `command-created` (book, command, layers, scope,
  jobs_created/joined/skipped_ready, existing для повторного клика), `claim` (job, kind,
  unit_key, attempt/max_attempts, worker_id, ms), `accept` (sha256, bytes, width/height,
  idempotent, stage_jobs_created, ms приёма, run_ms от claim), `error` (каждая неудачная
  попытка: error_class, job_status, retry; 409 — `code=stale_attempt`), `requeue`
  (возврат в очередь, delay_ms), `command-finished` (status, done/failed/cancelled, run_ms).
  Печатаются только поля из белого списка (`gen/log.js` `FIELDS`): токены загрузки, пути
  файлов и параметры задач в строки не попадают. Форматер — `gen.formatGenEvent`.
- Ядро `src/gen` больше не вызывает `console` само: `sweeper`/`local runner` пишут ошибки
  через тот же порт (по умолчанию `createOrchestration` по-прежнему берёт `console`).
- **`scene_assets.width/height`** для изображений: размеры из PNG-валидатора сохраняются в
  `gen_parts[unit_key]` и в строке сцены при `ready` (размер файла `path`, т. е. первой
  части); для финальных видов — `COALESCE` из результата проверки, если он их знает.
- **Права принятых файлов 0644** (как у legacy); временный файл в `.incoming` — 0640.

## 1.1.0 (2026-11-07) — этап 2a: изображения (`iu_image`)

ADR `architecture/ORCHESTRATION_V2.md` (§4.3, §7, §12 «2a», §13 п.9). Minor: только
добавления, контракт портов 1.0.0 не меняется (новые поля юнита опциональны).

- **Проверка PNG** (`media.inspectPng`, `defaults.createPngValidator`; порт по умолчанию
  для `iu_image`): сигнатура, IHDR первым, CRC каждого чанка, IDAT, IEND; ширина и высота
  в 1…16384; поток пикселей распаковывается ровно в размер из IHDR; **не пустой кадр** —
  стандартное отклонение яркости по выборке пикселей ≥ `minLumaStddev` (по умолчанию
  `2.0` по шкале 0…255; чёрный / однотонный кадр = 0). Причины отказа: `not_png`,
  `truncated`, `bad_crc`, `no_ihdr`, `bad_dimensions`, `bad_header`, `no_idat`, `no_iend`,
  `corrupt_data`, `blank_frame` → `invalid_result` (один повтор, затем failed — как
  тишина у аудио). Чересстрочные и < 8 бит — только структурная проверка
  (`flat_check: 'skipped'`). 1.0.0 проверяла только сигнатуру.
- **Пропуск готового по части** (`input.part_hash`): без `force` юнит пропускается, если в
  `scene_assets.metadata.gen_parts[unit_key].part_hash` той же сборки записан тот же хэш
  (строка не `stale`). Приём сохраняет `part_hash` в запись части. Юниты без `part_hash`
  (аудио) — прежнее правило по `scene_hash` сцены.
- **Готовность сцены без склейки** (`input.scene_parts = [{unit_key, part_hash}]`): приём
  части, закрывающий набор, ставит строке сцены `ready` + `sha256` (манифест
  «unit_key:sha256» по порядку) + `job_id` + `path` (файл первой части) + `format`
  (`png`); незакрытый набор → `pending`, `sha256`/`job_id` = NULL. Параллельный приём
  двух частей одной сцены сериализуется блокировкой строки.
- `cancel({commandId})` дополнительно возвращает `layers` остановленной команды.
- `src/gen` может использовать встроенный `zlib` (граница зависимостей).
- **legacy** (`src/legacy/runtime/scene-window`): `initSceneWindow`, `slideWindow`,
  `trySlideWindowOnComplete`, `reconcileWindowStatuses`, `restoreChunkStatusForScene` для
  v2-книги ничего не делают (тот же предикат `isV2Book`, fail-closed) — read-repair
  chunk-статусов по файлам и сдвиг окна больше не пишут legacy-ключи v2-книги
  (`POST /book/:id/generate-next`).

## 1.0.0 (2026-11-06) — первая публикация: оркестрация v2, ядро `gen` (этапы 1a–1c)

Опубликованный пакет: `src/` (`src/gen` с миграциями `sql/001–003`, `src/legacy` — код 0.3.x),
README, LICENSE, CHANGELOG; `test/` и фикстуры в пакет не входят. Ниже — по этапам.

### Этап 1c: scope `scenes`

ADR `architecture/ORCHESTRATION_V2.md` (редакция 06.11, §11.1, §13 п.8).

- `scope.level = 'scenes'` — `{level:'scenes', scene_ids:[…]}` (непустой список, порядок
  сохраняется, дубли отбрасываются; `chapter_id` / `scene_id` к нему не применяются).
  Так хост передаёт «с текущей сцены до конца», развёрнутое в порядке книги.
- `sql/003-scope-scenes`: CHECK `gen_commands_scope_check` пересоздаётся под тем же именем
  с уровнем `scenes` (NULL-безопасно); `ADD_CHECK` из 001 старое определение не возвращает.

### Этап 1b: gen_command_jobs, build_id/layer, отмена по слою

ADR `architecture/ORCHESTRATION_V2.md` (редакция 06.11, §4.2a, §6.3–6.4, §7, §13.6).

- `sql/002-command-jobs` (поверх 001, идемпотентно): `gen_jobs.build_id` NOT NULL (из
  `input.build_id`), `gen_jobs.layer` NOT NULL + CHECK, `gen_commands.summary`, таблица
  `gen_command_jobs` (PK, FK, бэкфилл).
- Присоединение — явной связью; прогресс и завершение команды — только по `gen_command_jobs`.
- `cancel({bookId, layer})` (аудио снимает и `audio_merge`); отмена по executor удалена;
  `cancel({commandId})` не трогает работы, нужные другой активной команде.
- Ступени §6.3 — только при связанной активной команде со слоем; новая работа связывается со всеми такими.
- `invalid_result` — один повтор на работу (считается по классу), затем failed.
- `purgeBook(pool, bookId)`; `progress(bookId, {finishedWithinMs})`; опциональный порт
  `onArtifactPlaced(job, path)`; `retryPolicy(kind, cls, attempt, {previousErrorClass})`.
- legacy: единый предикат `persistence-port.isV2Book` (опциональная операция порта
  `orchestration.isV2Book`, fail-closed) — command gate, reconcile, scheduler, scene window
  пропускают v2-книги.

### Этап 1a (2026-11-05): ядро `gen` + схема PG

ADR: animastor-docs `architecture/ORCHESTRATION_V2.md` (§3, §4, §6–§10, §13). Без
подключения к роутам backend, без выкатки.

#### Changed (breaking только по раскладке файлов)

- Весь код 0.3.x перенесён без изменений логики в `src/legacy/`
  (`legacy/host`, `legacy/orchestration`, `legacy/runtime`, `legacy/index.js`).
  Корень `src/index.js` экспортирует тот же API, что 0.3.5 (дескрипторы свойств, ленивые
  геттеры сохранены), плюс новое пространство `gen`. Глубокие импорты
  `src/runtime/*` / `src/orchestration/*` → `src/legacy/runtime/*` / `src/legacy/orchestration/*`.

#### Added — `gen` (src/gen/)

- `migrate(pool)` — идемпотентная миграция (`sql/001-gen-core.js`): `gen_commands`,
  `gen_jobs` (ADR §4.1–4.2; CHECK по статусам / kind / executor / связке kind↔executor /
  lane; partial UNIQUE «одна живая работа на юнит»; `UNIQUE(book_id, client_action_id)`;
  индексы выдачи, сторожа, прогресса), `books.orchestration` (`legacy`|`v2`, default
  `legacy`), `workers.current_job_id`, `scene_assets.job_id` / `sha256`.
- `createOrchestration({pool, ports, uploadSecret, outputDir, sharedLimit, …})`:
  `createCommand`, `cancel`, `claim`, `beacon`, `acceptResult`, `acceptError`,
  `sweepOnce` / `startSweeper` / `stopSweeper`, `runLocalOnce` (executor `local`),
  `progress`, `listenProgress` (`LISTEN gen_progress`).
- Порты (`ports.js`, проверка при инициализации): `planUnits`, `buildPayload`,
  `artifactPath`, `validateResult`, `runLocal`, `laneFor`, `timeoutFor`, `retryPolicy`;
  опционально `maxAttemptsFor`, `isLayerEnabled`. Значения по умолчанию: политика повторов
  = `gpu-retry-policy.cjs:50–53`, таймауты = media-registry, `makeLaneFor` = логика
  `gpu-dispatcher.js:213–222`, `createDefaultValidateResult` (mp3 magic + длительность по
  кадрам + RMS-тишина через ffmpeg, порог параметром; png / mp4 magic).
- Зависимостей не добавлено: pg-клиент передаёт хост (`pg` — только devDependency тестов).

#### Tests

- `npm run test:gen` — 43 теста на стеке animastor-test (чистая схема на тест; 1 тест реального ffmpeg-декодера пропускается без ffmpeg). Legacy-набор
  `npm test` без изменений (59).

## 0.3.5 (2026-11-05) — утечка квоты диспатча, reconcile не понижает закоммиченное

Основание: `reports/2026-11-05/live-check-A-B-C.md` §6, §10 и
`reports/2026-11-05/reconcile-quota-leak.md` (BA `ba_1788172242081`: «Вся книга» встала
после 4 сцен, `animastor:runtime:active-audio` = 8/8 без единого job, 13 сцен с
закоммиченным аудио сброшены в `stale`, строка в Генераторе пропала). Описание:
animastor-docs `02-orchestration/DISPATCH_QUOTA_AND_RECONCILE.md`.

### Fixed

- `dispatch-engine.dispatchStage`: исход executor'а `completed` **без jobs**
  (`already_done`, `recovered_via_completeChunk`, `cache_hit`, `scene_not_found`, …)
  теперь финализируется (`finalizeDispatch` outcome `success`, reason
  `completed_without_jobs:<reason>`) — meta + lease + занятый слот квоты снимаются одним
  Lua-claim. Раньше они висели до stale-lease recovery (~31 мин). Повторная финализация
  идемпотентна. Поле `completed` теперь возвращается наверх (планировщик считал такие
  исходы ошибками).
- `dispatch-engine`: после `dispatched:true` meta помечается `jobs_enqueued` (CAS-скрипт,
  без воскрешения уже финализированной meta).
- `scene-orchestrator`: `AUDIO_ALREADY_DONE` (DONE + коммит) завершает стадию через
  `completeStage` под живым dispatch (handler → version gate → PG ready + asset READY),
  а не просто «пропускает»; recovery `completeChunk` вызывается с живым `dispatchId`
  (раньше литерал `'stale-recovery'` → `COMPLETE-STAGE Rejected … stale_dispatch`).
- `reconciliation-engine` `RELEASE_STALE_LEASE`: стадия с подтверждённым коммитом
  текущего поколения (PG `ready` + `isSceneAudioCommitted`) не помечается DIRTY (нет bump
  эпохи и PG stale) — только освобождение lease/квоты и повтор READY в Redis.
- `counter-reconciliation`: перед сверкой — поиск фантомных диспатчей (lease+meta без
  `jobs_enqueued`, без job в хабе (`animastor:running` / `animastor:queue:*`), старше
  2 мин, замечен на двух прогонах подряд) → `cancelActiveDispatch` (`phantom_dispatch`);
  счётчик сверяется с оставшимися живыми lease.

### Added

- `runtime-scheduler`: backpressure при отсутствии живых воркеров типа в любом scope →
  `blockStageNoWorker` (задача `blocked`, «нет воркера»); исходы без движения
  (не dispatched / не completed / не capacity) копятся — ≥3 попыток и ≥5 мин →
  `command-gate.failStageNoProgress` (задача `failed`, `error_class=no_progress`,
  `error_code=<последняя причина>`).
- `worker-health.getAnyAliveCount`; `command-gate.noteNoProgress / clearNoProgress /
  failStageNoProgress`; `counter-reconciliation.sweepPhantomDispatches`;
  `reconciliation-engine.isStageCommittedReady`; `dispatch-engine.markDispatchJobsEnqueued`.

### Host contract (ломающее для хоста: новая обязательная операция порта)

- `ProgressEventsPort.failSceneStage(redis, bookId, chapterId, sceneId, type, info)` —
  объявлена в `OPS` (архитектурный guard O-5: каждая операция порта объявлена и живая);
  `setProgressEventsPort` без неё падает при старте. Backend-адаптер
  (`storage/progress-events-adapter.js`) её реализует в том же релизе — bump на 0.3.5
  только вместе с ним.

## 0.3.4 (2026-11-04) — 0.3.3 + «ready» аудио только при коммите GPU

Одна публикация вместо двух: 0.3.3 (уборка хаба при `/regenerate`, см. ниже) **не
публиковался** в npm отдельно и входит в 0.3.4 целиком. Основание:
`reports/2026-11-04/audio-placeholder-ready.md` (сцена `sc-4bb85e02` — тишина-заглушка
стала `ready` без GPU), интеграция: `reports/2026-11-04/integration-A-B-C.md`.
Описание инварианта: animastor-docs `02-orchestration/AUDIO_READY_SEMANTICS.md`.

### Changed (поведение)

- `scene-orchestrator.executeAudioDispatch`: `AUDIO_ALREADY_DONE` пропускает работу только
  если хост подтверждает коммит (`audio.isSceneAudioCommitted(...).ready === true`:
  канонический файл без маркера заглушки **и** чанки сцены на диске). Иначе — лог
  `AUDIO_ALREADY_DONE rejected … DONE without a committed audio chunk`, FSM-состояние
  удаляется, стадия идёт обычным путём (dispatch на GPU). То же — в safety-net ветке
  «stale `DONE`». Пробник недоступен или упал → считается «не закоммичено» (fail-closed:
  лишняя генерация безопасна, пропуск — нет).
- `scene-callbacks.handleAudioCompleted`: проверка после завершения — `isSceneAudioCommitted`
  (legacy `isSceneAudioReady` только если хост не дал нового пробника); в
  `replacePlaceholderWithRealAudio` передаётся `{ committed: true }` — хост без этого
  доказательства не поднимает запись в `ready`.

### Host contract (новое, обратно совместимо)

- `media.audio.isSceneAudioCommitted(buildId, bookId, chapterId, sceneId, expectedCount|null)`
  → `{ ready, reason, chunks, path }`. Backend ≥ интеграции A+B его даёт; на старом хосте
  пакет откатывается к file-only проверке.
- `placeholderAudio.replacePlaceholderWithRealAudio(…, realDuration, options)` — 7-й аргумент
  `options.committed`.

Инварианты 0.3.3 (sweep только своих dispatch-id, fail-closed book-wide sweep) не менялись;
fence, command-gate и retry-политика — тоже.

## 0.3.3 (2026-11-04, не публиковался — вошёл в 0.3.4) — /regenerate не сносит чужие задачи на хабе

Основание: `reports/2026-11-04/gpu-generation-stall.md` §5.3, §9.1 — `/regenerate`
одной сцены (audio) закончился `clearHubDispatches([], { book_id })` →
`DELETE /queue/clear?book_id=`; хаб удалил running-запись image-задачи другой
сцены (результат отклонён 409 и потерян) и queued-задачу (восстановлена
stale-lease recovery через 7 мин). Отчёт исправления:
`reports/2026-11-04/regenerate-sweep-fix.md`. Описание: animastor-docs
`architecture/COMMAND_ONLY_GENERATION.md` §«Уборка хаба при /regenerate».

### Changed (поведение)

- `dispatch-engine.clearHubDispatches`: book-scoped форма (пустой список id +
  `book_id`) — **fail-closed**: запрос `?book_id=` уходит только при явном
  `allowBookSweep: true`; иначе ни одного запроса, warn
  `book-wide GPU hub sweep … REFUSED`, результат `{requested:0, cleared:0,
  failed:0, refused:1}`. Per-id форма не менялась.
- `orchestrator.resetScenes` возвращает `dispatchIds` — dispatch-id,
  отменённые этим reset'ом (только сбрасываемые сцена×стадия); вызывающий
  повторно убирает на хабе только их.

Fence, command-gate и retry-политика не меняются.

## 0.3.2 (2026-11-02) — эпоха dispatch в audio-orch, без ложного FAILED

Основание: `reports/2026-11-02/gpu-e2e-installer-025-logs.md` §6.1, §8 п.3, п.5 —
состояние audio-orch отменённой попытки (11:09) пережило отмену, новый
dispatch (12:25) унаследовал его `started_at`, и watchdog через 28 с после
dispatch'а пометил здоровый прогон FAILED (`chunk_stall_timeout:4619s`), затем
`[FAIL-STAGE] Rejected … missing_dispatch_id` и `[INVARIANT] 1 audio-orch violations`.
Описание: animastor-docs `architecture/COMMAND_ONLY_GENERATION.md` §«Эпоха dispatch».

### Changed (поведение)

- `scene-orchestrator.executeAudioDispatch` открывает новую эпоху на каждом
  dispatch: `setWaitingChunks(…, { dispatchId, buildId, expectedCount })`.
  Хост пишет `started_at=now`, `dispatch_id`, `expected_count`,
  `chunks_received=0` и убирает `fail_reason`/`failed_at`/`last_chunk_at`
  прошлой попытки. Хост без поддержки 5-го аргумента ведёт себя как раньше.
- `reconciliation-engine.checkStalledAudioScenes`: запись проваливается, только
  если её `dispatch_id` равен живому `dispatch-meta` сцены. Запись без
  `dispatch_id` или другого dispatch — `stale_state_ignored` (одна info-строка
  на запись, не FAILED). `failWaitingScene` получает `dispatchId` записи.
- `orchestrator.failStage` без `dispatchId` → `{failed:false,
  reason:'stale_state_ignored'}` (info), а не `Rejected … missing_dispatch_id`.

Fence, command-gate (Stage 155) и retry-политика не меняются.

## 0.3.1 (2026-11-01) — результат GPU обрабатывается один раз

Основание: `reports/2026-11-01/gpu-audio-image-run-analysis.md`, P1 — каждый
результат обрабатывался дважды (HTTP-push hub → backend, затем Phase A
reconcile подбирал оставшийся `animastor:result:*` мимо
`animastor:result-processed:*`). Описание: animastor-docs
`architecture/GPU_HUB_CONTRACT.md` §«Result ACK».

### Changed (поведение)

- `reconciliation-engine.recoverResultKeys` (Phase A): перед
  `handleTaskResult` читает маркер `animastor:result-processed:{job}:{build}`.
  Значение `done:<dispatch_id>` того же dispatch, что в result-ключе, —
  ключ удаляется молча (без лога), handler не вызывается.
  Маркер `'1'` (в работе / старый формат), маркер другого dispatch
  (перегенерация audio/video в пределах TTL) или его отсутствие — как
  раньше, через fenced handler.
- Терминальный отказ (`no_active_dispatch` и др.) для дубля доставленного
  результата (маркер есть) — уровень info; для сироты (маркера нет) — warn.
- `orchestrator.resetScenes` вместе с `iu-progress` удаляет
  `animastor:iu-progress-ids:*` (множество IU×fence, хост task-handler).

Fence, dedup-ключ маршрута и command-gate (Stage 155) не меняются.

## 0.3.0 (2026-10-31) — генерация только по явной команде

Правило владельца: GPU-генерация запускается только кнопками «аудио» /
«картинки» / «всё»; никаких автозапусков следующих стадий и фоновых
запусков; задачи только на включённые слои. Основание — разбор
`reports/2026-10-31/auto-image-task-ba-incident.md` (§6, §8). Описание:
animastor-docs `architecture/COMMAND_ONLY_GENERATION.md`.

**Инвариант:** сцена×стадия попадает в active index / dispatch только при
активной задаче реестра (создана явной командой, стадия = type задачи), при
включённом слое и без отмены (cancel flag / tombstone).

### Added

- `runtime/command-gate.js` — единственная точка вычисления инварианта
  (`getAuthorizedStages`, `isStageAuthorized`), force-набор сцена×стадия,
  `rollbackGeneratingToDirty`, `blockStageNoWorker`. Экспорт
  `runtime.commandGate`.
- ProgressEventsPort: операция `blockSceneStage` (хост помечает команду
  blocked в реестре и PG).

### Changed (поведение)

- `active-scenes-index.addActiveScene` — запись в active index только при
  авторизованной стадии; иначе `{ added:false, denied:true }`.
- `runtime-scheduler.shouldScheduleAssets` — стадии только по гейту; убраны
  fallback на layer-config без задачи и `isInFlight`-override.
- `runtime-scheduler.tick/attemptDispatch` — force только для сцен×стадий
  команды (ключ `animastor:force-dispatch-stages:<book>`, вместо книжного
  `animastor:force-dispatch:<book>`); `no_worker_available` → стадия blocked
  (GENERATING → DIRTY, задача blocked), без автоповтора.
- `markVersionStaleDirty` — только помечает stale, в работу не ставит.
- `orchestrator.resetScenes` — пишет force-набор вместо книжного флага.
- `scene-orchestrator.dispatchStage` — NEW-сцена переводит в PENDING только
  диспатчимую стадию; при `no_worker_available` откат в DIRTY, не PENDING.
- `reconciliation-engine`:
  - удалены `PROGRESS_TO_IMAGE` / `PROGRESS_TO_VIDEO`; partial build — только
    диагностика;
  - `REGENERATE_MISSING_ASSET`, `MOVE_TO_PENDING`, `RELEASE_STALE_LEASE`,
    перезапуск аудио в `RECOVER_ORPHAN_ASSETS` — только под активной командой
    стадии, иначе диагностика; осиротевший GENERATING без команды → DIRTY;
  - C5 вызывает `deps.interruptIncompleteSessions` (возобновления нет);
  - C8 `rebuildWorkList` пересобирает только факты asset-state, PENDING и
    active index не пишет.
- `scene-window.startScene` — без авторизованной стадии сцену не стартует;
  `trySlideWindowOnComplete` — за флагом хоста `windowAutoNextEnabled()`
  (по умолчанию выкл.).
- `dispatch-engine.repairOrphanGeneratingStates` — опция `target: 'dirty'`.

## 0.2.0 (2026-10-27)

Version-line split for `stage143a-foundation-phase1`: the branch line moves
`0.1.6 → 0.2.0` so it can never collide with, or be shadowed by, the hotfix
line. **No functional change** — the content is the `0.1.6` code below (D1 +
A1 already in this branch).

**The hotfix line is separate:** `0.1.7` (branch `hotfix/d1-d2-a1`) is cut
from `0.1.4`, not from this line, and carries only D1 + the A1 version-gate
fallback (D2 and the host side of A1 live in `backend`). `^0.1.x` therefore
resolves within the `0.1.x` line, while this branch's backend depends on
`^0.2.0`.

## 0.1.7 (2026-10-27) — hotfix line (содержимое входит в 0.2.0)

Hotfix line (branch `hotfix/d1-d2-a1`, base `78e8f1ae` = `0.1.4`): only the
D1 and A1-gate fixes are carried in this package. It is a **separate line from
the `0.1.6` entry of the `stage143a-foundation-phase1` branch** — this package
is `0.1.4` + the two fixes, not a descendant of `0.1.5`/`0.1.6`.

**In this package:** D1, A1-gate. **In `backend` (not here):** D2 and the host
side of A1 (`scene-assets-repo.getAssetNullBuild` + runtime adapter + port op).

### Fixed

- `orchestration/orchestrator.js` (D1, stage 146) — the
  `require('@animastor/generation').artifactNaming` binding lived INSIDE
  `beginStage()`, but `resetScenes()` also reads it in the stale-PNG/preview
  pre-delete branch (step 6). Any regeneration that passed `cleanPngUnitIds`
  therefore threw `ReferenceError: artifactNaming is not defined`, and
  `/regenerate` returned HTTP 500. The binding now sits at module scope, next
  to the other module-level requires; `beginStage()` keeps its own
  `dispatchEngine` lazy require. Behavior is otherwise unchanged.
- `orchestration/orchestrator.js` (`completeStage` version gate, A1 /
  stage 146 §5.4) — when `sceneAssets.getAsset(..., buildId)` found no row for
  THIS build, the gate went fail-closed (DIRTY) even though the key's only row
  was a legacy `build_id IS NULL` row: `getAsset` filters `build_id = $5`, and
  `markReady` — the only writer able to stamp `build_id`
  (`buildIdFromArtifactPath`) — runs BEHIND the gate. The scene then
  re-dispatched every 5 s tick (`cache_hit` → callback → `stale` → DIRTY)
  forever. The gate now performs exactly ONE additional read of the SAME key
  with `build_id IS NULL` (never another build's row, never "latest any row")
  through the PersistencePort op `sceneAssets.getAssetNullBuild`, applies the
  SAME version rules (`scene_content_version`, plus
  `scene_audio_config_version` for audio), and lets `markReady` stamp
  `build_id` as before. A NULL row whose version is below the scene version
  still fails the gate (DIRTY), so the loop converges after the next real
  dispatch instead of spinning. PG errors stay fail-closed.

### Shipped by backend, not by this package

- D2 — `/api/v1/debug/runtime/*` middleware now calls `next()`
  (`backend/src/routes/debug-routes.cjs`).
- A1 host side — `sceneAssets.getAssetNullBuild` implementation and delegation
  (`backend/src/storage/postgres/repositories/scene-assets-repo.js`,
  `backend/src/storage/runtime-persistence-adapter.js`) plus the op
  declaration in `runtime/persistence-port.js`.

## 0.1.6 (2026-10-26)

Stage 146 — D1 fix: `artifactNaming` hoisted to module scope.
Stage 147 — A1 fix: version-gate sees the legacy `build_id IS NULL` row.

### Fixed

- `orchestration/orchestrator.js` — the `require('@animastor/generation')
  .artifactNaming` binding lived INSIDE `beginStage()`, but
  `resetScenes()` also reads it in the stale-PNG/preview pre-delete branch
  (step 6). Any regeneration that passed `cleanPngUnitIds` therefore threw
  `ReferenceError: artifactNaming is not defined`, and `/regenerate`
  returned HTTP 500. The binding now sits at module scope, next to the
  other module-level requires; `beginStage()` keeps its own
  `dispatchEngine` lazy require. Behavior is otherwise unchanged.
- `orchestration/orchestrator.js` (`completeStage` version gate, A1 /
  stage146 §5.4) — when `sceneAssets.getAsset(..., buildId)` found no row
  for THIS build, the gate went fail-closed (DIRTY) even though the key's
  only row was a legacy `build_id IS NULL` row: `getAsset` filters
  `build_id = $5`, and `markReady` — the only writer able to stamp
  `build_id` (`buildIdFromArtifactPath`) — runs BEHIND the gate. The scene
  then re-dispatched every 5 s tick (`cache_hit` → callback → `stale` →
  DIRTY) forever. The gate now performs exactly ONE additional read of the
  SAME key with `build_id IS NULL` (never another build's row, never
  "latest any row") through the same PersistencePort op
  `sceneAssets.getAssetNullBuild`, applies the SAME version rules
  (`scene_content_version`, plus `scene_audio_config_version` for audio),
  and lets `markReady` stamp `build_id` as before. A NULL row whose
  version is below the scene version still fails the gate (DIRTY) — the
  correct version arrives from `stampSceneVersionsForDispatch` (dispatch
  step 5.5 stamps ALL rows of the key, incl. `build_id IS NULL`, before
  every generation/cache_hit), so the loop converges after the next real
  dispatch instead of spinning. PG errors stay fail-closed.

### Changed (host adapter, A1)

- `backend/src/storage/postgres/repositories/scene-assets-repo.js` — new
  `getAssetNullBuild` (same key, `build_id IS NULL`, latest NULL row).
- `backend/src/storage/runtime-persistence-adapter.js` — delegates the new
  op; `runtime/persistence-port.js` — declares `sceneAssets.getAssetNullBuild`
  in `OPS` (no SQL crosses the port).

## 0.1.5 (2026-10-26)

Stage 143a — versioned-pointer readers + atomic publication. See the
player 0.1.2/0.1.3 entries (same stage) for the flag-gated IU-media
contour this package complements.
