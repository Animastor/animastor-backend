# Changelog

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
