# Changelog

## 0.5.1 (2026-12-18, unpublished)

Passport provenance of the clothes (book «За пределами алгоритмов», 18.12.2026: `provenance.clothes.quote`
was the appearance quote).

- `resolveImaginedPassports`: the appearance search answer and a described character may carry
  `clothes_quote` — the verbatim sentence about the clothes. Found in the source → `provenance.clothes =
  { origin: "text", basis: "explicit", quote: clothes_quote, source_offset }`; absent or not in the text →
  the appearance quote, as before (one sentence often describes both: «одетый в летнюю серенькую пару, был
  маленького роста»). `clothes_quote` is not kept on the hero.
- Tests: `test/clothes-provenance.test.js` (the package's own; `npm test`).
- The scout cache of a big book keeps `clothes_quote` from `@animastor/vbook-runtime` 0.14.1
  (`scoutEntry`); with 0.14.0 such a hero keeps the appearance quote for the clothes.

## 0.5.0 (2026-12-07, unpublished)

VBook v5, step 2 — what the v5 format needs from the detector (animastor-docs
`architecture/VBOOK_FORMAT_V5.md` решение 17, §2).

- **Part epigraph:** every `parts[]` element carries `epigraph:
  { start_offset, end_offset } | null` — the text between the part header and
  the first chapter of the part, trimmed; `null` when that range is empty or
  the part has no chapter. Deterministic path and AI merge (`buildParts(partSegs,
  segments, sourceText)` — new third argument).
- **Part title line:** a separate line right below the part line
  ("ЧАСТЬ ПЕРВАЯ" + "ДОРОГА") becomes the part `title` when the header gave
  none (short, no sentence punctuation, not a structural header) and is never
  part of the epigraph. A title the LLM gave is cut out of the epigraph too.
- **`preface` is its own type** (ADR §2): `TYPE_LABELS.preface`; the keywords
  «предисловие» / preface / préface / Vorwort / przedmowa moved from
  `introduction` (and «préface» from `prologue`) to `preface`. `kind: "preface"`
  from the model is no longer dropped by the AI merge.
- `@animastor/vbook-runtime` stays declared `^0.8.0` (the modules used here —
  snake-guard, voice, imagined-passports, character-identity, passport-lint —
  did not change); the backend keeps one copy through its `overrides`.

## 0.4.0 (2026-12-06)

VBook v5, step 1 — structure detector (animastor-docs
`architecture/VBOOK_FORMAT_V5.md` §7). Additive for v4 consumers, except two
owner-approved changes marked **behavior**.

- **Fix:** a chapter right below a part header ("Часть первая" / "ЧАСТЬ
  ПЕРВАЯ" + "Глава 1") is no longer absorbed as the part's title line. Before,
  the chapter vanished together with the dropped part segment — its text was
  in no segment at all. Same guard in the AI merge (header continuation and
  the adjacent-line rule). New export `isStructuralHeaderLine(candidate)`.
- **Fix:** chapter titles after a Roman or word number: "Глава III. Земля" /
  "Глава первая. Земля" → title "Земля" (was "III. Земля" / "первая. Земля").
- New `number_text` — the number as written in the book ("3", "III",
  "первая", "Первая", "one"), null without a number (prologue, epilogue,
  unnumbered chapter): `numberText` on segments, `number_text` on
  `structure.chapters[]`. New export `parseHeaderNumber(rest, { words })`.
  `number` (integer) keeps its meaning — the reading-order counter.
- **Behavior:** `mapToStructureChapters` keeps `body` / `poem` (no longer
  collapsed into `chapter`). In v4 `create.js` still maps `body` to a
  `chapter`, but `buildSegmentIntro` returns null for it: text without
  structure gets no title card (ADR §1 item 8).
- **Behavior:** `parts[].name` is the full part line as in the book
  ("Часть первая", was "первая"). New part fields: `label`, `number_text`,
  `title`, `header_line`, `start_offset` (offset in the source text, as
  segments), `first_segment_index`. New export `buildParts(partSegs, segments)`.
- AI merge: keeps the LLM's `number_text` only when it is written verbatim in
  the anchored line (else parses the line); `number` is still renumbered 1..N,
  `number_text` never. Parts: LLM part elements, LLM `parts[]` anchored to a
  line, and deterministic parts all keep their position; the merge no longer
  drops deterministic parts. Base boundaries are anchored by offset (same
  "Глава 1" text in two parts no longer maps to the first line). `label` is
  the book's own word or null (no invented "Глава" for "1. Земля").
- Structure prompt (`structureTask.buildMessages`): asks for `number_text`
  verbatim and part lines as `kind: "part"` + `parts[].header_line`.
- `has_prologue` / `has_epilogue` unchanged (removed in step 2).

## 0.3.2 (2026-12-01, unpublished)

A passport is the permanent look (animastor-docs `architecture/VBOOK_FORMAT_V4.md`
§4). Needs `@animastor/vbook-runtime` **^0.8.0** (`./passport-lint`).

- `console.warn` — one line per hero — when a passport describes a moment
  (`[AGENT] passport of <id> describes a moment, not a permanent look: …`):
  after the characters answer is parsed (`charactersTask.normalize`) and after
  `resolveImaginedPassports` builds its heroes. Only a warning; the passport is
  not changed. Exported `warnSituationalPassports(characters)`.

## 0.3.1 (2026-11-29, unpublished)

Fix of the imagined passports (animastor-docs `architecture/VBOOK_FORMAT_V4.md`
§4b). Pairs with `@animastor/vbook-runtime` 0.7.1 (the host passes the
candidates by `hasTextAppearance`); the dependency range stays `^0.7.0` —
no new vbook-runtime API is used here.

- `resolveImaginedPassports`: provenance `origin: "text"` ONLY with an
  `appearance_quote` found in the source (before: `{ origin: "text" }` without a
  quote). New input `newIds`: a NEW hero of the window whose look has no
  verifiable quote goes to the appearance search (whole_text / scout) together
  with the candidates; not found → imagined. Left out by the threshold / limit,
  or imagining gave nothing → kept as the model gave it, without provenance
  (never dropped). A known hero is untouched. Result field `unquoted` (count).
- The model's `video_tokens` of a candidate never survive next to a searched /
  imagined look. `description` is still sent to `imagined_passport` as context.

## 0.3.0 (2026-11-29, unpublished)

Imagined passports, stage 1 (animastor-docs `architecture/VBOOK_FORMAT_V4.md` §4b).

- `extractCharacters`: `input.imaginedPassports` (the book flag). `true` keeps
  the `imagined_passports` block of `characters.md` — the model also lists
  significant people without a described appearance (`appearance: null`,
  `attributes`, `evidence`) and quotes the described ones (`appearance_quote`);
  `false` / absent cuts the block: the system prompt is byte-identical to the
  pre-0.3.0 one. Exported `characterPrompt(raw, enabled)`.
- New `resolveImaginedPassports(input, ports)`
  (`tasks/character-analyzer/imagined-passports.js`): threshold → appearance
  lookup (short text ≤ 40 000: one whole-text pass per book, cached; big book:
  one scout call per window over ±300 excerpts, cached per hero) → one
  imagining call for the rest. A «found» appearance must quote the text. Never
  throws for an AI failure. Prompts: host rules `appearance_search`,
  `imagined_passport`. Logged under the `analyze_characters` step type.
- `generateVoices`: a character with an imagined passport is voiced too; the
  request carries its attributes and says the appearance is imagined (only
  when such a character is in the list — otherwise the request is unchanged).
- `formatKnownHeroes`: heroes with an imagined passport go after the described
  ones of their group (no imagined hero → the old order).
- `@animastor/vbook-runtime` ^0.7.0.

## 0.2.0 (2026-11-16, unpublished)

VBook 4, step 2 (animastor-docs `architecture/VBOOK_FORMAT_V4.md` §5.1, §12).

- **Breaking:** the voice step (`generateVoices`) returns and writes
  `characters[i].voice = { timbre, manner, timbre_source }` instead of one
  `instruction` string. `timbre` — who sounds (constant; the reference is
  designed from it), `manner` — how the character usually speaks. The answer
  of the model is parsed by `voiceFromAnalysis` of
  `@animastor/vbook-runtime/voice`: plot-bound sentences are dropped from both
  fields, a voice without a timbre is refused and reported in `rejected`.
- A character that already has a voice is not asked for again and never
  overwritten; a voice for an id outside the list is dropped.
- `@animastor/vbook-runtime` ^0.5.0 (VBook 4). The nested 0.3.1 copy is gone.

## 0.1.1 (2026-11-13)

`@animastor/vbook-runtime` ^0.3.1 (input validation + `behavior.json` v2).
The nested 0.1.0 copy is gone; analysis prompts and outputs are unchanged.

## 0.1.0

- Initial release.
- Structure analysis (F1/F6) with deterministic fallback.
- Character extraction (F2).
- Voice description authoring (F7).
- Location extraction (F3).
- Scene analysis (F4).
- Unit analysis (F5).
- Deterministic structure detector (fallback + hallucination guard).
