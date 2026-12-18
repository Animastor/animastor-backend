# Changelog

## 0.5.2 (2026-12-19)

Manual unit timings (editor waveform) reach the player (animastor-docs `05-frontend/PLAYER_STATE.md` «Тайминги юнитов»,
`05-frontend/VBOOK_V5_API.md` §4.4).

- `PUT /scene/…/timings` (`manualTimings`): units and their order from the book JSON; the body must carry **every** unit of
  the scene once (else 400 `units_mismatch` with `missing` / `extra`). Gapless: a unit starts where the previous one ends
  (the first may keep a lead-in); an end past the audio is clamped to it. Every unit ≥ 200 ms, else 400 `invalid_timings`
  (`unit_id`, `start_ms`, `end_ms`, `min_ms`). No ready audio → 409 `audio_not_ready`. On an error nothing is written.
  Before: a boundary dragged onto or past its neighbour was "healed" into 50 ms units, dragged to the end — into
  overlapping ones; units missing in PG were sorted as order 0.
- `GET /playback-queue`: the storyboard `?v=` gets `.t<12 hex>` — a version of the scene's `image_units` rows from the
  host port `iuRepo.getSceneTimingTokens(buildId, bookId)` (optional; absent → `<audio>.<image>` as before). A manual PUT
  gives a new storyboard URL, so the players (their queue comparison includes it) re-read the storyboard.
- Successful PUT answers `timing_mode: "measured"`.

## 0.5.1 (2026-12-19)

One source of unit timings for the editor and the player (animastor-docs `05-frontend/PLAYER_STATE.md`
«Тайминги юнитов»).

- `GET /scene/…/storyboard` and `GET /scene/…/timings` compute the unit boundaries by ONE function
  (`sceneTimings`): ready audio and an `image_units` row with `end_ms > start_ms` for **every** unit →
  those rows (end clamped to the audio); otherwise the text proportions of the scene duration. Before,
  `/storyboard` used the rows even when some units had none and answered `start_ms: null` for them —
  the player then read `null` as 0 and jumped to the last such unit (Пролог sc-42f603b3: unit 3 shown
  from the start, units 1 and 2 never).
- `/storyboard` never answers `start_ms` / `end_ms` = `null` for a unit; `duration_ms` = `end_ms − start_ms`.
- Both answers get `timing_mode`: `measured` (the `image_units` rows) | `proportional` (text estimate).

## 0.5.0 (2026-12-18, unpublished)

Page text by overlay (animastor-docs `architecture/VBOOK_FORMAT_V5.md` §6.5).

- `GET /scene/:book/_pages/:page/image` serves the composite `{…}_page.t<hash12>.png` (background + text) when the
  host readiness answer has `overlay` (`overlay.render()` draws it the first time). If drawing fails, it serves the
  background and logs it. A model page is served as before. A new text gives a new file, so a new ETag.
- Depends on `@animastor/vbook-runtime` `^0.14.0`.

## 0.4.0 (2026-12-10, черновой просмотр — не опубликован)

animastor-docs `VBOOK_FORMAT_V5.md` решения 21 (поправка 10.12) и 23.

- `GET /playback-queue`: every item gets `mode` (`ready` | `preview` | `none`) and
  `preview_duration_sec`; a page in preview also `preview_text` (= `page.text`, the text of
  its picture). Scene: `ready` ⇔ audio ready; else `preview` when the text estimate
  (`readiness.estimate`, the same number that times the storyboard units) is > 0; else
  `none`. Page: `ready` ⇔ `playable` as before; else `preview` when `page.text` is not
  empty, `preview_duration_sec` = max(estimate, `hold_seconds` / default); else `none`.
  Top-level counter `preview`. `playable`, `total`, `duration_sec` are unchanged (the
  navigator and the generator gates read them).
- No `placeholder` state any more (silent placeholder files are not produced, решение 23):
  `GET /assets-state` drops `audio_placeholder` and `states.*.placeholder`.

## 0.3.0 (2026-12-07, VBook 5 step 4c — не опубликован)

One readiness for the whole system (animastor-docs `VBOOK_FORMAT_V5.md` решения 20–22).

- New REQUIRED port `readiness { forBook(bookId) → view }` (host `services/readiness`):
  ready ⇔ accepted by orchestration v2 + hash of the current content + file on disk;
  placeholder audio is never ready. `/status`, `/playback-queue`, `/assets-state`,
  storyboard / timings / waveform durations answer from it.
- `GET /playback-queue` — the only source of the player queue: every item has
  `state {audio,image,video}`, `playable` (a scene ⇔ ready audio; a page ⇔ ready audio or
  ready picture → hold), `duration_sec` (exact, null when not playable), media URLs with
  `?v=<content version>`; `chunk_id` removed; scenes carry `video` and a versioned
  `storyboard` URL; `playable` count at the top.
- `GET /assets-state` — counters from readiness over the playback order (scope book /
  chapter / scene, pages included); `total_chunks`, `audio_ready_real`,
  `scope_audio_ready_real` removed; `total`, `audio_placeholder`, `states` added.
- Storyboard and timings: units, text, order from the book JSON only; PG `image_units`
  only for the timings of a unit_id (a row of an unknown unit is ignored); GET never writes
  (the self-heal upserts are gone). Storyboard units carry `image {url?v=, state}`.
- `/scene/.../image` and `/iu-image` serve the exact file name (page: `pageImageName`,
  unit: `{prefix}_{iuId}.png`) with ETag / Last-Modified / Cache-Control.
- Removed: `GET /chunk/:id`, `/chunk/:id/{audio,image,video,storyboard}` (Redis chunk
  records are gone), the versioned IU pointer branch. Deps no longer read: `redis` use,
  `getChunk`, `getAllChunks`, `computeIuReady`, `sceneAssetsRepo`, `placeholderAudio`,
  `layerConfig`, `isBookRegistered`, `image.getSceneDuration`.

## 0.1.6 (2026-11-28, не опубликован — готов к публикации)

Removed with the legacy orchestration (animastor-docs `ORCHESTRATION_V2.md` §12 stage 4):

- `GET /api/v1/chunk/:id` no longer re-dispatches through the legacy runtime (it deleted the
  hub dedup key `animastor:job:*` and re-added the scene to the active index) and no longer reads
  the legacy per-asset Redis state (`asset-state:*`) for image readiness — files on disk only.
  Generation starts only by an explicit command (orchestration v2).
- The player deps `state` and `activeScenes` are no longer read (a host that still passes them
  is not rejected).

## 0.1.5 (2026-11-18, unpublished)

`@animastor/vbook-runtime` ^0.5.0 (VBook 4). The reader paths are unchanged; the
nested 0.3.1 copy leaves the backend tree.

## 0.1.4 (2026-11-13)

`@animastor/vbook-runtime` ^0.3.1 (input validation + `behavior.json` v2).
The nested 0.1.0 copy is gone; the reader paths are unchanged.

## 0.1.3 (2026-10-26)

Stage 143a phase 2c — versioned-pointer readers in the two remaining
read-only Player consumers (N6 / N7): with `IU_IMAGE_VERSIONED` on, a
versioned-only build (IU images under `{build}/.versions/**`) is proven
through the published pointer; with the flag off every path is byte-identical
and issues zero new PG calls.

### Changed

- `GET /book/:bookId/assets-state` (N6) — `cover_iu_ready` now counts the
  union of canonical cover IU files AND published pointer ids. A
  pointer-store outage leaves the cover NOT ready (no false READY).
- `GET /scene/:b/:ch/:sc/status` (N7) — `image_ready` accounts for a
  published pointer when the legacy disk scan is empty; a pointer-store
  outage leaves it NOT ready.
- `playback-queue.cjs` now receives the injected `image` facade (through the
  composition root) — reached only with a `typeof` guard, so older hosts
  without the seam keep working.

### API

- No breaking changes: the package still never requires PG itself; both
  readers go through the injected facade, and with the flag OFF the behavior
  matches 0.1.2 byte for byte.

## 0.1.2 (2026-10-26)

Stage 143a phase 2a — versioned-pointer readers in the IU-media contour
(B0 / N3 / N4): with `IU_IMAGE_VERSIONED` on, the published pointer is the
authority; with the flag off every path is byte-identical and issues zero
new PG calls.

### Changed

- `GET /iu-image` — the route answers from the three-way verdict of
  `resolveIuImagePath`: ok → serve the versioned file (200 + ETag), absent
  → the legacy fallback exactly as before, missing (row present, target
  unsafe/absent) → **404 + log** (a broken publication can never be masked
  by stale legacy bytes), pointer-store outage → **503 + log**.
- `/chunk/:id` (N3) — auto-redispatch fires only when NEITHER the legacy
  scan NOR a live pointer proves the image; a pointer-store outage blocks
  the repair instead of silently re-dispatching.
- `image_ready` (N4) — the ready verdict accounts for the published
  pointer and never reports READY on a pointer-store outage.

### API

- No breaking changes: consumers reach the pointer only through the
  injected image facade (the package itself never requires PG); with the
  flag OFF the behavior matches 0.1.1 byte for byte.

## 0.1.1 (2026-10-17)

BOOK-RECOVER registry gate (stage 59, released via stage 61): the scene
storyboard read path self-healed PG for any disk book — when no PG durations
existed it computed them and upserted `image_units` keyed only on disk
presence, re-creating rows for deleted books on every client poll.

### Fixed

- `GET /scene/:b/:ch/:sc/storyboard` — the `image_units` PG upsert
  (duration self-heal) now runs only when the book is still registered
  (owns a `books` row). Durations are still computed and returned in the
  response; only the PG WRITE is suppressed for unregistered books.

### API

- No breaking changes. The gate rides on the existing injection seam:
  `playerRoutes(app, redis, deps)` accepts an optional
  `deps.isBookRegistered(bookId) → Promise<boolean>` and threads it into the
  shared contour context (`playerShared.isBookRegistered`). When the host
  does not inject it, behavior is identical to 0.1.0 (fail-open, legacy
  recovery). Root exports unchanged.

## 0.1.0 — 2026-09-08

### Release preparation (npm publication)

- `@animastor/vbook-runtime` dependency switched from the monorepo
  `file:` link to the published registry range `^0.1.0` (0.1.0 is live on
  npm) — `npm install @animastor/player` now resolves cleanly on a fresh
  environment. The host backend is unaffected: it injects the bookModel,
  so the package's default facade instance is inert inside the backend
  process; the monorepo `file:` links at `backend/package.json` are
  unchanged.
- Consumer metadata completed: keywords, homepage, README installation
  section + Node >= 18 requirement + absolute doc links (relative
  `../../docs/...` links do not resolve on npmjs.com).
- `files` narrowed to production content (`src/` + metadata) — tests stay
  in the repository checkout and run via `npm test`, matching the
  repo-wide package standard (no tests in published tarballs).

### Physical extraction (route split 4d1f6f0e → boundary audit → move)

- The playback HTTP contour physically moved from the backend host into
  `src/` of this package: the registrar (`player-routes.cjs`), shared
  contour helpers (`player-shared.cjs`), scene media (`scene-media.cjs`),
  scene data (`scene-data.cjs`), IU media (`iu-media.cjs`), playback queue
  (`playback-queue.cjs`), the artifact-naming grammar
  (`artifact-naming.cjs`) and the Player Model facade (`player-model.cjs`,
  from the host `backend/src/player/index.cjs`) — final boundary audit
  MOVE list.
- Behavior, URLs, headers (Range / 206 / ETag / If-Range / 304 / 416),
  status codes and response bodies unchanged (17 frozen endpoints, pinned
  by `backend/tests/architecture/player-route-split.test.js` P1).
- Legacy backend copies deleted: `backend/src/routes/player/`,
  `backend/src/player/`, and the empty `routes/book/chunks-routes.cjs`
  registrar stub.
- Every host dependency arrives as an injected port (composition-root
  contract in the README); the package's only dependency is
  `@animastor/vbook-runtime` (Player Model facade).
- Behavior tests moved into the package: `test/scene-timings.test.js`,
  `test/scene-audio-range.test.js`.
