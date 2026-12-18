# Changelog

## 0.14.1 (2026-12-18, unpublished)

- **Default narrator voice is neutral** (`lazy-book/draft.js` `defaultNarrator`): «A mature male voice,
  medium-low pitch, clear and even texture. Native <Lang> pronunciation.» / «Calm, neutral narration at an
  even, moderate pace, with clear articulation.» Was «…reflective, slightly melancholic» / «Slow literary
  narration, soft authority, philosophical tone» — an emotion and a genre tone every new book got whatever
  its text (book «За пределами алгоритмов», 18.12.2026). Only new books: `ensureNarrator` writes the file
  when there is none.
- `imagined-passports.cjs` `scoutEntry`: keeps `clothes_quote` (provenance of the clothes, ai-analysis 0.5.1).

## 0.14.0 (2026-12-18, unpublished)

Page text by overlay (animastor-docs `architecture/VBOOK_FORMAT_V5.md` §6.5; owner 18.12.2026). The image model draws
the background of a page; the host lays the text over it.

- Page fields `text_layer` {font, weight, italic, size, zone, align, color, effect} and `text_rendering`
  (`null` | `"overlay"` | `"model"`); schema `vbook-page-5` and the validator know them (a bad value is an error; an
  unknown font id or field — a warning).
- `./pages`: font set `TEXT_FONTS` (pt-serif, pt-sans, old-standard, cormorant-garamond, playfair, lora, alegreya,
  ruslan), `defaultTextLayer(kind, style)` (cover — top; epigraph — Cormorant Garamond Italic, right; soviet_book_page →
  pt-serif), `normalizeTextLayer`, `pageTextLayer`, `textLayerFieldError`.
- `pageBackgroundPrompt(kind, style, zone)` — bases without «typography», `empty area for title in <zone>, no text, no
  letters` in the positive prompt (cfg 1.0 ignores the negative). `makePage` stores it as `image.prompt` (was the
  typography prompt with the text).
- `pagePromptFor(page, mode)` (overlay | model), `stripPageTextBlock`, `isAutoPagePrompt`, `rebuiltPagePrompt(before,
  after)`, `pageTextMode(page, profileMode)` (`model_strict` reads as overlay in this release).
- `patchTextLayer(page, patch)` — a partial edit of the layer (editor PATCH, assistant paths): `null` → defaults; an
  object → its fields over the current layer; a bad field → `{ error, field }`.

## 0.13.0 (2026-12-17, unpublished)

The look reference A (animastor-docs `architecture/IMAGE_REFERENCES.md` §3.5, Р20–Р25; stage 2).

- `hero.outfit_refs{look_id | base: ref}` — the hero from head to toe in the clothes of the look: `kind: "full_body"`,
  `outfit_sha256` (normalised appearance + "\n" + clothes), `portrait_sha256`, `waist {file, sha256}`. Validator and
  schema `animastor.character/1` know the fields; older versions keep the key and warn `unknown_key`.
- `./image-refs.cjs`: `outfitOf`, `getOutfitRef`, `setOutfitRef`, `outfitRefFreshness` (stale: `outfit_changed`,
  `portrait_changed`), `usableOutfitRef`, `outfitRefState`.
- `PORTRAIT_SUFFIX` is the prompt of Р20; the previous one is still recognised (`OLD_PORTRAIT_SUFFIXES`).
- `./appearance-marks.cjs`: `asymmetricMarks(appearance)` — marks a picture may put on the wrong side (Р25).


## 0.12.0 (2026-12-12, unpublished)

Staleness of hero references (animastor-docs `architecture/IMAGE_REFERENCES.md` §7.1).

- New `./reference-freshness.cjs`: `referenceFreshness({source, sourceSha, currentSha})` → `{state: fresh | stale |
  user_uploaded, warning: reference_passport_changed | null}` — one rule for portraits and voices.
- `./image-refs.cjs`: `imageRefFreshness`, `imageRefSourceSha` (the stored hash, else the candidate metadata on disk: its
  hash or the prompt text), `usableLookImageRef` (what generation may take: never a stale portrait), `PORTRAIT_SUFFIX`.
  `imageRefState` is `outdated` exactly when the portrait is stale — never for an upload.
- `./voice`: `voiceReferenceFreshness`, `voiceSourceSha256` (narrator: timbre + manner); `isReferenceOutdated(voice,
  {id, buildDir})` reads the candidate metadata too.
- Schema `character-1`: only the descriptions of `appearance_sha256` and `source_timbre_sha256`.

## 0.11.2 (2026-12-12, unpublished)

- `./prompt-lang-lint`: quoted text is skipped in `image.prompt` of a unit too, not only in the prompt of a page
  (animastor-docs `07-agents-and-generators/LANGUAGE_ARCHITECTURE.md` §8): `a sign "Аптека"` is a lawful sign in the
  frame; Russian text outside the quotes is still reported. The other `unit.image` fields are unchanged.

## 0.11.1 (2026-12-12, unpublished)

The fields read by the models are English (animastor-docs `07-agents-and-generators/LANGUAGE_ARCHITECTURE.md` §8).

- New `./prompt-lang-lint`: `collectPromptFields(book)` (every filled model field: hero passport, looks, `look_patch`,
  voice, behaviour rule actions, unit image / video / state, locations, environment, bible, page prompts),
  `lintPromptLanguage(book)`, `writtenPromptFields(before, after)` (what an edit wrote, compared by text),
  `notEnglish(entries)`, `hasNonLatinLetter(text)`. A letter that is not Latin — `/(?!\p{Script=Latin})\p{L}/u`;
  quoted text of a page prompt (the inscription) is skipped.
- Both loaders add the non-blocking `hero_issues` warning `prompt_field_not_english`: one per hero (`hero_id`, `fields`,
  `count`, `findings`), one of the book without `hero_id` for the fields outside the hero files. Nothing is changed.
- Tests `test/prompt-lang-lint.test.js`.

## 0.11.0 (2026-12-11, unpublished)

Image references of a hero (animastor-docs `architecture/IMAGE_REFERENCES.md` §3, §6.2, §7; stage 1).

- New port `./image-refs.cjs` (also `imageRefs` in the entry point) — the one way to read and write the portrait of a
  look: `lookAppearance` / `portraitLookOf` (the appearance of a look without a scene, Р10: a look that keeps the
  base appearance uses the base portrait), `appearanceSha256` (sha256 of the normalised appearance: NFC, collapsed
  whitespace, final punctuation cut), `getLookImageRef` / `resolveLookImageRef` / `setLookImageRef` (base → the
  first `image_refs[]` element with `kind: "portrait"`, a look → `looks[].image_ref`), `imageRefProblem` /
  `normaliseImageRef`, `resolveImageRefFile` (only `refs/images/<hero>/<name>`, no `..`, no absolute path, no
  backslash or NUL, not another hero's folder), `imageRefState` → `ok | missing | mismatch | outdated`
  (computed on reading; `outdated` — the file is fine but the look's appearance changed since the portrait was
  drawn: `appearance_sha256` ≠; an upload without `appearance_sha256` is never outdated).
- New fields of `imageRef` (§6.2): `origin: "auto"`, `auto_verdict: "approved" | "review"`, `appearance_sha256`
  (64 hex). Validator and schema `animastor.character/1` accept them (no unknown-key warnings);
  `normaliseImageRef` keeps them (the lesson of `verification_override` in 0.8.0). A file name with `..` is a
  schema error in the validator as in the schema.
- Schema copy in animastor-docs updated, sha256 pin in `character-validator.test.js` follows it.
- Tests `test/image-refs.test.js` (12).

## 0.10.4 (2026-12-11, published)

Clothes and marks of an analysis passport (animastor-docs `architecture/IMAGE_REFERENCES.md` §11;
`reports/2026-12-10/image-refs-spike-2.md` §3.2–3.3).

- New `./appearance-marks.cjs` (also `appearanceMarks` in the entry point): `cleanAppearanceMarks(text,
  { origin })` and `cleanLook(look)` — deterministic English rules (rules, not an LLM) that soften only the
  mark formulations image models enlarge. A crease / furrow / line between (or above) the brows → "slight
  frown lines". Wrinkles and lines are NOT touched: they are a sign of age, and "an old man with deep
  wrinkles" / "a weathered face with heavy lines" must stay old. A scar loses only its intensifier (deep,
  angry, raw, red, ugly, disfiguring, prominent); length and shape are kept ("a long jagged scar across the
  left cheek" is unchanged, "a deep scar" → "a scar"). Moles / birthmarks lose size words (large, big,
  huge, prominent, noticeable, conspicuous, raised, bulging → "small") and keep their colour ("a large dark
  mole" → "a small dark mole", "a dark mole" unchanged). A field whose provenance origin is "user" is never
  rewritten. `MARK_RULES_VERSION = 2`; it bumps on a rule change.
- `lazy-book/create.js` applies it at the passport write barrier: the analysis `appearance` (described and
  imagined) reaches `hero.passport.appearance` already softened, and `passport.appearance_rules_version`
  records the rule version. An analysis look override (`scene.look_patch[hero].appearance`) goes through the
  same `cleanLook`. `clothes` and `video_tokens` stay the agent's — the prompts now ask for colour and cut of
  every garment. `character-validator` accepts `appearance_rules_version` on a passport and on a look.

## 0.10.3 (2026-12-07, unpublished)

VBook 5 step 4c (animastor-docs `architecture/VBOOK_FORMAT_V5.md`, решение 22: `layer_config` lives in PostgreSQL only).

- `book.json` never carries `layer_config`: `saveBookBundle` no longer keeps the copy found on disk, and
  `bundleFilesFromBook` drops the field — nothing on disk, nothing in an exported `.vbook`.
- A `layer_config` left in an older `book.json` is not read (`loadBook` / the book head drop it).
- `extractBookBundle` + `buildBookFromBundle` still hand the value of an imported archive to the host
  (`book.layer_config`), which seeds its PostgreSQL row before the first save.

## 0.10.2 (2026-12-07, unpublished)

VBook 5 step 4b (animastor-docs `architecture/VBOOK_FORMAT_V5.md` §10.4).

- The detector chapter map is an analysis cache: `book.json.analysis.structure_map` (`chapters`, `parts`,
  `segments`, `detected_at`) instead of `book.json.structure.chapters` (dropped on the next write). New
  `lazyBook.readStructureMap(bookMeta)` (reads the old field too). Schema: `bookMeta.analysis`.
- A part title on its own line («ЧАСТЬ ПЕРВАЯ\nДОРОГА»): the title page `source_start/end` covers both lines
  (`pages.headingSourceEnd`), so the coverage audit no longer reports the title as a gap.

## 0.10.1 (2026-12-07)

Narration of pages (animastor-docs `architecture/VBOOK_FORMAT_V5.md`, решения 18–19, owner 07.12). The picture
(`text`) and the labels keep the book's layout and case; only `audio.text` changes.

- `audio.text` is one line: indents, line breaks and repeated spaces collapse; lines join with a space, or with a
  full stop when a line does not end with a punctuation mark; a final full stop when missing (the epigraph
  «Не всё то золото, что блестит.\n            Пословица» → «Не всё то золото, что блестит. Пословица.»).
- A line set in capitals is read in ordinary case: «ЧАСТЬ ПЕРВАЯ. ДОРОГА» → «Часть первая. Дорога.»; Roman numerals
  stay («ГЛАВА III» → «Глава III.»); a line with lowercase letters is unchanged. The author of the cover in capitals
  becomes a name («ЛЕВ ТОЛСТОЙ» → «Лев Толстой»).
- New exports of `./pages`: `speechText`, `speechCase`, `nameCase`.

## 0.10.0 (2026-12-07)

**Breaking — VBook 5** (animastor-docs `architecture/VBOOK_FORMAT_V5.md`, step 2: the format core). No
compatibility with VBook 4 and no migration (решение 12): every book is generated again. A minor bump on 0.x —
consumers on `^0.9.0` / `^0.5.0` do not pick it up by themselves; the backend pins one copy through its
`overrides`.

- **Version:** writers emit `manifest.vbook_version = 5`; readers accept `5`, `"5"`, `"5.x"`; 4 and older →
  `UNSUPPORTED_VBOOK_VERSION` (as 3.1 in v4), the body says `supported: 5`.
- **Pages** (`./pages`, §4.1): `{ page_id: pg-XXXXXXXX, kind: cover | part_title | epigraph | chapter_title,
  text, audio: { voice, text } | null, style, image.prompt, hold_seconds, source_start/end }`;
  `PAGE_HOLD_SECONDS_DEFAULT = 5`, `PAGES_CHAPTER = '_pages'`. `book.json.cover` — only when the detector found a
  title; narration by language (ru «Автор. «Название».», en and others «Title, written by Author.»).
  `structure.parts[] = { part_id: pt-XXXXXXXX, label, number_text, title, header_line, title_page,
  epigraph_page }` (+ `first_segment_index`, `start_offset` for bootstrap); the epigraph page is the detected
  text range verbatim (решение 17).
- **Chapters:** only real sections; `type` as in ADR §2 (`preface` too, `body` stays `body`, `poem` → `body`),
  `segment_index` (was `chapter_index`), `number_text`, `label`, `title`, `header_line`, `part_id`,
  `title_page` (every type except body; the heading as written in the book — no `SEGMENT_LABELS` dictionary).
  Order = `chapters_order` only: a new chapter goes after the last listed chapter with a smaller
  `segment_index`, nothing is re-sorted (an editor chapter stays in place). `DuplicateSegmentIndexError`
  (`duplicate_segment_index`) replaces `DuplicateChapterIndexError`; `findChapterBySegmentIndex`,
  `assertUniqueSegmentIndex`, `insertIntoChaptersOrder` replace `findChapterByIndex`,
  `assertUniqueChapterIndex`, `buildChaptersOrder`. Window option `segmentIndex` replaces `chapterIndex`.
- **Reading:** `collectScenes` — scenes only; `collectPages` — `{ page, owner: { kind, id } }`;
  `collectPlaybackOrder(book, { lang })` — cover → [part title → part epigraph at the first chapter of the part]
  → chapter title → scenes, elements with `gen_chapter_id` / `gen_scene_id` (`_pages` / page_id for pages) and
  `label`; `findPage`. Labels (`./labels`): chapters as in the book, part prefix when a «Глава 1» repeats in
  different parts, «Сцена N» over scenes only, page captions; ru/en.
- **Schemas:** `schemas/vbook-bundle-5.schema.json` + `schemas/vbook-page-5.schema.json` (replace
  `vbook-bundle-4`); the validator mirrors them. An unknown page kind and `video.action` are kept and reported
  in the new `warnings` of `validateBundleObject` / `validateBundleFile`. Refused: `chapter.chapter_index`,
  `chapter.intro`, scene types `chapter_intro` / `cover`, unit type `typography`, chapter type `cover`.
  `validateBundleFile('book.json')` now checks the cover and the parts.
- **Removed (ADR §9):** `createChapterIntroScene`, `createCoverChapter`, `saveCoverChapter`, `buildSegmentIntro`
  and `SEGMENT_LABELS`, the migration `chapter_intro → chapter.intro`, the lazy-parse path
  (`lazy-book/parse.js`, `buildLazyChapterIntro`, `lazyParseNextWindow`, `lazyParseChapter`, export
  `./lazy-book/parse`), `collectSceneList`, `chapter_intro_style`, `has_prologue` / `has_epilogue` (not written,
  not read), the `ch.chapter_id ?? ch.chapter` fallbacks, `UnitType.TYPOGRAPHY`, `getCoverPath`, the typography
  style branch for AI scenes. A repeated first window keeps nothing from the old scenes.

## 0.9.0 (2026-12-06)

Auto voice reference (animastor-docs `architecture/AUTO_VOICE_REFERENCE.md`,
owner's decisions 06.12): an audio command that finds no reference makes one
and pins it itself.

- `voice.reference.origin` (`"auto"`, stored only for an auto reference) and
  `voice.reference.verdict` (`approved | review`, the verdict of the check it
  was pinned with; `review` → the card shows «прослушайте»).
- Voice port: `referenceProblem` rejects other values; `normaliseReference` /
  `setCharacterVoiceReference` / `getCharacterVoice` keep both (0.8.x drops
  them silently). New exports `REFERENCE_ORIGINS`, `REFERENCE_VERDICTS`.
- Character validator and `animastor.character/1` schema: known keys of
  `voice.reference`, checked as enums.

## 0.8.1 (2026-12-05, unpublished)

Voice reference pinned past a failed transcript check (animastor-docs
`architecture/VOICE_REFERENCES.md` §5.4, owner's decision 05.12).

- `voice.reference.verification_override` (boolean, stored only when `true`):
  the automatic check failed and a person pinned the candidate explicitly
  («Использовать всё равно», `POST …/voice/reference {override: true}`).
  `verification` stays `passed`, so `isReferenceVerified` is unchanged.
- Voice port: `referenceProblem` rejects a non-boolean flag;
  `normaliseReference` / `setCharacterVoiceReference` / `getCharacterVoice`
  keep it (0.8.0 dropped it silently).
- Character validator and `animastor.character/1` schema: a known key of
  `voice.reference` (no `unknown_key` warning), checked as a boolean.

## 0.8.0 (2026-12-01, unpublished)

A passport is the hero's permanent look (animastor-docs
`architecture/VBOOK_FORMAT_V4.md` §4, owner's decision 01.12). The passport is
injected into every frame, so a pose, a place, an object in the hands, the
emotion of a moment or a work attribute in it pulls every frame towards that
moment (book ba_1796101363443: «stooped from sitting at screens», «long hours at
a desk», «calm, attentive expression», «lanyard»).

- New `passport-lint` (export `./passport-lint`): `lintPassport({ appearance,
  clothes })` → `[{ field, fragment, match, kind }]`, kind `pose | place |
  object_in_hands | momentary_emotion | work_attribute`; `passportLintLine(id,
  findings)` — one log line or null. Pure, English dictionaries, whole words
  (a hyphen is part of a word: «stand-up collar», «table-flat»), explicit
  permanent phrases excluded («laugh lines», «frown line», «reading glasses»,
  «a habitual frown», «stands out», «school uniform» …). Only reports.
- `collectBookHeroIssues` (both loaders, the draft loader): new NON-blocking
  `hero_issues` code `passport_situational` — `{ hero_id, code, findings,
  message, blocking: false }`, one per hero with a passport that has findings.
  Computed on read, whatever wrote the passport (text, imagined, chat agent,
  editor); nothing is cut or changed. Base passport only; looks are scene
  looks by design (§4a).

## 0.7.1 (2026-11-29, unpublished)

Fix of the imagined passports (animastor-docs `architecture/VBOOK_FORMAT_V4.md`
§4b: `description` is not an appearance). Live run 2026-11-29 on nemotron:
the extraction model gives `appearance: null` plus the usual `description`
(a profession), and the barrier took the description for an appearance.

- `character-identity`: `hasTextAppearance(character)` — the look of the
  imagined_passports mode: `passport.appearance` / `appearance` / `clothes`
  only, placeholders empty, never `description`. `isNoInformationText`,
  `cleanPassportField` — a placeholder field («Not described in the text.»,
  «не описана», «unknown»): `NO_INFORMATION_TOKENS` plus the stub words.
  `hasRealAppearance` (the character barrier) is unchanged.
- `lazy-book` `createFromAnalysis` / `appendToBook`: `analysis.imaginedPassports
  === true` → the passport takes no `description` fallback and the
  described-hero barrier uses `hasTextAppearance`. Every book: a placeholder
  appearance / clothes is an empty field.
- `lazy-book/appearance`: `sanitizeVideoTokens` drops placeholder tokens;
  `fragmentAppearanceForVideo` cuts placeholder parts first (text without a
  placeholder reaches it unchanged) and collapses the double space of the
  age/build replacement; new `stripPlaceholderParts`.
- `lazy-book/paths` `generateBookId`: an empty slug no longer produces an id
  starting with `_` (`_<ms>` was refused as `INVALID_BOOK_ID` on TXT import,
  live check 2026-11-29 §4.2); the fallback is `book`, and the trailing `_`
  left by the 48-character cut is trimmed. Cyrillic titles keep their slug
  (`BOOK_ID_RE` allows it); the multipart UTF-8 file name decoding is fixed in
  the backend (`middleware/input-guard.js`).

## 0.7.0 (2026-11-29, unpublished)

Imagined passports, stage 1 (animastor-docs `architecture/VBOOK_FORMAT_V4.md`
§4, §4b; owner's decision 27.11: an imagined hero is better than a missing one).

- `passport.provenance` — optional, per field (`appearance`, `clothes`,
  `video_tokens`): `{ origin: text | imagined | web | user, basis?: explicit |
  inferred, quote? (≤ 1000), chapter_id?, scene_id?, unit_id?, source_offset?
  (≥ 0), confidence? (0..1) }`. `character-validator.cjs` (`KNOWN_KEYS`,
  `checkPassport`) and `schemas/character-1.schema.json` (`$defs.provenanceEntry`)
  agree; the schema is byte-equal to animastor-docs.
- New `./imagined-passports` (deterministic half, no I/O): mention counting
  (name + aliases, Snowball stems, whole words), dialogue lines, the «not an
  extra» threshold (`role` protagonist/antagonist/supporting, or ≥ 3 mentions,
  or ≥ 2 lines; never generic / placeholder), the per-window limit
  (`MAX_NEW_IMAGINED_PER_WINDOW` = 4), the scout range (window → end of chapter
  + next chapter, `SCOUT_MAX_CHARS` = 25 000), ±300 excerpts (merged ≤ 900,
  ≤ 6 per hero, outside the already-read window first; `SCOUT_CALL_MAX_CHARS`
  = 16 000 per scout call), quote
  verification, provenance entries, the cache kept in
  `book.json` `analysis.imagined_passports`.
- New `./stemmer`: the Snowball Russian stemmer (from the published algorithm,
  no dependency) and a light Latin stem.
- `lazy-book/create.js`: `buildPassport` writes `passport.provenance` when the
  analysis gives it (`passport_provenance`); the barriers
  (`hasDescribedAppearance`, `describedIds`) accept an imagined passport;
  `analysis.imaginedPassportsCache` → `book.json` `analysis.imagined_passports`.
  Without provenance from the analysis the passport is the pre-0.7.0 one.
- `hero-analysis.cjs` `workingCharacterFromHero`: a hero with an imagined
  passport carries `passport.provenance` and `passport_origin: 'imagined'`; the
  working `attributes` (sex, age, character …) ride along between windows.
  `mergeWindowIntoHero` is unchanged (field-by-field text > imagined: stage 2).

## 0.6.0 (2026-11-26, unpublished)

Bootstrap idempotency (animastor-docs `architecture/BOOTSTRAP_IDEMPOTENCY.md`;
ba_1795695606197 — two «Пролог» files with `chapter_index` 0).

- `createOrAppendScenes` (`createFromAnalysis` / `appendToBook`) finds the
  existing chapter by `chapter_index` for the **first window too** and reuses
  its `chapter_id`; the first window **replaces** the chapter's scenes (the
  typography `chapter_intro` scene is kept), later windows still append.
- Invariant: two chapter files with one `chapter_index` → `DuplicateChapterIndexError`
  (`code: 'duplicate_chapter_index'`, message names both files) — checked before
  any write of a window and when `structure.chapters_order` is built
  (`create.js`, both builders of `parse.js`); never a silent duplicate.
- `lazy-book/chapter-utils`: `readChapterFiles`, `assertUniqueChapterIndex`,
  `findChapterByIndex`, `buildChaptersOrder`, `DuplicateChapterIndexError`.

## 0.5.0 (2026-11-14, unpublished)

### Step 4 additions (2026-11-18)

- `character-store.removeCharacterEntry(bookDir, name)` / `isPlainEntryName` —
  delete one entry of `characters/` by its file name (a broken file whose name
  is not a hero id, owner's decision В14); a link is removed as a link.
- `voice.reference.source_timbre_sha256` — sha256 of the timbre a reference was
  made from (schema, validator, port); `voice.timbreSha256`,
  `voice.isReferenceOutdated` (owner's decision 18.11).
- `heroes.addPossibleDuplicates(bookMeta, entries)` — `book.json`
  `analysis.possible_duplicates`; the loaders show live entries as
  non-blocking `hero_issues` `possible_duplicate` (`lazy-book/create.js` writes
  `analysis.possibleDuplicates` of a window).
- `heroes.collectSceneHeroIssues(book)` — non-blocking `unknown_participant`
  for a scene participant that names no hero; the full and draft loaders and
  `buildBookFromBundle` add it.

VBook 4 — "one file per hero" (animastor-docs `architecture/VBOOK_FORMAT_V4.md`,
step 1 of §12). **Breaking: VBook 3.1 is not readable and there is no
migration.**

### Format

- Layout on disk and in a `.vbook`, by exact path: `manifest.json`
  (`vbook_version: 4`, integer; `"4"` and `"4.x"` are also read), `book.json`
  (`structure.chapters_order`, `structure.characters_order`), optional
  `bible.json` / `locations.json` / `source.txt`, `behaviour.json`,
  `characters/<id>.json` (schema `animastor.character/1`), `chapters/ch-*.json`.
  `characters.json`, `voices.json`, `behavior.json`, `mentions.json` are gone.
- In memory: `{ manifest, book, bible, locations, behaviour, heroes[],
  hero_issues[], chapters[] }`. `book.characters` / `voices` / `behaviors` /
  `mentions` are removed; a book object that still carries one is refused.

### Added

- `src/heroes.cjs` — `findHero`, `passportHeroes`, `narrator`, `voiceInstruct`,
  `buildAliasIndex`, `heroRules`, `sortHeroes`, `collectBookHeroIssues`,
  `CANONICAL_ID_RE`, `RESERVED_HERO_IDS`, `isCanonicalHeroId`, `isValidHeroId`.
- `src/looks.cjs` — `resolveHeroLook(book, chapter, scene, heroId)`.
- `src/character-store.cjs` — the only writer of hero files: `listCharacters`,
  `inspectCharacter`, `readCharacter`, `writeCharacter`, `updateCharacter`,
  `removeCharacter`, `atomicWriteFile` / `atomicWriteJson`,
  `cleanStaleTempFiles`, `HeroStoreError` (`invalid_hero_id`, `reserved_id`,
  `invalid_character`, `hero_file_broken`, `narrator_required`,
  `path_is_link`). Paths go through `joinInside`; symbolic links are never
  followed; writes are temp file → fsync → rename.
- `src/character-validator.cjs` — `validateCharacterFile(doc, {filename})`,
  `validateBehaviourGlobals(doc)` (also exported from `bundle-validator.cjs`).
- `src/vbook-version.cjs` — `assertSupportedVbookVersion(manifest)`,
  `BookModelError('UNSUPPORTED_VBOOK_VERSION')`, `unsupportedVersionBody`.
- `exportBookBundle(bookId, {skipBroken})`, `bundleFilesFromBook(book)` — one
  serializer for save and export; export goes by the format whitelist.
- Voice port: `resolveReferenceFile(buildDir, ref, heroId?)`,
  `referenceState(buildDir, ref, heroId?)`.
- `schemas/character-1.schema.json` (byte copy of the normative schema),
  `schemas/vbook-bundle-4.schema.json`.

### Changed (breaking)

- `loadBook` / `loadDraftBook` / `bookModel.loadBook` throw
  `BookModelError('UNSUPPORTED_VBOOK_VERSION')` for a 3.1 book, a book without
  a version and a newer one; `null` now means only "no such book".
- `saveBookBundle(book)` saves the object only; the raw-files mode
  (`saveBookBundle(book, files)`) is removed. Everything is validated before
  the first write; hero files are written only when changed, and a broken hero
  file is never overwritten or deleted.
- `extractBookBundle` / `buildBookFromBundle` take exact paths: no suffix
  search, no prefix folder (`MANIFEST_NOT_IN_ROOT`), no chapter files in the
  archive root. An archive with a broken hero file is refused
  (`HERO_FILE_BROKEN`, status 422, `.issues`).
- `safe-paths`: the entry whitelist is the v4 layout; `classifyBundleEntry`.
- Voice port storage: `voices.json[id]` → `characters/<id>.json` → `voice`.
  Names, fields and checks of the port are unchanged; a reference must point
  into the hero's own folder; `model` / `seed` without a value are stored as
  absent keys.
- lazy-book: a new book is created with `characters/narrator.json` and
  `behaviour.json`; `create.js` writes heroes through the character store, no
  longer writes `mentions.json`, keeps the voice of an existing hero, and
  writes `scene.look_patch` instead of `scene.passport`. `getCharactersPath`,
  `getMentionsPath`, `getVoicesPath`, `getBehaviorPath` are removed
  (`getCharactersDir`, `getBehaviourPath`).

### Step 2 — the analysis writes heroes (same unpublished 0.5.0)

- `src/hero-id.cjs` — `normalizeHeroId` (fixed Cyrillic table, lower case,
  `_`, ≤ 64), `assignHeroIds` (a hero keeps its id across windows — matched by
  name / alias, or by its own id incl. after transliteration unless that id is
  shared; collisions inside a window and reserved ids get `_2`, `_3`),
  `mergeAliases`.
- `src/hero-analysis.cjs` — `registryFromBook`, `mentionsFromBook`,
  `normalizeWindowCharacters`, `aliasAdditions`, `mergeWindowIntoHero`.
- Voice port: `voiceFromAnalysis` (`{timbre, manner}` → a voice block,
  plot-bound sentences dropped, refused without a timbre), `isVoiceProtected`,
  `isReferenceVerified`; cleanup rules v2.
- `lazy-book/create.js`: ids are normalised (nothing is skipped for its id),
  aliases come from the mentions of the window, a later window only adds what
  a hero lacks; `scene.look_patch` is written only where it differs from the
  resolved look.
- `character-identity`: an id with a collision suffix is not identity
  evidence; working voices `{timbre, manner}` and aliases are merged without
  replacing.
- Owner's decisions on step 1 (В1–В9): the reference schema equals the port
  (.wav only; `ref_text`, `source`, `locked` required), reserved ids
  `chapters` / `source`, a broken `behaviour.json` opens with defaults
  (`behaviour_file_broken` on write / export), an empty look value is an
  absent value (`empty_value`), `narrator_missing` is a warning.

### Removed

- `src/behavior-schema.cjs` (subpath `./behavior-schema.cjs`, `behaviorSchema`
  on the root), `addDirToZip`, `schemas/vbook-bundle-3.1.schema.json`.

## 0.4.0 (2026-11-12, unpublished)

Character voice port + voice references (animastor-docs
`architecture/VOICE_REFERENCES.md`).

### Added

- Stricter input validation for book storage (same change as 0.2.1 / 0.3.1,
  see 0.3.1 below).

- `src/voice.js` (subpath export `./voice`, also `voice` on the root) — the ONE
  access point to a character's voice: `getCharacterVoice`, `listVoiceIds`,
  `setCharacterVoiceReference`, `setCharacterVoiceDescription`,
  `narratorVoiceId`, `voiceDesignDescription`, `cleanVoiceDescription` /
  `voiceFromDescription` (rule-based cleanup, no LLM), `referenceProblem`.

### Changed (breaking)

- `voices.json[id]` is `{timbre, manner, timbre_source, reference}`; the
  `instruction` field is no longer read or written. Lazy-book create stores
  analysis descriptions through `voiceFromDescription` (timbre_source
  `cleaned`); the default narrator is `{timbre, manner}`.
- Bundle validator checks `timbre` / `manner` / `timbre_source` and the
  `reference` link (`voices/<id>/<candidate>.wav`, sha256, source,
  verification, locked). Audio files are never part of the bundle.

## 0.3.1 (2026-11-13)

Stricter input validation for book storage.

- Book ids and build ids are checked against a fixed grammar before any disk
  access; resolved paths must stay inside the configured root
  (`./safe-paths`: `assertBookId`, `assertBuildId`, `assertInside`, `joinInside`).
- `.vbook` import accepts only the format 3.1 file set; other entries are
  skipped and never written; malformed archives are refused. Archive size and
  entry count are limited.
- `resetBook` removes only a book directory inside the books root.
- Book export skips links.
## 0.2.1 (2026-11-13)

Same input-validation fix, published as 0.2.1 for the incident hotfix; see
0.3.1 above for the full list.

## 0.3.0 (2026-11-10, unpublished)

behavior.json schema v2 (behaviour rules, phase 0 — animastor-docs
`architecture/VBOOK_BEHAVIOUR.md`).

### Added

- `src/behavior-schema.cjs` (subpath export `./behavior-schema.cjs`, also
  `behaviorSchema` on the root): `normalizeBehaviors`, `ensureBehaviorsV2`,
  `behaviorCharacters`, `toApiBehaviors`, `projectBookBehaviorsForApi`,
  `mergeIncomingBehaviors`, `flatToCharacters`, `BEHAVIOR_RESERVED_KEYS`.
- `removeCharacterBehaviors(book, characterId)` — character-delete cascade:
  drops `characters.<id>` and every rule with `scope:"character"` bound to it.
- Lazy-book create keeps optional IU fields `state`, `behaviour`,
  `behaviour_locked` and a pre-assigned unit `id`.

### Changed

- behavior.json on disk and in memory is
  `{schema_version: 2, rules: [], characters: {<id>: …}}`. A file without
  `schema_version` (v2.1) is migrated on load (`loadBook`, `.vbook` import):
  every top-level key becomes a `characters` entry. `saveBookBundle` always
  writes v2; a new book is seeded with an empty v2 document instead of `{}`.
- Bundle validator checks the v2 shape (`schema_version === 2`, `rules[]` with
  unique non-empty `id`, `characters` object); v2.1 files are still accepted.

## 0.2.0 (2026-09-26)

Parser Core physically moved out of this package into the standalone
[`@animastor/parser`](https://www.npmjs.com/package/@animastor/parser)
package (C13–C15 extraction). This is a breaking release for consumers of the
removed subpath exports; the book-model surface is unchanged.

### Breaking

- Removed `src/parser-core.js`, `src/language-detector.js`,
  `src/contracts/parser-contract.js`, `src/contracts/legacy-projection.js`
  and `src/lazy-book/parser.js` — the parser implementation now lives in
  `@animastor/parser`.
- Removed subpath exports `./language-detector` and `./lazy-book/parser`.
  Migrate to `@animastor/parser` (root) or
  `@animastor/parser/language-detector` — the re-exported API is identical.
- Dependency change: `tinyld` removed (moved with the language detector);
  `@animastor/parser ^0.1.0` added (registry dependency, replaces the
  monorepo `file:` link).

### Unchanged

- The canonical Book Model facade (`./book-model.cjs`), bundle CRUD,
  lazy-book lifecycle, bundle validation, snake-guard / character-identity /
  scene-title-utils and the JSON schemas are untouched; the parser contract
  DTOs keep flowing through the same call signatures (now re-exported from
  `@animastor/parser`).

### C13 Parser contract (pre-release state, superseded by the move above)

- The contract work that first landed here (canonical `ParserResult`/
  `ChapterMap` DTO + validators, legacy chapter projection,
  `buildChapterMap` port alias) moved with the parser into
  `@animastor/parser` 0.1.0.

## 0.1.0 — 2026-09-07

### Physical extraction (relocation checklist §2 COMPLETE)

- The runtime physically moved from `backend/src/book/` into `src/` of this
  package: bundle CRUD (`index.js`), Book Model facade (`book-model.cjs`),
  validator (`bundle-validator.cjs`), booksRoot port (`books-root.js`),
  lazy-book runtime (`lazy-book/`), and the extraction companions
  (`language-detector.js`, `character-identity.js`, `snake-guard.js`,
  `scene-title-utils.js`) — audit §1.1.
- `exports` map for every legacy host entry point; dependencies:
  `adm-zip` + `tinyld` only (guarded by `backend/tests/architecture/vbook-package-boundary.test.js`).
- The host keeps one-line re-export shims at the legacy paths
  (`backend/src/book/**`, `backend/src/services/language-detector.js`,
  `backend/src/utils/{character-identity,snake-guard,scene-title-utils}.js`).
- `backend/src/book/book-deletion.cjs` moved to host services
  (`backend/src/services/book-deletion.cjs`) — deletion orchestration is
  host doctrine, outside the package scope.
- Package-owned standalone test suite (`npm test`): booksRoot fail-closed
  port, id grammar, draft lifecycle → bundle round-trip, Book Model facade,
  validator C1 rules, doctrine companions (audit E1/E2).

### Preparation (previous commit)

- `booksRoot` port — `configureBooksRoot()` (static string or live
  `() => config.BOOKS_DIR` provider), fail-closed getters; the package
  never imports host config nor reads `process.env`.
- `structureDetector` port — `setStructureDetector()` injectable binding
  (Parser ≠ VBook); the ChapterMap contract is the seed of C13.
- `schemas/vbook-bundle-3.1.schema.json` mirroring the validator rule by
  rule; public-API freeze + ownership map in the README.

## 0.1.0-rc1 — PREPARATION (superseded by 0.1.0)

Package boundary preparation for the extraction of `backend/src/book/` into
`@animastor/vbook-runtime`. No physical move in that commit — the code lived
in the backend tree, wired through the ports.

- Package manifest (`package.json`) with the frozen dependency surface:
  `adm-zip` + `tinyld` only.
- Public API freeze list (README, audit §4.1).
- `booksRoot` port: `configureBooksRoot()` / fail-closed getters; host
  composition root binds `config.BOOKS_DIR`; `runtime-config` require removed
  from the book domain.
- `structureDetector` port: `setStructureDetector()` / fail-closed getter;
  host composition root binds the real `services/structure-detector`.
- `schemas/vbook-bundle-3.1.schema.json` — canonical bundle contract mirroring
  `bundle-validator.cjs` (audit A1), pinned by the validator↔schema sync test.
- Ownership map frozen: bundle/book canonical state → package; snapshots,
  deletion orchestration, Redis/PG/GPU Hub → host.
- Boundary guards: `backend/tests/architecture/vbook-package-boundary.test.js`,
  `backend/tests/architecture/vbook-bundle-schema.test.js`.
