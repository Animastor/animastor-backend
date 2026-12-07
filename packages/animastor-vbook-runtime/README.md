# @animastor/vbook-runtime

Canonical **VBook 5** bundle/book runtime (animastor-docs `architecture/VBOOK_FORMAT_V5.md`: pages — cover, part
title and epigraph, chapter title — real chapters and scenes; one file per hero — `characters/<id>.json`; VBook 4
and 3.1 are not readable): multi-file bundle CRUD, draft/import lifecycle, bootstrap windows by `segment_index`,
playback order and labels, bundle validation, canonical id grammar and the on-disk path layout.

**Status: EXTRACTED.** The runtime physically lives in this package
(`src/`); the host keeps one-line re-export shims at the legacy paths
(`backend/src/book/**`, `backend/src/services/language-detector.js`,
`backend/src/utils/{character-identity,snake-guard,scene-title-utils}.js`).
The composition root (`backend/src/backend.cjs`) binds both ports through the
package entry points. See
[`docs/architecture/VBOOK_RUNTIME_RELOCATION_CHECKLIST.md`](https://github.com/Animastor/animastor-docs/blob/main/architecture/VBOOK_RUNTIME_RELOCATION_CHECKLIST.md)
(COMPLETE) and
[`docs/03-audit/VBOOK_EXTRACTION_READINESS_AUDIT.md`](https://github.com/Animastor/animastor-docs/blob/main/03-audit/VBOOK_EXTRACTION_READINESS_AUDIT.md).

## Standalone use

```bash
npm install        # deps: adm-zip + tinyld (dev: mocha + chai)
npm test           # package-owned suite, no host/PG/Redis
```

The package never reads `process.env`. Before any book operation, bind the
filesystem root and (for parsing) a structure detector:

```js
const { configureBooksRoot } = require('@animastor/vbook-runtime/books-root');
const { setStructureDetector } = require('@animastor/vbook-runtime/lazy-book/parser');
configureBooksRoot('/data/books');            // string or () => string provider
setStructureDetector(myStructureDetector);    // { buildDeterministicMap(text) }

## Ownership map (frozen)

| Concern | Owner |
|---|---|
| Bundle/book canonical state, layout, id grammar, validator | **this package** |
| `{booksRoot}` location (env, docker mounts) | host (injected via `configureBooksRoot`) |
| `{booksRoot}/{bookId}.snapshot.json` files | host (`task-handler.cjs`, `book-deletion.cjs`) |
| Deletion orchestration (Redis cancel flags, PG cascade, hub queue clear) | host (`book-deletion.cjs` — stays host-side, excluded from the package `files` allowlist) |
| Redis / Postgres / GPU Hub (`HUB_URL`, `GPU_HUB_API_KEY`, ...) | host |
| Text structure analysis / parser doctrine (`structure-detector`) | future Parser boundary (C13); consumed via the injectable port below |

## Public API (frozen — audit §4.1)

Operations only. Additive changes only from here (C2 model API is internal-v1).

- **Book/bundle CRUD** (`book/index.js`): `loadBook`, `saveBookBundle`,
  `resetBook`, `extractBookBundle`, `buildBookFromBundle`, `addDirToZip`,
  `collectScenes` (scenes only), `collectPages`, `collectPlaybackOrder` (VBook 5 §5; replaces
  `collectSceneList`, removed in 0.10.0), `findPage`, `collectSceneUnits`, `findSceneRuntimeData`;
  `PAGE_HOLD_SECONDS_DEFAULT` (5), `PAGES_CHAPTER` (`_pages`).
- **Pages and labels** (`./pages`, `./labels`): page builders (cover, part title, epigraph, chapter title,
  typography prompt) and the one caption helper (`chapterLabels`, `sceneLabel`, `pageLabel`, ru/en).
- **Book Model facade** (`book-model.cjs`): `loadBook(bookId, {mode})`,
  `getBookIdentity`, `getBookManifest`, `BookModelError`, `MODE_FULL`, `MODE_LAZY`.
- **Lazy-book runtime** (`lazy-book/index.js`): draft lifecycle
  (`createDraftBook`, `loadDraftBook`, `updateBookState`), status (`getBookStatus`,
  `getChaptersSummary`), import/create (`createFromAnalysis`, `appendToBook`,
  `createOrAppendScenes`), metadata (`updateBookMetadata`), chapter utilities,
  appearance helpers.
- **Validation** (`bundle-validator.cjs`): `validateBundleObject`,
  `validateBundleFile`. The de-facto C1 contract; mirrored rule-by-rule by
  [`schemas/vbook-bundle-5.schema.json`](schemas/vbook-bundle-5.schema.json),
  [`schemas/vbook-page-5.schema.json`](schemas/vbook-page-5.schema.json) and
  [`schemas/character-1.schema.json`](schemas/character-1.schema.json).
- **Path/id grammar** (`lazy-book/paths.js`): `getBooksDir`, `getBookDir`,
  `getSourcePath`, `getManifestPath`, `getBookMetaPath`, `getCharactersDir`, `getBehaviourPath`,
  `getBiblePath`, `getChapterDir`, `getChapterPath`, ... and `chapterId`,
  `sceneId`, `unitId`, `generateBookId`.
- **Enums** (`lazy-book/constants.js`): `BookState`, `SceneStatus`, `SourceType`,
  `UnitType`, `DEFAULT_WINDOW_SIZE`.

NOT part of the package: `book-deletion.cjs` (host:
`backend/src/services/book-deletion.cjs`), snapshot management, Redis/PG/
orchestration access, GPU Hub env logic — all host-side.

## Ports (injected by the host composition root)

### `booksRoot`

The package never reads `process.env` and never imports host config. The host
binds the filesystem root once at startup:

```js
const { configureBooksRoot } = require('@animastor/vbook-runtime/books-root');
configureBooksRoot(() => config.BOOKS_DIR); // string or () => string
```

Fail-closed: path getters throw until the root is bound. No env fallback.

### `structureDetector`

Text-structure analysis is **Parser doctrine, not bundle format** (Parser ≠
VBook). The package defines one port:

```js
detector.buildDeterministicMap(sourceText)
// → { title?, author?, hasPrologue, hasEpilogue, parts,
//     segments: [{ type, label, title, number, headerLine,
//                  startOffset, endOffset, source }] }
```

The host binds its current implementation once at startup (composition root
`backend/src/backend.cjs`):

```js
const { setStructureDetector } = require('@animastor/vbook-runtime/lazy-book/parser');
setStructureDetector(require('./services/structure-detector'));
```

Fail-closed: parsing throws until a detector is bound. This port is the seed of
the future C13 Parser contract; `services/structure-detector` stays host-side
until that boundary exists.

## Extraction companions

`services/language-detector`, `utils/character-identity`, `utils/snake-guard`,
`utils/scene-title-utils` move **with** the package (audit §1.1). Host consumers
reach them through one-line re-export shims at the old paths, so migration is
behavior-neutral.

## Dependency surface

Node builtins (`fs`, `path`, `crypto`) + `adm-zip` + `tinyld`. Nothing else —
guarded by `backend/tests/architecture/vbook-package-boundary.test.js`.

## License

MIT
