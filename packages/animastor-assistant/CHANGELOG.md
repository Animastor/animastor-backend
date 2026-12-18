# Changelog

## 0.8.0 (2026-12-18, unpublished)

Page text by overlay (animastor-docs `architecture/VBOOK_FORMAT_V5.md` §6.5).

- New page paths: `text_layer/<font|weight|italic|zone|align|color|effect>`, `text_layer` (= null resets it) and
  `text_rendering` (null | overlay | model). Values are checked with the injected runtime pages helpers
  (`deps.pages` = `@animastor/vbook-runtime/pages`, replaces `deps.pagePrompt`). The fields of one page are written
  as one `text_layer` object, so a page without a stored layer also works. Without `deps.pages` these edits are
  refused.
- A text edit keeps the prompt. A style or zone edit rebuilds an auto (background) prompt; a person's prompt stays.
- Rules: the page picture is a background, `image/prompt` never holds the text; the fields of the text layer are
  listed. prompt-lang: the page prompt rule no longer mentions `text on the page`.

## 0.7.2 (2026-12-12, unpublished)

Mode switch in one session, the locked book and the remaining non-English fields
(animastor-docs `architecture/AI_ASSISTANT_HISTORY.md` §8, `architecture/ai-assistant-extraction.md` §15;
report `reports/2026-12-12/assistant-mode-switch.md`).

- Every stored assistant message carries the mode of its turn (`mode`). Before the last user message of a turn whose
  mode differs from the history (the last turn or any earlier answer), the model gets a system note: in Edit it has
  `edit_book` and must use it, earlier «cannot edit» answers are outdated; in Conversation the reverse. A locked book
  keeps the honest reason — the note and the refusal name the lock, not the mode.
- Conversation prompt: a request to change the book is answered with a brief advice to switch to the Edit mode; the
  assistant does not paste ready replacement texts/values in full.
- A locked book is named as the reason in the system prompt and in the refusal (`text.locked`), in both modes.
- A saved edit that touched a hero (paths `/heroes/<id>/…`, `look_patch/<id>/…`) names that hero's other model fields
  that are still not English: «Ещё не на английском: … Перевести?» / “Still not in English: … Translate?”.
- New engine export `lintPromptLanguage` (over the injected `promptLangLint`).
- Tests: `backend/tests/assistant-mode-switch.test.js`; `test/prompt-lang.test.js` updated for the remaining line.

## 0.7.1 (2026-12-12, unpublished)

The assistant writes the model fields in English only (animastor-docs
`07-agents-and-generators/LANGUAGE_ARCHITECTURE.md` §8, `architecture/ai-assistant-extraction.md` §14).

- Edit prompt and `edit_book`: the list of the fields that are always English and of those in the language of the book;
  «Always reply in …» is about the text of the reply only.
- New optional engine dependency `promptLangLint` (`@animastor/vbook-runtime/prompt-lang-lint`, vbook-runtime ≥ 0.11.1);
  without it the language is not checked. An edit that writes a non-English model field is not saved: one more call of
  the model with the list of the fields (cloud and connector), then a refusal — `edit_outcome: rejected`,
  `tool_results[].code: prompt_field_not_english`.
- A saved edit with model fields ends with «Описание для моделей генерации записано по-английски (…)». This line,
  «Changes applied», «Some changes were NOT applied» and «The book was NOT changed» are in the interface language
  (`lang` of the request; `auto` or none — by the message of the user).
- `voice.timbre` written by the assistant gets `timbre_source: 'user'`, as in the hero card.
- Tests `test/prompt-lang.test.js`.

Chat history fix (animastor-docs `architecture/AI_ASSISTANT_HISTORY.md`; report
`reports/2026-12-12/assistant-chat-history-fix.md`).

- `GET /ai/sessions` contract: the host repository now returns only sessions with messages, sorted by
  `updated_at DESC`, plus `preview` (first ~40 chars of the first user message). The route itself is unchanged;
  the contract in `session-repo-contract.cjs` documents the new row fields.
- The stored session `mode` follows the last turn: both chat routes pass `mode` to `setMessages` (success, failed
  turn and timeout), so a session started in Conversation and used in Edit shows Edit.

## 0.6.0 (2026-12-09, unpublished)

VBook 5 step 6 — the prompt (animastor-docs `architecture/VBOOK_FORMAT_V5.md` §5, §8).

- Edit prompt rewritten for VBook 5: `chapters` are real chapters only (no cover chapter, no title scene — scene 0
  is the first scene of the text); pages (cover, part title, epigraph, chapter title) are made by the import and
  edited only by id `/pages/<page_id>/<field>` (`text`, `audio/text`, `audio/voice`, `audio` = null, `style`,
  `image/prompt`, `hold_seconds`), never added or removed by a patch; captions are the server's (`label` /
  `display_label`); `display_label` / `playback_order` are never patched; no `chapter_intro` / `cover` scenes,
  `typography` units, `chapter_title` / `chapter_index`. The «Heroes (VBook 4)» heading is «Heroes».
- **Book map** (`buildBookMap`, exported): the playback order with the server caption and the path of every
  element — a page by id, a scene by its real index. Added after the book JSON in `buildBookContext`; in
  `buildCompactBookContext` it replaces the «Chapter N / Scene N» list (index numbers were wrong next to a
  prologue). Needs the injected `collectPlaybackOrder` (and `chapterLabels` for chapter captions); without it the
  compact context lists the stored titles with their paths.
- Guard: a page path by its storage (`/book/cover/…`, `/book/structure/parts/<i>/title_page|epigraph_page/…`,
  `/chapters/<i>/title_page/…`) is read as the same page's `/pages/<page_id>/<field>` — the same field list and
  the prompt rebuild (the real model wrote `/chapters/1/title_page/audio/text` in the step 6 check); the whole page
  or a missing page by storage path is refused with the id-path hint.
- `edit_book` tool: a page path example in the description.

## 0.5.0 (2026-12-07, unpublished)

VBook 5 step 4c (animastor-docs `architecture/VBOOK_FORMAT_V5.md`, решение 22; `05-frontend/VBOOK_V5_API.md`).

- **Port change:** `assistantPorts.persistBook(bookId, bundle)` may return a Promise and is awaited. The host
  saves through its book-persist service: save → diff → dirty scenes (PG versions, dirty units) → purge of the
  scenes / pages the edit removed (files, PG, Redis). An edit is reported `applied` only after that resolved; a
  rejected promise is a save error («the book was NOT changed»).
- `processChatReply` is async; all four call sites (non-streaming, stream, cloud turn and its retry) await it.

## 0.3.2 (2026-11-22, unpublished)

- `edit_book` arguments: the patch list is read through `editBookPatches` —
  accepts `patches` double-encoded as a JSON string (the shape the prod system
  model sent on 22.11: `{"patches": "<json array>"}`; 0.3.1 refused it as
  "called without patches"), a single operation, a bare array, or a nested
  `{patches: {patches: [...]}}`. Broken JSON is still reported as invalid
  arguments.

## 0.3.1 (2026-11-22, unpublished)

Honest edit turns (animastor-docs `CHANGELOG.md` 2026-11-22;
reports/2026-11-22/assistant-edit-bug.md). The assistant answered "Done. I've
added … as Scene 2" while nothing was saved: the model never called
`edit_book`, and the routes relayed its text as is.

- Book context is a **read-only snapshot**: the header no longer asks the model
  to "return the full changed version in your response"; in an edit turn it
  points at `edit_book`, otherwise it says the book cannot be changed in this
  mode (`buildBookContext(book, { canEdit })`, `buildCompactBookContext` too).
- Edit-mode prompt: call `edit_book` in the same turn (no "always confirm
  first"), never claim a change without the call; paths of chapters / scenes /
  units (`add /chapters/<i>/scenes/-`, unit fields `text`, `audio`, `image`,
  `video.action`).
- One reply pipeline for both chat routes (`processChatReply`) with
  `edit_outcome`: `applied` | `rejected` | `claimed_not_applied` | `none` —
  new additive field of the `/ai/chat` response and of the SSE `done` frame.
  A rejected or unsaved edit replaces the model's text with
  "⚠️ The book was NOT changed: <reason>"; a claim without the tool call
  (`looksLikeChangeClaim`: "Done", "I've added", "Готово", "добавил…", a
  pasted book JSON) gets ONE corrective retry on cloud providers, then
  "⚠️ The book was NOT changed …".
- Several `edit_book` calls in one turn apply cumulatively and are saved once.
- `edit_book` outside an edit-capable turn (other mode, locked book) is
  refused — a content-embedded call was applied in any mode before.
- A scene / unit added without ids gets `sc-`/`iu-` + 8 hex
  (`assignMissingIds`, inside `applyPatchesValidated`); `participants`
  defaults to `[]`.
- Empty reply with `finish_reason=length` says the budget ran out.
- One diagnostic log line per turn (`turn session=… edit=… patches=…`, no
  prompt/reply text) and the reason of a not-applied edit.

## 0.3.0 (2026-11-18, unpublished)

VBook 4 step 4 (animastor-docs `architecture/VBOOK_FORMAT_V4.md` §8.2). **Breaking.**

- `edit_book` addresses heroes by id: `/heroes/<hero_id>/…` — the segment after
  `/heroes/` is an id, never an array index; the guard (`normalizeHeroPatches`,
  inside `applyPatches`) turns it into the index. `add /heroes/<new_id>` appends a
  hero. Refused with a hint: `/characters`, `/voices`, `/behaviors`,
  `/behavior_rules`, `/mentions`, `/behavior`; computed `/hero_issues`,
  `/scene_list`; replacing / removing the whole `/heroes`; index addressing;
  the id / schema / rev of a hero; `voice.reference` (only the hero card pins a
  reference); removing the narrator.
- `add` creates missing intermediate objects (`/heroes/<id>/behaviour/profile`).
- Edit-mode prompt and the `edit_book` tool describe heroes; participants are
  mapped from `heroes` (exact name or id, case-insensitive — nothing fuzzy).
- Removed: `normalizeBehaviorPatches` and the character-delete cascade of
  `behavior.json` v2 (rules live in the hero file and go with it).
- `chatRequestExtras(input, ai)` — the model extras plus the provider's
  `disable_thinking` / `reasoning_effort` through the injected
  `deps.withReasoning` (the host's `ai-reasoning.js`); both chat routes use it.
  Without the injection the body is the one of 0.2.0.

## 0.2.0 (2026-11-10, unpublished)

- Edit-mode prompt and `edit_book` tool describe behavior.json schema v2:
  entries at `/behaviors/characters/{character_id}`.
- Deterministic guard inside `applyPatches` (exported as
  `normalizeBehaviorPatches`): on a v2 book, legacy `/behaviors/<id>…` paths
  are rewritten to `/behaviors/characters/<id>…`, and a flat map written to
  `/behaviors` becomes `characters` while `rules`/`schema_version` survive.
- Character-delete cascade in `applyPatches`: a character removed by the
  patches loses its `behaviors.characters` entry and its `scope:"character"`
  rules (same contract as the editor).

## 0.1.1

- Fix: `enable_thinking` is sent only to providers that accept it
  (`supportsEnableThinking`: qwen* models, not on NVIDIA endpoints). Strict
  OpenAI-compatible gateways (integrate.api.nvidia.com) rejected every chat
  turn with 400 "Unsupported parameter(s): enable_thinking".
- A 400 "Unsupported parameter" on a body carrying non-standard fields is
  retried once without them (streaming and non-streaming routes).
- Upstream errors reach the user as `AI API error <status>: <provider message>`
  (key-looking strings masked) instead of the bare status.
- New export `buildChatRequestExtras` so the host provider connection test
  sends the same body extras as the chat.

## 0.1.0

- Initial publishable release of `@animastor/assistant`.
- Chat engine: persona/system prompt assembly, book context (full + compact),
  mode/topic prompts, `edit_book` tool, response parsing and the validated
  JSON-patch pipeline with scene-participants normalization.
- HTTP contour: `/api/v1/ai/*` session CRUD, non-streaming chat and SSE
  streaming (`meta` / `delta` / `done` / `error`).
- Contracts: `AssistantPorts` + chat-session repository interfaces with
  fail-fast assertions.
- Host-agnostic: zero runtime dependencies, no filesystem, no ambient env
  reads; persona content arrives as injected `aiProfile`.
