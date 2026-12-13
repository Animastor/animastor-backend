// ======================================================
// PHASE 6 — Editor / Player architectural boundaries
// ======================================================
// Guards the Player/Editor boundaries added on top of the Canonical Book
// Model (Phase 4). Docs: docs/architecture/PHASE_6_EDITOR_PLAYER.md
//
//   T1 — Player facade exists and depends only on the Book Model layer
//   T2 — Editor facade exists and depends only on the Book Model layer
//   T3 — player/editor layers never import orchestration, runtime, Redis,
//        PG/storage, provider or service internals (structural, whole-dir scan)
//   T4 — both facades are wired at the composition root and reach the routes
//   T5 — Editor contour routes load/save through editorModel (no direct
//        book.loadBook / book.saveBookBundle); Player contour media routes
//        read through playerModel, with the import/generation leg pinned
//   T6 — contour routes do not gain NEW deps on orchestration/runtime/PG
//        internals (frozen baseline of existing legacy edges)
//   T7 — frontend Player/Editor consumers build API URLs through the
//        api/client seam (no hardcoded '/api/v1/...' literals)
//
// Static checks follow the Phase 1 helpers (pure source scan, CI-safe).

const { expect } = require('chai');
const path = require('path');
const fs = require('fs');
const { readSource, rel, REPO_ROOT, BACKEND_SRC, listSourceFiles, requireSpecifiers } = require('./helpers');

// The Player layer is physically extracted to packages/animastor-player
// (@animastor/player); the Editor layer is physically extracted the same way
// to packages/animastor-editor (@animastor/editor) since the Phase 4 move
// (docs/architecture/PLAYER_ROUTE_SPLIT_CHECKLIST.md — physical move COMPLETE;
// docs/architecture/editor-module-extraction-audit.md — Phase 4 COMPLETE).
const PLAYER_DIR = path.join(REPO_ROOT, 'packages', 'animastor-player', 'src');
const EDITOR_DIR = path.join(REPO_ROOT, 'packages', 'animastor-editor', 'src');
const PLAYER_FACADE = path.join(PLAYER_DIR, 'player-model.cjs');
const EDITOR_FACADE = path.join(EDITOR_DIR, 'editor-model.cjs');
const BACKEND_ROOT = path.join(BACKEND_SRC, 'backend.cjs');
const FRONTEND_APP_DIR = path.join(REPO_ROOT, 'frontends', 'app', 'src');
// frontends/app lives in the separate animastor-web repository after the
// physical split — standalone-safe guard (B7 convention).
const FRONTEND_APP_PRESENT = fs.existsSync(FRONTEND_APP_DIR);

// Layers below the Player/Editor boundary — the ONLY backend code the
// Editor facade may reach is the Canonical Book Model layer
// (backend/src/book/** — host shim over the VBook runtime) plus node
// builtins. The Player package (its own boundary, guarded separately by
// player-route-split.test.js) reaches only @animastor/vbook-runtime.
// Everything else is an implementation-detail leak.
const FORBIDDEN_SPEC = /orchestration|runtime|redis|ioredis|storage\/postgres|storage\/|provider-gateway|ai-service|ai-loader|generation|services\/|routes\/|middleware\/|workflows|video\/|audio\/|image\//i;
const BOOK_LAYER_ALLOWED = /^(\.\.?\/)+(book)\//;

function assertBoundaryClean(dir) {
    const offenders = [];
    for (const file of listSourceFiles(dir)) {
        for (const spec of requireSpecifiers(readSource(file))) {
            if (!spec.startsWith('.')) continue; // node builtins only otherwise
            const violates = FORBIDDEN_SPEC.test(spec) && !BOOK_LAYER_ALLOWED.test(spec);
            if (violates) offenders.push(`${rel(file)}: ${spec}`);
        }
    }
    return offenders;
}

// ── T1 — Player facade ───────────────────────────────────────────────────
describe('T1: Player facade contract', () => {
    it('exists with a createPlayerModel factory over the Book Model', () => {
        const { createPlayerModel } = require(PLAYER_FACADE);
        expect(createPlayerModel).to.be.a('function');

        const fake = {
            loadBook: (id) => ({ id }),
            getBookIdentity: (id) => ({ bookId: id }),
            getBookManifest: (id) => ({ book_id: id }),
        };
        const pm = createPlayerModel({ bookModel: fake });
        expect(pm.loadBook('b1').id).to.equal('b1');
        expect(pm.getBookIdentity('b1').bookId).to.equal('b1');
        expect(pm.getBookManifest('b1').book_id).to.equal('b1');
    });

    it('delegates reads to the injected Canonical Book Model (never a raw loader)', () => {
        const src = readSource(PLAYER_FACADE);
        // The facade lives in the package; its Book Model layer is the
        // @animastor/vbook-runtime facade (the host book shim re-exports it).
        expect(src).to.include("require('@animastor/vbook-runtime/book-model.cjs')");
        expect(src).to.not.match(/require\(['"]\.\.\/book['"]\)/); // no raw book/index.js loader
        expect(src).to.not.match(/require\(['"]\.\.\/(services|storage|runtime|orchestration|routes)/);
        expect(src).to.not.match(/require\(['"][^'"]*backend/); // no host backend module
        // The boundary must be documented in the source itself.
        expect(src).to.match(/Canonical Book Model/);
    });
});

// ── T2 — Editor facade ───────────────────────────────────────────────────
describe('T2: Editor facade contract (read / modify / commit)', () => {
    it('exists with a createEditorModel factory exposing read + commit', () => {
        const { createEditorModel } = require(EDITOR_FACADE);
        expect(createEditorModel).to.be.a('function');

        const loaded = [];
        const committed = [];
        const fake = { loadBook: (id) => { loaded.push(id); return { book_id: id }; } };
        const em = createEditorModel({
            bookModel: fake,
            persistBook: (b, ...rest) => { committed.push([b.book_id, rest.length]); return b; },
        });
        const book = em.read('b1');
        expect(loaded).to.deep.equal(['b1']);
        // VBook 4: the writer takes the book object only — the raw-files
        // argument of 3.1 is gone and the facade does not forward one.
        em.commit(book, { 'manifest.json': '{}' });
        expect(committed).to.deep.equal([['b1', 0]]);
    });

    it('rejects construction without the canonical bundle writer', () => {
        const { createEditorModel } = require(EDITOR_FACADE);
        expect(() => createEditorModel({})).to.throw(/persistBook/);
    });

    it('delegates to the Book Model + injected writer (never raw backend internals)', () => {
        const src = readSource(EDITOR_FACADE);
        // Post-move: the facade lives in the package; its Book Model layer is
        // the @animastor/vbook-runtime facade (the host book shim re-exports it).
        expect(src).to.include("require('@animastor/vbook-runtime/book-model.cjs')");
        expect(src).to.not.match(/require\(['"]\.\.\/book['"]\)/); // writer is injected, not required
        expect(src).to.not.match(/require\(['"]\.\.\/(services|storage|runtime|orchestration|routes)/);
        expect(src).to.match(/MODIFY/); // the three edit phases must be explicit
        expect(src).to.match(/COMMIT/);
    });
});

// ── T3 — structural forbidden-deps scan (whole player/ and editor/ dirs) ─
describe('T3: player/editor layers import nothing outside the Book Model layer', () => {
    it('packages/animastor-player/src/** has no implementation-detail requires', () => {
        expect(assertBoundaryClean(PLAYER_DIR), 'player layer boundary violation').to.deep.equal([]);
    });

    it('packages/animastor-editor/src/** has no implementation-detail requires', () => {
        expect(assertBoundaryClean(EDITOR_DIR), 'editor layer boundary violation').to.deep.equal([]);
    });
});

// ── T4 — composition-root wiring ─────────────────────────────────────────
describe('T4: facades are wired at the composition root', () => {
    it('backend.cjs creates both facades from the Canonical Book Model', () => {
        const backend = readSource(BACKEND_ROOT);
        expect(backend).to.match(/createPlayerModel\(\s*\{\s*bookModel\s*\}\s*\)/);
        expect(backend).to.match(/createEditorModel\(\s*\{\s*bookModel,\s*persistBook:\s*book\.saveBookBundle\s*\}\s*\)/);
    });

    it('routeDeps exposes playerModel and editorModel', () => {
        const backend = readSource(BACKEND_ROOT);
        expect(backend).to.match(/playerModel:/);
        expect(backend).to.match(/editorModel:/);
    });

    it('contour routes destructure the facade deps', () => {
        expect(readSource(path.join(REPO_ROOT, 'packages', 'animastor-player', 'src', 'player-routes.cjs'))).to.match(/playerModel/);
        expect(readSource(path.join(REPO_ROOT, 'packages', 'animastor-player', 'src', 'player-shared.cjs'))).to.match(/playerModel/);
        expect(readSource(path.join(EDITOR_DIR, 'editor-routes.cjs'))).to.match(/editorModel/);
        expect(readSource(path.join(EDITOR_DIR, 'entity-crud-routes.cjs'))).to.match(/editorModel/);
    });
});

// ── T5 — contour routes go through the facades ───────────────────────────
describe('T5: Editor/Player contours load through the facades', () => {
    const editorRoutes = [
        'editor-routes.cjs',
        'entity-crud-routes.cjs',
    ];

    it('editor routes have NO direct book.loadBook / book.saveBookBundle calls', () => {
        for (const f of editorRoutes) {
            const src = readSource(path.join(EDITOR_DIR, f));
            expect(src, `${f} must not call book.loadBook directly`).to.not.match(/\bbook\.loadBook\s*\(/);
            expect(src, `${f} must not call book.saveBookBundle directly`).to.not.match(/\bbook\.saveBookBundle\s*\(/);
        }
    });

    it('player media routes read books through playerModel only (import leg pinned)', () => {
        // routes/generation-routes.cjs is now a generation/import-only contour
        // after the Player route split: its book.loadBook calls are the pinned
        // import leg (docs/architecture/PHASE_6_EDITOR_PLAYER.md §6). All
        // playback reads live in packages/animastor-player/src and go through
        // playerModel.
        const src = readSource(path.join(BACKEND_SRC, 'routes', 'generation-routes.cjs'));
        const direct = [...src.matchAll(/\bbook\.loadBook\s*\(/g)].length;
        // VBook 4 step 1: the import leg went to services/vbook-import.cjs; this
        // file no longer loads books itself. 2026-11-28: POST /api/v1/generate
        // (its importer call) was removed — POST /book/import is the one upload.
        expect(direct, 'routes/generation-routes.cjs direct book.loadBook count grew').to.equal(0);
        expect(src).to.not.match(/vbookImporter|importVbookArchive/);
        // The pinned import leg — existing copy, cross-workspace guard, reload
        // after save — is the importer's, in one place.
        const importer = readSource(path.join(BACKEND_SRC, 'services', 'vbook-import.cjs'));
        expect([...importer.matchAll(/\bbook\.loadBook\s*\(/g)].length, 'services/vbook-import.cjs direct book.loadBook count grew').to.equal(2);
        expect(importer).to.match(/existingBook = book\.loadBook\(bookId\);/);
        expect(importer).to.match(/diskCopyExists: !!existingBook \|\| !!existingUnsupported/);
        expect(importer).to.match(/const loadedBook = book\.loadBook\(bookId\);/);
        expect(importer).to.match(/book\.saveBookBundle\(bookData\);/);
        for (const route of ['routes/generation-routes.cjs', 'routes/book/import-routes.cjs']) {
            const routeSrc = readSource(path.join(BACKEND_SRC, ...route.split('/')));
            expect(routeSrc, `${route} must not extract/save a bundle itself`).to.not.match(/\b(extractBookBundle|buildBookFromBundle|saveBookBundle)\s*\(/);
        }
        expect(src).to.not.match(/playerModel\.loadBook/);

        // The playback read sites must go through the Player boundary.
        const playerFiles = ['player-routes.cjs', 'player-shared.cjs', 'scene-data.cjs', 'scene-media.cjs', 'playback-queue.cjs', 'iu-media.cjs'];
        for (const f of playerFiles) {
            const psrc = readSource(path.join(PLAYER_DIR, f));
            expect(psrc, `${f} must not call book.loadBook directly`).to.not.match(/\bbook\.loadBook\s*\(/);
        }
        // 0.3.0: the readiness view is built from the book read through the
        // Player boundary (player-shared readinessOf); scene-data falls back to it too.
        expect(readSource(path.join(PLAYER_DIR, 'player-shared.cjs'))).to.match(/const loaded = playerModel\.loadBook\(bookId\);\s*\n\s*if \(!loaded\) return null;\s*\n\s*return readiness\.forBook\(bookId, \{ loaded \}\)/);
        expect(readSource(path.join(PLAYER_DIR, 'scene-data.cjs'))).to.match(/playerModel\.loadBook\(bookId\)/);
    });

    it('chunks (playback queue) route reads through playerModel', () => {
        // After the Player route split and the physical extraction, the
        // playback-queue endpoints live in packages/animastor-player/src/
        // playback-queue.cjs (the routes/book/chunks-routes.cjs stub was
        // deleted with the move).
        expect(fs.existsSync(path.join(BACKEND_SRC, 'routes', 'book', 'chunks-routes.cjs'))).to.equal(false);
        const src = readSource(path.join(PLAYER_DIR, 'playback-queue.cjs'));
        expect(src).to.not.match(/\bbook\.loadBook\s*\(/);
        // 0.3.0: the queue reads the book of the readiness view (player-shared
        // readinessOf → playerModel.loadBook)
        expect(src).to.match(/ctx\.readinessOf\(bookId\)/);
        expect(src).to.not.match(/playerModel/);
    });

    it('generation-control routes keep their pinned loader calls (layer-config / cancel-worker leg)', () => {
        // routes/book/generation-routes.cjs is the generation-control leg
        // (layer-config, cancel-worker) — a generation-pipeline concern,
        // deliberately NOT migrated to playerModel (docs/architecture/
        // PHASE_6_EDITOR_PLAYER.md §6.1). 2026-11-28: the three book.loadBook
        // calls left with /regenerate, /cancel-generation and /generate-next
        // (ORCHESTRATION_V2 §11.3) — the pin drops to 0 and must not grow.
        const src = readSource(path.join(BACKEND_SRC, 'routes', 'book', 'generation-routes.cjs'));
        const direct = [...src.matchAll(/\bbook\.loadBook\s*\(/g)].length;
        expect(direct, 'routes/book/generation-routes.cjs direct book.loadBook count grew').to.equal(0);
        expect(src).to.not.match(/\bbook\.saveBookBundle\s*\(/);
    });
});

// ── T6 — frozen legacy edges on the contour routes ───────────────────────
describe('T6: contour routes do not gain new implementation-detail deps', () => {
    // Baseline of the LEGACY edges that still exist on the Player/Editor
    // contour routes after Phase 6 (documented in
    // docs/architecture/PHASE_6_EDITOR_PLAYER.md §6 — deliberately not
    // migrated). New edges in these families fail.
    const BASELINE = {
        'routes/generation-routes.cjs': [
            '../middleware/auth-context',
            // Upload limits + sign-in requirement for /generate (input guard).
            '../middleware/input-guard',
            // VBook 4 step 1: the one .vbook importer shared with routes/book/import-routes.cjs.
            '../services/vbook-import.cjs',
            '../video/video-timeline',
            '../storage/postgres/repositories/book-repo',
            '../storage/postgres/repositories/task-repo',
            '../middleware/workspace-ownership',
            '../storage/postgres/repositories/generation-cancel-repo',
            '../runtime/scene-window',
            '../runtime/worker-health',
            '../services/ai-service',
            '../services/workspace-ai-provider',
            '../services/progress-pubsub.cjs',
            '../runtime/job-schema',
            '../runtime/dispatch-engine',
            '../services/audio-orchestrator',
            '../services/video-orchestrator',
            // S-1 (Generation extraction seam): the VBook session leg goes
            // through the narrow AgentSessionControl port — the
            // agent_sessions SQL left this route layer with the split.
            '../services/agent-session-control',
        ],
        'packages/animastor-editor/src/editor-routes.cjs': [
            // Editor package (Phase 4 physical move): host legs arrive behind
            // the editorPorts seam — the only requires left are the package's
            // own pure helpers. The dead scene-restoration edge was deleted
            // with the split (audit F3).
            './scene-patch-utils.cjs',
            // VBook 4 step 4: pure hero helpers of the package (computed hero
            // fields of GET /book, legacy body keys of PUT /book).
            './hero-api.cjs',
            // VBook 5 step 4: the GET /book view (playback_order, display_label)
            // and the page routes («Добавить обложку», page panel).
            './book-view.cjs',
            './page-routes.cjs',
            // 0.9.0 (VBook 5 step 4c): the step after every commit (host book-persist port)
            './after-commit.cjs',
            // 0.12.0: who owns audio.full_text (EDITOR_LAYOUT_V2 §6.6)
            './full-text.cjs',
            './rev.cjs',           // 0.13.0 (EDITOR_LAYOUT_V2 §6.3)
        ],
        'packages/animastor-editor/src/entity-crud-routes.cjs': [
            './entity-id.js',
            './full-text.cjs',      // 0.12.0 (EDITOR_LAYOUT_V2 §6.6)
            './rev.cjs',            // 0.13.0 (EDITOR_LAYOUT_V2 §6.3)
            './after-commit.cjs',   // 0.9.0 (VBook 5 step 4c)
            // The id grammar is the VBook runtime package export (bare
            // specifier — not a relative edge, not scanned here).
        ],
        'packages/animastor-editor/src/editor-ports.cjs': [
            // Phase 1.1: the port module has zero host require() calls.
            // All host legs (entity-cleanup, source-coverage-audit,
            // agent-prompts, workspace-ownership) are constructed in
            // the composition root (backend.cjs) and passed as ready-made
            // references. This keeps editor-ports.cjs portable — the Phase 4
            // move carried it as-is.
        ],
        'packages/animastor-player/src/player-routes.cjs': [
            // Player package registrar — only intra-package wiring is allowed.
            './player-shared.cjs',
            './scene-media.cjs',
            './scene-data.cjs',
            './iu-media.cjs',
            './playback-queue.cjs',
        ],
        'packages/animastor-player/src/player-shared.cjs': ['./artifact-naming.cjs'],
        'packages/animastor-player/src/scene-media.cjs': ['./artifact-naming.cjs'],
        'packages/animastor-player/src/scene-data.cjs': ['./artifact-naming.cjs'],
        'packages/animastor-player/src/iu-media.cjs': ['./artifact-naming.cjs'],
        'packages/animastor-player/src/playback-queue.cjs': ['./artifact-naming.cjs'],
        'routes/book/generation-routes.cjs': [
            // Generation-control leg (regenerate / cancel / generate-next) —
            // requires dispatch/runtime + PG repos, all baselined legacy
            // edges (§6.1). S-1: the VBook session-cancel SQL moved behind
            // the AgentSessionControl port; the direct
            // storage/postgres/database edge is GONE from this baseline.
            // S-2: media registry added for worker-type validation.
            '../../storage/postgres/repositories/scene-assets-repo',
            '../../services/generation-progress',
            '../../runtime/dispatch-engine',
            '../../storage/postgres/repositories/task-repo',
            '../../storage/postgres/repositories/book-repo',
            '../../storage/postgres/repositories/generation-cancel-repo',
            '../../services/agent-session-control',
            // S-7: media-registry moved to @animastor/generation (the root
            // specifier is not relative, so it cannot appear in this scan;
            // the stale relative entry is kept out deliberately).
        ],
    };

    function scanEdgeSpecs(src) {
        // require('<spec>') anywhere in the file (top-level + lazy); full-line
        // comments are stripped so usage docs like
        // "// require('./routes/generation-routes.cjs')..." are not edges.
        const code = src.split('\n')
            .filter((line) => !/^\s*\/\//.test(line))
            .join('\n');
        return [...code.matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/g)].map((m) => m[1]);
    }

    function contourSource(file) {
        // Backend contour files resolve under backend/src; extracted package
        // files (packages/…) resolve from the repo root.
        return file.startsWith('packages/')
            ? readSource(path.join(REPO_ROOT, file))
            : readSource(path.join(BACKEND_SRC, file));
    }

    it('relative require sets of the contour routes stay frozen', () => {
        const offenders = [];
        for (const [file, baseline] of Object.entries(BASELINE)) {
            const src = contourSource(file);
            const specs = scanEdgeSpecs(src).filter((s) => s.startsWith('.'));
            const baselineSet = new Set(baseline);
            for (const spec of specs) {
                if (!baselineSet.has(spec)) offenders.push(`${file}: ${spec}`);
            }
        }
        expect(offenders, 'NEW implementation-detail dep on a Player/Editor contour route').to.deep.equal([]);
    });

    it('no contour route opens Redis or raw PG client connections directly', () => {
        for (const file of Object.keys(BASELINE)) {
            const src = contourSource(file);
            expect(src, `${file} must not open PG connections`).to.not.match(/require\(['"](pg|.*postgres)['"]\)/);
            expect(src, `${file} must not open Redis connections`).to.not.match(/require\(['"]ioredis['"]\)/);
        }
    });
});

// ── T7 — frontend Player/Editor consumers use the API seam ──────────────
describe('T7: frontend Player/Editor consumers build API URLs through the client seam', () => {
    it('pages/ and state/ contain no hardcoded /api/v1/ URL literals', () => {
        // The API base is owned by frontends/app/src/api/client.ts (API_BASE +
        // mediaUrl). Quoted literals starting with /api/v1/ outside it bypass
        // the seam (comments and external endpoints like openrouter.ai are
        // not quoted literals and do not match).
        const offenders = [];
        for (const dir of ['pages', 'state']) {
            for (const file of listSourceFiles(path.join(FRONTEND_APP_DIR, dir), ['.ts', '.tsx'])) {
                if (file.endsWith('.test.ts') || file.endsWith('.test.tsx')) continue;
                const src = readSource(file);
                if (/['"`]\/api\/v1\//.test(src)) offenders.push(rel(file));
            }
        }
        expect(offenders, 'hardcoded /api/v1/ literals must go through api/client.ts').to.deep.equal([]);
    });

    it('api/client.ts owns the API base and exposes the media URL seam', () => {
        if (!FRONTEND_APP_PRESENT) return; // MOVE to animastor-web after the split
        const client = readSource(path.join(FRONTEND_APP_DIR, 'api', 'client.ts'));
        expect(client).to.match(/export const API_BASE = '\/api\/v1';/);
        expect(client).to.match(/export function mediaUrl/);
    });
});
