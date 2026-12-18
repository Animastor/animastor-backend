# Changelog

## 0.16.0 (2026-12-18, unpublished)

Page text by overlay (animastor-docs `architecture/VBOOK_FORMAT_V5.md` §6.5, `05-frontend/VBOOK_V5_API.md`). Needs
vbook-runtime 0.14.0.

- `PATCH /pages/:pageId` takes `text_layer` and `text_rendering`. `text_layer` is an object of fields laid over the
  current layer (font, weight, italic, size, zone, align, color, effect), checked by runtime `patchTextLayer`; `null`
  resets it to the defaults of the kind. `text_rendering` is `null`, `"overlay"` or `"model"`. A bad value →
  400 `invalid_page_field` with `field` (`text_layer.font`, …).
- A text edit no longer rebuilds `image.prompt`: the text is laid over the picture. A style edit or a new zone
  rebuilds the prompt only when it was auto (runtime `rebuiltPagePrompt`); a person's prompt stays.
- `title-page/rebuild` writes the background prompt of the style and of the page's zone.
- Before publishing: the dependency is `file:../animastor-vbook-runtime` now — set `^0.14.0`.

## 0.15.1 (2026-12-17)

- Fix: 0.15.0 was published with `@animastor/vbook-runtime: file:../animastor-vbook-runtime`, so installed on its own it does
  not find the runtime. The dependency is `^0.13.0` again. `src/` is the same as in 0.15.0.

## 0.15.0 (2026-12-17)

- `outfit_refs[look]` (the look reference A, vbook-runtime 0.13.0) in the hero answer: computed `state`, `freshness`,
  `warning`, never stored. Deleting a look deletes its `outfit_refs` entry.


## 0.14.0 (2026-12-13, unpublished)

- `PATCH …/scene/:ch/:sc` with `unit_id` and a scene-level key (`scene_title`, `style`, `participants`, `location`,
  `env`, `voice`, `full_text`, also dotted: `location.id`, `env.time`) — in `fields` or next to `unit_id` → 400
  `{ error, code: "scene_fields_in_unit", fields, message }`, nothing is written. Before, the fields were stored in the
  unit, where nobody reads them.
- **Old clients:** Android ≤ 0.7.3 sends its «Scene» and «Audio» tabs this way. Those edits are refused now instead of
  damaging the unit; 0.7.4 and later send them without `unit_id`.

## 0.13.0 (2026-12-13, unpublished)

`rev` of a scene, a page and a location, optional `if_rev` (animastor-docs `05-frontend/EDITOR_LAYOUT_V2.md` §6.3).

- `src/rev.cjs`: `rev` is a stored integer of the object itself; absent — 0. `editorModel.commit` counts it against the
  book on disk: changed content → `rev + 1`, the same content → the same rev. It covers every editor write (PATCH, units,
  full-text, looks, title page, `PUT /book`); a `rev` in a request body is ignored.
- `GET /book`: `rev` in every scene, page and location.
- `PATCH …/scene/:ch/:sc` (with `unit_id` too — the rev of the scene), `PATCH …/pages/:id`, `PATCH …/locations/:id`:
  optional `if_rev` (integer ≥ 0, else 400 `bad_request`). Another rev → 409
  `{ error, code: "rev_conflict", message, rev, current }`, nothing is written. Without `if_rev` — as before.
- These answers, `POST` / `DELETE …/units` and `full-text/rebuild` carry the new `rev`.
- New export `stampRevs(before, next)` for a host writer that saves a book past the editor (the assistant).
- The hero's `rev` is another thing (a hash, not stored) and did not change.

## 0.12.0 (2026-12-12, unpublished)

A manual edit of `audio.full_text` is not overwritten (animastor-docs `05-frontend/EDITOR_LAYOUT_V2.md` §6.6).

- `src/full-text.cjs`: the state of a narration scene before a write — `auto` (empty, or equal to the joined
  `units[].text` up to whitespace) is rebuilt as before, `manual` is left alone. Applies to `PATCH …/scene` with
  `unit_id` (both bodies), `POST` / `DELETE …/units`. `{scene}`: a different `full_text` is an explicit edit; the same or
  an absent one follows the state of the old scene. Dialogue scenes — unchanged.
- These answers carry `full_text: { state, rebuilt, in_sync }` (`null` for a dialogue scene); `rebuilt` — the stored text
  was changed by the rebuild.
- `GET /book`: computed `scene.full_text_in_sync`; dropped from `PUT /book`, `{scene}` and `fields`. `{scene}` also drops
  `display_label` / `display_index`.
- New `POST …/scenes/:sceneId/full-text/rebuild` (200, 401, 404 `scene_not_found`, 409 `not_narration` / `no_unit_text`).
- New port `editorPorts.requireUser` — the host middleware; without it the new route answers 401 to everyone.

## 0.11.0 (2026-12-12, unpublished)

Needs `@animastor/vbook-runtime` ≥ 0.12.0 (`^0.12.0` from the registry).

- Computed hero fields of `GET /book`: `voice.reference_freshness` / `voice.reference_warning`, `freshness` / `warning` of
  the portrait in `image_refs[]` and of `looks[].image_ref` (animastor-docs `architecture/IMAGE_REFERENCES.md` §7.1).
  Never stored: cut from incoming bodies.

## 0.10.0 (2026-12-11, unpublished)

Image references (animastor-docs `architecture/IMAGE_REFERENCES.md` §6.2, §7; stage 1). Needs
`@animastor/vbook-runtime` ≥ 0.11.0 (until it is published the dependency is `file:../animastor-vbook-runtime`).

- `image_refs[].state` and, new, `looks[].image_ref.state` are computed by the runtime port
  (`@animastor/vbook-runtime/image-refs.cjs`): `ok | missing | mismatch | outdated`. The file name may carry
  the look (`base.auto-1-1.png`) — the former local regex took a dotted name for `missing`. `outdated`: the
  portrait remembers `appearance_sha256` and the look's appearance is another one now (the base portrait —
  `kind: "portrait"` — is compared with the base appearance, a look's portrait with the look's own).
- `stripComputed` also drops `looks[].image_ref.state`; never stored.
- Test: `hero-routes.test.js` — state of a dotted portrait name, mismatch, outdated after a passport edit, the
  new `imageRef` fields survive a hero PATCH.

## 0.9.0 (2026-12-07, unpublished)

VBook 5 step 4c (animastor-docs `architecture/VBOOK_FORMAT_V5.md`, решения 20–22; `05-frontend/VBOOK_V5_API.md`).

- **One step after every commit** (`src/after-commit.cjs`): PUT / PATCH book, scene, metadata (new), location,
  pages, heroes and the entity CRUD (now with it: add / delete location, chapter, scene, unit) call the host
  book-persist service through the new port `editorPorts.persist.sync(bookId, before, after, opts)` — diff →
  reconcile → scene versions → dirty units → purge of removed scenes / pages. Without the port: the pre-0.9.0
  fan-out (diff → reconcile → versions → dirty units). The deletes of CRUD and of the cover purge and report the
  removed entity themselves (`purgeRemoved: false`). CRUD handlers are async.
- **`layer_config` from PostgreSQL:** new port `editorPorts.layerConfig(bookId) → Promise<config>`; `GET /book`
  returns it as `book.layer_config` (book.json never carries the field — runtime 0.10.3).
- `editorPorts` passes `persist` and `layerConfig` through.

## Unreleased (VBook 5, ветка feat/vbook-v5 — версия и публикация в шаге 4)

- `POST /book/blank` writes `manifest.vbook_version` from the installed runtime
  (`SUPPORTED_VBOOK_VERSION`) instead of the literal `4`: with vbook-runtime
  0.10.0 (VBook 5) a blank book is born as version 5, not unreadable.
- `// v5 step 4` markers at the readers of the v4 model (cover chapter,
  `chapter.intro`, `chapter_title`, `collectSceneList`); no behaviour change.

## 0.6.0 (2026-11-28, не опубликован — готов к публикации)

### Removed

- Read-time repair of `GET /book/:bookId` (ORCHESTRATION_V2 §12 stage 4): the
  route no longer calls `placeholderAudio.recoverMissingPlaceholders` and no
  longer re-creates Redis chunks / scene counters (`read-recovery.cjs` is
  deleted). Both were legacy-orchestration legs; on an orchestration-v2 book
  the placeholder leg was already a no-op. `GET /book` is read-only.
- `editorPorts`: `placeholderAudio` and `recoveryCtx` are no longer part of the
  port shape and no longer required (a host that still passes them is not
  rejected — they are ignored).

## 0.5.1 (2026-11-25)

### Fixed

- Blank book (`POST /book/blank`): `build_id` is `manual_<uuid>`
  (`crypto.randomUUID()`), not `manual_<Date.now()>`. Two blank books created
  in the same millisecond got the same build id, and the build directory
  (`OUTPUT_DIR/<build_id>/`, `voices/` included) is per build id. Nothing
  parses the suffix. No API change.

## 0.5.0 (2026-11-18, unpublished)

VBook 4 step 4 — the hero API (animastor-docs `architecture/VBOOK_FORMAT_V4.md`
§8.2, §9, §10.3; `05-frontend/HERO_CARD.md`). Requires
`@animastor/vbook-runtime ^0.5.0`. **Breaking.**

### Added — `createHeroRoutes` (new registrar, `src/hero-routes.cjs`)

- `GET /book/:id/heroes`, `GET /book/:id/heroes/:heroId`.
- `POST /book/:id/heroes` `{id?, name, role?, aliases?, notes?, passport?, voice?}` —
  201; id from the name (existing transliteration); 409 `hero_exists`,
  409 `hero_file_broken`, 400 `reserved_id` / `invalid_hero_id` / `name_required`.
  `{id: "narrator"}` re-creates a missing narrator.
- `PATCH /book/:id/heroes/:heroId` `{fields, if_rev?}` — white list of §8.2,
  `passport: null` / `voice: null` remove a block, `{}` adds one; 409
  `rev_conflict` (the answer carries the current `rev`); 400
  `field_not_editable` / `name_required` / `alias_equals_name` /
  `too_many_video_tokens` / `too_many_aliases` / `narrator_voice_required` /
  `invalid_character`. Editing `voice.timbre` marks `timbre_source: "user"`.
- `DELETE /book/:id/heroes/:heroId` — 409 `narrator_required`; `?broken=1`
  deletes a broken file under that id (409 `hero_not_broken` for a healthy one).
- `DELETE /book/:id/hero-files?file=<name>` — a broken file whose name is not a
  hero id (owner's decision В14): only a name in the current `hero_issues`
  (404 `not_in_hero_issues`), only one plain name (422 `invalid_file_name`); a
  symbolic link is removed as a link.
- Rules: `POST …/heroes/:heroId/rules` (id `<hero>.<three words>`, unique in
  the book — 409 `rule_exists`), `PATCH …/rules/:ruleId {fields}`,
  `DELETE …/rules/:ruleId` (404 `rule_not_found`).
- Looks: `POST …/heroes/:heroId/looks`, `PATCH …/looks/:lookId`,
  `DELETE …/looks/:lookId` (releases every reference, answers `unassigned`),
  `POST /book/:id/looks/assign` — 400 `look_empty` / `look_label_required` /
  `invalid_look_id` / `base_for_chapter`, 404 `look_not_found` /
  `chapter_not_found` / `scene_not_found`, 409 `look_exists` / `passport_required`.
- `GET /book/:id/behaviour`, `PATCH /book/:id/behaviour {fields}`
  (`defaults.max_per_scene`, `rules`) — 409 `behaviour_file_broken`, 400
  `invalid_behaviour`.
- Writes of one hero go through the runtime's character store
  (`editorModel.heroes(bookId)`: read → change → validate → atomic write,
  synchronously); writes that also touch chapters go through `commit`.
- Error body of every hero route: `{error: <code>, message, …}`.

### Changed

- `GET /book` — heroes carry the computed fields `rev`,
  `voice.reference_state`, `voice.reference_outdated`, `image_refs[].state`
  (never stored); `PUT /book` strips them.
- `PATCH /scene` — `looks.<hero_id>` and `look_patch.<hero_id>.<field>`;
  `passport.*` → 400 `legacy_field`.
- `editorPorts.outputRoot` (read only) — the 9th port: where a hero's reference
  files live, for the computed states.
- `dirty_scenes` of hero / look routes is the array of `{chapter_id, scene_id,
  reason, dirty_layers}`.

### Removed

- `PATCH /characters/:id`, `/voices/:id`, `/behaviors/:id`; `POST` / `DELETE`
  `/characters`, `/voices`, `/behaviors` (they answered 409
  `vbook_v4_pending` since 0.5.0-step 1) and `src/vbook4-pending.cjs`.

## 0.4.0 (2026-11-12, unpublished)

Voice references (animastor-docs `architecture/VOICE_REFERENCES.md`).

- `PATCH /voices/:id` edits only `timbre` / `manner` (others → 400); editing `timbre` sets
  `timbre_source: "user"`. The reference is changed only through the voice-reference API.
- `POST /voices` creates `{timbre, manner, timbre_source:"user"}` (the `instruction` field is gone).
- Both go through the `@animastor/vbook-runtime` voice port (^0.4.0).

## 0.3.0 (2026-11-10, unpublished)

behavior.json schema v2 (animastor-docs `architecture/VBOOK_BEHAVIOUR.md`).
Requires `@animastor/vbook-runtime ^0.3.0`.

### Changed

- `POST/PATCH/DELETE /behaviors…` and the character-delete cascade work on
  `behaviors.characters.<character_id>`; `rules` / `schema_version` are never
  touched; a v2.1 file is migrated on the first write.
- `DELETE /characters/:id` also removes the rules with `scope:"character"`
  and that `character_id` (global rules stay).
- `GET /book/:id` keeps the v2.1 API contract: `behaviors` is the flat
  character map, the rules come as read-only `behavior_rules`.
- `PUT /book/:id` folds a client `behaviors` flat map into the stored v2
  document (rules survive; reserved keys are not characters); an absent
  `behaviors` keeps the stored document (previously it was reset to `{}`);
  `behavior_rules` in the body is ignored.

## 0.2.0 (2026-10-29)

`POST /api/v1/book/blank` — ownership is now mandatory and the scaffold is
localized.

### Fixed

- Ownership failure is no longer "non-fatal": when
  `editorPorts.resolveOwnership` returns `null` or throws, the route answers
  `503 { error: 'ownership_unavailable' }` and commits nothing (previously an
  unowned book was written to disk).
- A failed `editorModel.commit` after a successful ownership resolve rolls
  the registry row back through the new `editorPorts.rollbackOwnership(bookId)`
  port, then answers 500 — no `books` row without a book on disk.
- Identified request (user or guest) without `req.workspace` → 401; it no
  longer falls back to the default (developer) workspace. Pre-auth requests
  (no identity) keep the default-workspace behaviour.

### Added

- Body field `language` (`'ru' | 'en'`, anything else → `'ru'` for backward
  compatibility). Default book/chapter/scene labels follow it
  (`Новая книга / Новая глава / Сцена 1` or `New book / New chapter / Scene 1`)
  and `book.language` is set to it. An explicit `title` still wins.

### API

- `createEditorPorts` gains the `rollbackOwnership` port (8 ports). The
  backend composition root wires it to `bookRepo.deleteBookSnapshots`.

## 0.1.2 (2026-10-17)

BOOK-RECOVER registry gate (stage 59, released via stage 61): a deleted book
whose disk `book.json` remained was resurrected on every client poll —
`GET /book/:id` unconditionally ran both read-time recovery legs (placeholder
audio + Redis chunks) keyed only on disk presence, re-creating registry state
the cleanup intentionally removed.

### Fixed

- `GET /book/:id` — placeholder-audio recovery and the `recoverMissingRedisChunks`
  call now run only when the book is still registered (owns a `books` row).
  The book read itself still succeeds; only the recovery WRITES are suppressed,
  logged as `[BOOK-RECOVER] … skipped — book not registered`.
- `read-recovery.cjs` — `recoverMissingRedisChunks` re-checks the gate
  internally (defense in depth).

### API

- No breaking changes. The gate rides on the existing optional
  `editorPorts.recoveryCtx.isBookRegistered(bookId) → Promise<boolean>`
  port; when the host does not inject it, behavior is identical to 0.1.1
  (fail-open, legacy recovery). Hosts that inject it (backend composition
  root, stage 59) get the gate; a lookup error is treated as unregistered
  fail-closed host-side.

## 0.1.1 (2026-09-26)

Documentation-only release: the repository `CHANGELOG.md` mistakenly held a
copy of the `@animastor/player` changelog (carried over with the Player
extraction commit and never replaced). The published 0.1.0 npm tarball was
not affected — it contained no CHANGELOG at all (not in `files`). The
runtime code in 0.1.1 is identical to the published 0.1.0 tarball.

### Fixed

- `CHANGELOG.md` — replaced the wrong (Player) changelog with the Editor
  history (see 0.1.0 below).
- `files` — `CHANGELOG.md` added to the published tarball metadata, so the
  correct changelog ships with 0.1.1.

## 0.1.0 (2026-09-08)

First release — the book-editing HTTP contour physically extracted from the
Animastor backend host (editor extraction audit, Phase 4 — physical move
COMPLETE).

### API

- Root entrypoint exports `createEditorModel`, `createEditorRoutes`,
  `createEntityCrudRoutes`, `createEditorPorts` (root-only export map;
  deep imports blocked by the package `exports` map and the deep-import
  guard, PB1–PB4).
- `createEditorModel` — facade over the Canonical Book Model
  (`@animastor/vbook-runtime/book-model.cjs`).
- `createEditorPorts` — frozen host-port seam (Phase 2, guard E5):
  `sceneAssetsRepo`, `placeholderAudio`, `auditCoverage`, `promptLimit`,
  `purge`, `resolveOwnership`, `recoveryCtx`; mandatory ports fail-closed.

### Surface

- Core book GET/PUT/PATCH/DELETE with read-time enrichment and the
  post-commit derived-state fan-out.
- Targeted PATCH endpoints: scenes / metadata / locations / characters /
  voices / behaviors.
- Entity CRUD (characters / locations / voices / behaviors) with the
  entity-id grammar (transliteration → snake_case over the pure cyr-latin
  map), duplicate-id 409, missing-name 400, full-passport delete plus the
  dangling same-id voice cleanup.
- Structure CRUD (chapters / scenes / units) and blank-book scaffolding
  (`POST /book/blank`).
- Scene-patch utils (pure) and read-recovery (chunk repair ctx).

### Boundary

- No backend-host imports: book content is reached only through the
  injected `editorModel`; every host dependency arrives as an injected
  port at registration time.
- Runtime dependency: `@animastor/vbook-runtime ^0.1.0` (Book Model facade
  + `lazy-book/paths` id grammar).
