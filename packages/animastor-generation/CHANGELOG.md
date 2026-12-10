# Changelog

## 0.3.1 (2026-12-10, unpublished)

Frame heroes in the image prompt (backend `fix/image-unit-participants`; spike
`reports/2026-12-10/image-refs-spike.md` §5 п.4).

- Dirty grammar: `unit.state` → **`image`, `video`** (was: no layer). The image prompt builder takes the
  heroes of a frame from the `unit.state` keys (fallback `scene.participants`) and their state
  unit → scene → chapter, so a state edit changes the frame's prompt. Audio is never marked.
- `resolvedLooks` (`scene.resolved_looks`) resolves the scene participants **and** the `unit.state` keys of
  its units (`units[]`, `dialogue_blocks[].units[]`): a look edit of a hero who is only in a frame's state
  marks the scene too.

## 0.3.0 (2026-11-17, unpublished)

VBook 4, step 3 — generation reads heroes (animastor-docs `architecture/VBOOK_FORMAT_V4.md` §4a.5, §8.2, §12).

- Dirty grammar: `scene.passport` (scene key) and `characters.passport` (cross key) are replaced by ONE
  derived scene key **`scene.resolved_looks`** → `image`, `video`: for every participant with a passport the
  look the generation will use (`resolveHeroLook`). `computeSceneDirtyLayers(old, new, context)` takes
  `{ old: {book, chapter}, new: {book, chapter}, resolveHeroLook }`; `extract(scene, ctx)`. Without a context
  the key is absent. Breaking: `extractPassport` removed.
- `characters.voice` and `book.voices` → **`heroes.voice`** (`book.heroes`): audio is dirty only when the
  LOCKED reference changes (sha256 / ref_text) — the 0.2.0 rule; the narrator's voice → every scene, another
  hero's → scenes where it takes part or speaks (`unit.audio.speaker`).
- New exports: `sceneHasSpeaker`, `resolvedLooks`, `voiceKey`.
- `BookDataPort`: two more operations — `resolveHeroLook(book, chapter, scene, heroId)`,
  `passportHeroes(book)` (the video builder reads heroes only through the port).

## 0.2.0 (2026-11-12, unpublished)

Voice references (animastor-docs `architecture/VOICE_REFERENCES.md`).

- `assembleMergedDialogueWorkflow({script, defaultInstruct, speakers:[{name, referenceFile, referenceText}]})`:
  each speaker slot is `LoadAudio(locked reference) → VoiceClonePrompt`; unused slots are removed from
  the graph; the VoiceDesign loader is gone. Breaking: `speakers[].voice` no longer exists.
- New: `assembleNarrationWorkflow`, `assembleVoiceReferenceWorkflow`, `assembleVoiceTranscribeWorkflow`,
  `MAX_DIALOGUE_SPEAKERS`; `WORKFLOW_NAMES.voiceReference` / `voiceTranscribe`.
- Dirty grammar `book.voices`: audio is dirty only when the LOCKED reference changes (sha256 / ref_text);
  `timbre` / `manner` edits change no chunk.
- Depends on `animastor-comfyui-workflow-connector` ^0.2.0 (reference entity types).

## 0.1.2 (2026-11-10, unpublished)

- Prompt Dependency Registry: explicit unit fields of the behaviour feature —
  `unit.behaviour` → `video` only; `unit.state` and `unit.behaviour_locked` →
  no layer. Previously they hit the "unknown unit field → all layers"
  catch-all. No API change (patch, so `@animastor/orchestration`'s
  `^0.1.0` range keeps a single deduped copy).

## 0.1.1 (2026-09-26)

The dirty-grammar tier (scene-change → dirty-layer grammar) adopted from the
host post-reconnaissance (`refactor(backend): adopt pure analysis into
packages` 1900d931 + `fix(generation): export dirty grammar dependency graph`
d4894232). Additive release — no existing export, signature, or behavior
changed.

### Features

- New module `src/dirty-grammar/` — the scene-change → dirty-layer grammar:
  the Prompt Dependency Registry (per-layer field lists, cross-layer
  dependencies, character reference detection), the layer→layer dependency
  graph (`computeSceneDirtyLayers`, `getLayerDependencies`,
  `resolveDirtyLayers`, `DEPENDENCY_GRAPH`), scene-hash fingerprinting
  (`computeSceneHash`, `computeBookHash`, `shortHash`, `generateBuildId`),
  speech-estimation (`estimateSpeechDurationSec`), and the canonical
  cyr→latin map (`cyrToLatin`, `CYR_LATIN_MAP`). Pure sync, no I/O.
- New subpath export `@animastor/generation/dirty-grammar` and the
  `dirtyGrammar` tier on the root entrypoint.
- Fix: `src/core/media-registry.js` — corrected the relative require path
  for the registry bootstrap (host-adoption follow-up).

## 0.1.0 (2026-09-11)

First release — the media-generation domain core physically extracted from
the Animastor backend host: media capability registry, generation task
registry, per-asset state FSM contract, canonical artifact filename grammar,
shared prompt-assembly profile resolver, and the single
Generation→ComfyUI/GPU provider seam (Job Protocol v2 dispatch) behind the
four frozen S-6 ports.
