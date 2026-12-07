# Changelog

## 0.1.3 (2026-12-07, unpublished)

VBook v5, step 2. Additive — `PARSER_CONTRACT_VERSION` stays 1. Patch for the
same reason as 0.1.2 (vbook-runtime depends on `^0.1.0`).

- `PARSER_SEGMENT_TYPES` += `preface` (ADR §2: its own chapter type).
- `validateParserResult`: optional part field `epigraph` — `null` or
  `{ start_offset, end_offset }` inside the source text, `end > start`;
  error code `INVALID_PART_EPIGRAPH`. Typedef `ParserPart.epigraph`.

## 0.1.2 (2026-12-06)

VBook v5, step 1 (animastor-docs `architecture/VBOOK_FORMAT_V5.md` §7).
Additive contract change — `PARSER_CONTRACT_VERSION` stays 1; old maps stay valid.
Patch, not minor: `@animastor/vbook-runtime` 0.8.x depends on `^0.1.0`; a 0.2.0
would install a second, unbound parser copy under vbook-runtime.

- `validateParserSegment`: optional `numberText` (string or null) — the
  chapter number as written in the book.
- `validateParserResult`: optional part fields `label`, `number_text`,
  `title`, `header_line` (string or null), `start_offset` (integer within the
  source text, or null), `first_segment_index` (index into `segments`, or
  null). New error codes `INVALID_PART_FIELD`, `INVALID_PART_OFFSET`,
  `INVALID_PART_SEGMENT_INDEX`. New typedef `ParserPart`.
- Legacy chapter DTO (`legacy-projection.js`, `splitIntoChapters`) unchanged.

## 0.1.1 (2026-09-26)

Text-ingest analysis tier adopted from the Animastor host
(`refactor(backend): adopt pure analysis into packages`, 1900d931).
Additive release — no existing export, signature, or behavior changed.

### Features

- New module `src/source-coverage.js` — verbatim text-coverage analysis
  (`normalizeTextForCoverage`, `buildCoverageIndex`, `skipWhitespaceForward`,
  `rawOffsetToNormalizedIndex`, `looksLikeChapterTitle`, `isAllCapsHeading`,
  `findNarrativeStartOffset`, `getLastSentenceFragment`, `buildSceneEndNeedles`,
  `findLastSceneEndOffset`, `splitTextIntoNormalizedSentences`,
  `trySentenceLevelMatch`, `computeSceneCoverage`); 13 new exports on the
  root entrypoint.
- New module `src/encoding-detect.js` — ingest decode / encoding detection
  (`decodeBuffer`, `detectBom`, `scoreText`, `ENCODING_LABELS`); 4 new exports
  on the root entrypoint (root total now 39).
- New subpath exports: `@animastor/parser/source-coverage`,
  `@animastor/parser/encoding-detect`.

### Dependencies

- Added `iconv-lite ^0.6.3` (buffer decode behind `decodeBuffer`).

## 0.1.0 (2026-09-08)

First release — Parser Core extracted from `@animastor/vbook-runtime`.

### Features

- `splitIntoChapters(text)` — chapter/segment detection via injectable structure-detector port
- `splitIntoScenes(chapterText)` — scene splitting (paragraph/break-based)
- `splitIntoUnits(sceneText)` — unit segmentation
- `firstMeaningfulChapter(chapters, sourceText)` — skip short/preface chapters
- `detectLanguage(text)` — ISO 639-1 language detection (tinyld)
- `detectLanguageWithConfidence(text)` — language detection with confidence score
- `injectChapterMarkers(text)` — inject `[ГЛАВА: ...]` markers for ALL-CAPS headings
- `setStructureDetector(detector)` / `getStructureDetector()` — composition root seam
- C13 Parser contract: `validateParserResult`, `validateParserSegment`, `assertValidParserResult`, `validateLanguageResult`, `isValidStructureDetectorPort`, `assertStructureDetectorPort`
- `ParserResult` / `ChapterMap` canonical DTOs
- Legacy chapter projection: `mapToLegacyChapters`, `segmentToLegacyChapter`, `offsetToLine`
- Subpath exports: `@animastor/parser/contracts/parser-contract`, `@animastor/parser/contracts/legacy-projection`, `@animastor/parser/language-detector`
