// ======================================================
// EDITOR CONTOUR — Entity CRUD Routes
// ======================================================
// Manual add/delete of locations and of the book structure (chapters,
// scenes, units) from the Editor (web + Android). Heroes (VBook 4) have their
// own registrar: ./hero-routes.cjs.
//
// Editor contour (@animastor/editor — Phase 4 physical move;
// docs/architecture/editor-module-extraction-audit.md §13/§Phase 4). Moved
// byte-for-byte from routes/book/entity-crud-routes.cjs (route split,
// the 4d1f6f0e playbook): same endpoints, same handlers, same HTTP
// semantics. Writes go through the EXISTING Canonical Book Model
// persistence (Phase 6 editor boundary: editorModel.read /
// editorModel.commit → book.loadBook / saveBookBundle) — no parallel
// storage path. The existing PATCH /characters/{id} /locations/{id}
// /voices/{id} endpoints stay the edit path; these cover create/delete.
//
// ID handling (spec): a user-entered canonical id is kept
// verbatim; free-form input (Cyrillic, spaces, mixed case)
// is transliterated to the project's snake_case standard
// server-side via ./entity-id.js (reusing cyrToLatin) so
// neither frontend duplicates the algorithm.
//
// Host legs (entity-cleanup purge, workspace-ownership attach) arrive via
// the editorPorts seam (src/editor-ports.cjs) — no direct host
// requires inside the package.
// ======================================================

const crypto = require('crypto');
// 0.9.0 (VBook 5 step 4c): the step after every commit (host book-persist)
const { createAfterCommit } = require('./after-commit.cjs');
const { toEntityId, isCanonicalEntityId } = require('./entity-id.js');
const { fullTextState, rebuildIfAuto, fullTextReport } = require('./full-text.cjs');
const { revOf } = require('./rev.cjs');
// The project's single hex-id generator (lazy-book paths): ch-<hex8> / sc-<hex8>
// / iu-<hex8>. No second generator is ever introduced on the clients.
const { chapterId, sceneId, unitId, generateBookId } = require('@animastor/vbook-runtime/lazy-book/paths');
// VBook 4 step 4: /characters, /voices, /behaviors are gone — heroes are
// created and deleted through ./hero-routes.cjs.
const { emptyBehaviourGlobals } = require('@animastor/vbook-runtime/character-validator.cjs');
const { defaultNarrator } = require('@animastor/vbook-runtime/lazy-book/draft');
// The format version the installed runtime writes and reads (4 on vbook-runtime
// ≤0.9, 5 from 0.10.0 — VBOOK_FORMAT_V5): a blank book is never born unreadable.
const { SUPPORTED_VBOOK_VERSION } = require('@animastor/vbook-runtime/vbook-version.cjs');

// (redis is not destructured: purge/ownership legs arrive via editorPorts)
module.exports = function (app, redis, deps) {
    const { editorModel, editorPorts, utils, bookDiff, storage } = deps;
    const { log } = utils;
    const cleanup = editorPorts.purge;
    // 0.9.0 (VBook 5 step 4c): every CRUD write ends with the host book-persist
    // step (diff → reconcile → versions → dirty units). The deletes purge and
    // report the removed scene / unit themselves (purgeRemoved: false).
    const afterCommit = createAfterCommit({
        editorPorts, bookDiff, storage, sceneAssetsRepo: editorPorts.sceneAssetsRepo,
    });
    async function commitAndSync(bookId, next, tag, opts = {}) {
        let before = null;
        try { before = editorModel.read(bookId); } catch (_) { before = null; }   // the disk still holds the old book
        editorModel.commit(next);
        let after = null;
        try { after = editorModel.read(bookId); } catch (_) { after = null; }
        return afterCommit(bookId, before, after || next, { tag: `CRUD ${tag}`, ...opts });
    }

    // Phase 6: Editor boundary — model reads go through editorModel.read
    // (Canonical Book Model), never through a raw backend loader.
    function loadBook(bookId) {
        const b = editorModel.read(bookId);
        if (!b) {
            const err = new Error('Book not found');
            err.statusCode = 404;
            throw err;
        }
        return b;
    }

    // ── Structure id resolution: a client-proposed id (the readonly dialog
    //    preview) is kept when unique; otherwise the canonical generator from
    //    lazy-book/paths.js produces a fresh one. The server stays the authority. ──
    function resolveStructureId(proposed, generate, isTaken) {
        if (proposed && !isTaken(proposed)) return proposed;
        let id = generate();
        let guard = 0;
        while (isTaken(id) && guard < 24) { id = generate(); guard++; }
        return id;
    }

    // ── Resolve the entity id: canonical input kept, otherwise the existing
    //    transliteration folded into snake_case (empty id → derive from name).
    function resolveId(rawId, name) {
        if (rawId && isCanonicalEntityId(rawId)) return rawId;
        if (rawId) {
            const normalized = toEntityId(rawId);
            if (normalized) return normalized;
        }
        return toEntityId(name || '');
    }

    function buildLocation(raw) {
        const loc = {};
        if (raw.name && String(raw.name).trim()) loc.name = String(raw.name).trim();
        if (raw.description && String(raw.description).trim()) loc.description = String(raw.description).trim();
        if (raw.environment && typeof raw.environment === 'object') {
            const env = {};
            for (const key of ['time', 'season', 'lighting', 'weather', 'mood', 'atmosphere']) {
                const v = raw.environment[key];
                if (v !== undefined && v !== null && String(v).trim() !== '') env[key] = String(v).trim();
            }
            if (Object.keys(env).length > 0) loc.environment = env;
        }
        return loc;
    }

    // ======================================================
    // LOCATIONS — add / delete
    // ======================================================
    app.post('/api/v1/book/:bookId/locations', async (req, res) => {
        try {
            const { bookId } = req.params;
            const body = req.body || {};
            const name = body.name;
            if (!name || !String(name).trim()) {
                return res.status(400).json({ error: 'Location name is required' });
            }
            const entityId = resolveId(body.id, name);
            if (!entityId) {
                return res.status(400).json({ error: 'Could not derive an id from the location name' });
            }

            const oldBook = loadBook(bookId);
            const locations = oldBook.locations || {};
            if (locations[entityId]) {
                return res.status(409).json({ error: `Location "${entityId}" already exists` });
            }

            locations[entityId] = buildLocation(body);
            oldBook.locations = locations;

            await commitAndSync(bookId, oldBook, 'POST /locations');
            log(`[ADD LOCATION] ${bookId}/${entityId} (name=${String(name).trim().slice(0, 40)})`);
            return res.json({ saved: true, book_id: bookId, location_id: entityId });
        } catch (err) {
            console.error('[ADD LOCATION] Error:', err.message);
            return res.status(err.statusCode || 500).json({ error: err.message });
        }
    });

    app.delete('/api/v1/book/:bookId/locations/:locationId', async (req, res) => {
        try {
            const { bookId, locationId } = req.params;
            const oldBook = loadBook(bookId);

            const locations = oldBook.locations || {};
            if (!locations[locationId]) {
                return res.status(404).json({ error: `Location ${locationId} not found` });
            }
            delete locations[locationId];
            oldBook.locations = locations;

            await commitAndSync(bookId, oldBook, 'DELETE /locations/:locationId');
            log(`[DELETE LOCATION] ${bookId}/${locationId}`);
            return res.json({ saved: true, book_id: bookId, location_id: locationId });
        } catch (err) {
            console.error('[DELETE LOCATION] Error:', err.message);
            return res.status(err.statusCode || 500).json({ error: err.message });
        }
    });

    // ======================================================
    // CHAPTERS — add / delete (Editor structure CRUD)
    //
    // New chapters get a canonical hex id (lazy-book paths), sensible JSON
    // defaults and are inserted AFTER a given chapter (after_chapter_id) so the
    // reading order stays exactly where the user asked. saveBookBundle keeps
    // book.json's chapters_order in sync and cleans up the deleted chapter file.
    // ======================================================
    function findChapterIndex(chapters, chapterIdLike) {
        return chapters.findIndex((c) =>
            c && (c.chapter_id === chapterIdLike || c.chapter === chapterIdLike));
    }

    app.post('/api/v1/book/:bookId/chapters', async (req, res) => {
        try {
            const { bookId } = req.params;
            const { title, after_chapter_id, id } = req.body || {};
            const oldBook = loadBook(bookId);

            const chapters = oldBook.chapters || [];
            const newId = resolveStructureId(
                String(id || '').trim(),
                chapterId,
                (proposed) => findChapterIndex(chapters, proposed) >= 0,
            );
            // A chapter is only reachable/usable in the editor through a valid
            // chapter+scene position — an empty chapter would be unreachable, so
            // every new chapter is seeded with one narration scene + one unit
            // (same minimal structure as POST /book/blank). The user edits or
            // adds more scenes/units afterwards.
            const seedScId = sceneId();
            const seedUnitId = unitId();
            const newChapter = {
                chapter_id: newId,
                // VBook 5: `title`; a chapter added in the editor has no
                // title page (the person adds the scenes; §8 — only
                // chapters_order is written).
                title: title && String(title).trim() ? String(title).trim() : null,
                type: 'chapter',
                scenes: [{
                    scene_id: seedScId,
                    scene_title: null,
                    type: 'narration',
                    participants: [],
                    audio: { voice: 'narrator', full_text: '' },
                    units: [{ id: seedUnitId, type: 'narration', text: '' }],
                }],
            };

            const idx = after_chapter_id ? findChapterIndex(chapters, after_chapter_id) : -1;
            if (idx >= 0) chapters.splice(idx + 1, 0, newChapter);
            else chapters.push(newChapter);
            oldBook.chapters = chapters;

            await commitAndSync(bookId, oldBook, 'POST /chapters');
            log(`[ADD CHAPTER] ${bookId}/${newId} (after=${after_chapter_id || 'end'})`);
            return res.json({
                saved: true, book_id: bookId, chapter_id: newId,
                scene_id: seedScId, unit_id: seedUnitId,
            });
        } catch (err) {
            console.error('[ADD CHAPTER] Error:', err.message);
            return res.status(err.statusCode || 500).json({ error: err.message });
        }
    });

    app.delete('/api/v1/book/:bookId/chapters/:chapterId', async (req, res) => {
        try {
            const { bookId, chapterId } = req.params;
            const oldBook = loadBook(bookId);

            const chapters = oldBook.chapters || [];
            if (chapters.length <= 1) {
                // A book must always keep its initial/zero chapter — never allow
                // a state where the editor faces a completely empty structure.
                return res.status(400).json({ error: 'Cannot delete the last chapter' });
            }
            const targetChapter = chapters.find((c) => c && (c.chapter_id === chapterId || c.chapter === chapterId));
            if (!targetChapter) {
                return res.status(404).json({ error: `Chapter ${chapterId} not found` });
            }
            // Collect scene IDs BEFORE modifying the book, so we know
            // exactly which scenes need deep cleanup.
            const scenesToPurge = (targetChapter.scenes || []).map((s) => s.scene_id).filter(Boolean);

            const before = chapters.length;
            const after = chapters.filter((c) => !(c && (c.chapter_id === chapterId || c.chapter === chapterId)));
            oldBook.chapters = after;

            await commitAndSync(bookId, oldBook, 'DELETE /chapters/:chapterId', { purgeRemoved: false });

            // Deep cleanup: for each scene in the deleted chapter, purge PG + Redis
            // + filesystem + in-flight dispatch (reuses the canonical purgeScene from
            // entity-cleanup). Partial failures are surfaced per-scene and retried
            // by the pending-purge mechanism — a scene purge failure NEVER fails the
            // already-successful chapter delete response.
            const sceneCleanupResults = [];
            for (const sceneId of scenesToPurge) {
                let result;
                try {
                    result = await cleanup.purgeScene(bookId, chapterId, sceneId);
                } catch (err) {
                    console.warn(`[DELETE CHAPTER] scene cleanup error for ${bookId}/${chapterId}/${sceneId}: ${err.message}`);
                    result = { complete: false, failed_steps: ['route_await'], steps: [] };
                }
                sceneCleanupResults.push({ scene_id: sceneId, ...result });
            }
            const allComplete = sceneCleanupResults.every((r) => r.complete);
            const failedScenes = sceneCleanupResults.filter((r) => !r.complete);

            log(`[DELETE CHAPTER] ${bookId}/${chapterId} (removed ${before - after.length}, scenes purged=${scenesToPurge.length}, complete=${allComplete})`);
            return res.json({
                saved: true, book_id: bookId, chapter_id: chapterId,
                cleanup: {
                    complete: allComplete,
                    scenes_purged: scenesToPurge.length,
                    failed_scenes: failedScenes.map((r) => r.scene_id),
                },
            });
        } catch (err) {
            console.error('[DELETE CHAPTER] Error:', err.message);
            return res.status(err.statusCode || 500).json({ error: err.message });
        }
    });

    // ======================================================
    // SCENES — add / delete inside a chapter
    // ======================================================
    app.post('/api/v1/book/:bookId/chapters/:chapterId/scenes', async (req, res) => {
        try {
            const { bookId, chapterId } = req.params;
            const { title, after_scene_id, id } = req.body || {};
            const oldBook = loadBook(bookId);

            const chIdx = findChapterIndex(oldBook.chapters || [], chapterId);
            if (chIdx < 0) return res.status(404).json({ error: `Chapter ${chapterId} not found` });
            const ch = oldBook.chapters[chIdx];
            const scenes = ch.scenes || [];

            const newId = resolveStructureId(
                String(id || '').trim(),
                sceneId,
                (proposed) => (oldBook.chapters || []).some((c) =>
                    (c.scenes || []).some((s) => s.scene_id === proposed)),
            );
            // Like chapters, a scene is seeded with one unit so the editor has a
            // usable anchor (module) right away; the user edits or adds more.
            const seedUnitId = unitId();
            const newScene = {
                scene_id: newId,
                scene_title: title && String(title).trim() ? String(title).trim() : null,
                type: 'narration',
                participants: [],
                audio: { voice: 'narrator', full_text: '' },
                units: [{ id: seedUnitId, type: 'narration', text: '' }],
            };

            const idx = after_scene_id ? scenes.findIndex((s) => s.scene_id === after_scene_id) : -1;
            if (idx >= 0) scenes.splice(idx + 1, 0, newScene);
            else scenes.push(newScene);
            ch.scenes = scenes;

            await commitAndSync(bookId, oldBook, 'POST /chapters/:chapterId/scenes');
            log(`[ADD SCENE] ${bookId}/${chapterId}/${newId} (after=${after_scene_id || 'end'})`);
            return res.json({
                saved: true, book_id: bookId, chapter_id: chapterId,
                scene_id: newId, unit_id: seedUnitId,
            });
        } catch (err) {
            console.error('[ADD SCENE] Error:', err.message);
            return res.status(err.statusCode || 500).json({ error: err.message });
        }
    });

    app.delete('/api/v1/book/:bookId/chapters/:chapterId/scenes/:sceneId', async (req, res) => {
        try {
            const { bookId, chapterId, sceneId } = req.params;
            const oldBook = loadBook(bookId);

            const chIdx = findChapterIndex(oldBook.chapters || [], chapterId);
            if (chIdx < 0) return res.status(404).json({ error: `Chapter ${chapterId} not found` });
            const ch = oldBook.chapters[chIdx];
            const scenes = ch.scenes || [];
            if (scenes.length <= 1) {
                // A chapter always keeps at least one scene — an empty chapter is
                // unreachable through the editor's chapter+scene position.
                return res.status(400).json({ error: 'Cannot delete the last scene of a chapter' });
            }
            const before = scenes.length;
            const after = scenes.filter((s) => !(s && s.scene_id === sceneId));
            if (after.length === before) {
                return res.status(404).json({ error: `Scene ${sceneId} not found` });
            }
            ch.scenes = after;

            await commitAndSync(bookId, oldBook, 'DELETE /chapters/:chapterId/scenes/:sceneId', { purgeRemoved: false });
            // Deep cleanup: PostgreSQL + Redis + filesystem + in-flight dispatch
            // (reuses bookSync.purgeRemovedSceneRows / dispatch-engine / scheduler).
            // Cleanup is best-effort and surfaced in the response — a partial
            // failure is recorded for the reconcile cycle to retry, never hidden.
            let cleanupResult;
            try {
                cleanupResult = await cleanup.purgeScene(bookId, chapterId, sceneId);
            } catch (err) {
                console.warn(`[DELETE SCENE] cleanup error for ${bookId}/${chapterId}/${sceneId}: ${err.message}`);
                cleanupResult = { complete: false, failed_steps: ['route_await'], steps: [] };
            }
            log(`[DELETE SCENE] ${bookId}/${chapterId}/${sceneId} (removed ${before - after.length})`);
            return res.json({
                saved: true, book_id: bookId, chapter_id: chapterId, scene_id: sceneId,
                cleanup: {
                    complete: cleanupResult.complete,
                    failed_steps: cleanupResult.failed_steps || [],
                },
            });
        } catch (err) {
            console.error('[DELETE SCENE] Error:', err.message);
            return res.status(err.statusCode || 500).json({ error: err.message });
        }
    });

    // ======================================================
    // UNITS (modules) — add / delete inside a scene
    // ======================================================
    app.post('/api/v1/book/:bookId/chapters/:chapterId/scenes/:sceneId/units', async (req, res) => {
        try {
            const { bookId, chapterId, sceneId } = req.params;
            const { after_unit_id, id } = req.body || {};
            const oldBook = loadBook(bookId);

            const chIdx = findChapterIndex(oldBook.chapters || [], chapterId);
            if (chIdx < 0) return res.status(404).json({ error: `Chapter ${chapterId} not found` });
            const sc = (oldBook.chapters[chIdx].scenes || []).find((s) => s.scene_id === sceneId);
            if (!sc) return res.status(404).json({ error: `Scene ${sceneId} not found` });

            const fullTextBefore = fullTextState(sc); // §6.6: before the change
            const units = sc.units || [];
            const newId = resolveStructureId(
                String(id || '').trim(),
                unitId,
                (proposed) => units.some((u) => u.id === proposed),
            );
            const newUnit = { id: newId, type: 'narration', text: '' };

            const idx = after_unit_id ? units.findIndex((u) => u.id === after_unit_id) : -1;
            if (idx >= 0) units.splice(idx + 1, 0, newUnit);
            else units.push(newUnit);
            sc.units = units;
            const fullTextRebuilt = rebuildIfAuto(sc, fullTextBefore);

            await commitAndSync(bookId, oldBook, 'POST /chapters/:chapterId/scenes/:sceneId/units');
            log(`[ADD UNIT] ${bookId}/${chapterId}/${sceneId}/${newId} (after=${after_unit_id || 'end'})`);
            return res.json({
                saved: true, book_id: bookId, chapter_id: chapterId,
                scene_id: sceneId, unit_id: newId,
                unit_index: idx >= 0 ? idx + 1 : units.length - 1,
                full_text: fullTextReport(sc, fullTextBefore, fullTextRebuilt), rev: revOf(sc),
            });
        } catch (err) {
            console.error('[ADD UNIT] Error:', err.message);
            return res.status(err.statusCode || 500).json({ error: err.message });
        }
    });

    app.delete('/api/v1/book/:bookId/chapters/:chapterId/scenes/:sceneId/units/:unitId', async (req, res) => {
        try {
            const { bookId, chapterId, sceneId, unitId } = req.params;
            const oldBook = loadBook(bookId);

            const chIdx = findChapterIndex(oldBook.chapters || [], chapterId);
            if (chIdx < 0) return res.status(404).json({ error: `Chapter ${chapterId} not found` });
            const sc = (oldBook.chapters[chIdx].scenes || []).find((s) => s.scene_id === sceneId);
            if (!sc) return res.status(404).json({ error: `Scene ${sceneId} not found` });

            const fullTextBefore = fullTextState(sc); // §6.6: before the change
            const units = sc.units || [];
            const before = units.length;
            const after = units.filter((u) => !(u && u.id === unitId));
            if (after.length === before) {
                return res.status(404).json({ error: `Unit ${unitId} not found` });
            }
            sc.units = after;
            // Rebuild audio.full_text from remaining units so narration audio
            // generation does not use stale text that included the deleted unit —
            // unless the text was edited by hand.
            const fullTextRebuilt = rebuildIfAuto(sc, fullTextBefore);

            await commitAndSync(bookId, oldBook, 'DELETE /chapters/:chapterId/scenes/:sceneId/units/:unitId', { purgeRemoved: false });
            // Deep cleanup: PostgreSQL (image_units) + Redis (iu registry, in-flight,
            // GPU dedup) + filesystem (IU/preview PNG) + cancel in-flight + mark the
            // parent scene dirty for regeneration. Partial failures are surfaced in
            // the response and retried by the reconcile cycle.
            let cleanupResult;
            try {
                cleanupResult = await cleanup.purgeUnit(bookId, chapterId, sceneId, unitId, oldBook);
            } catch (err) {
                console.warn(`[DELETE UNIT] cleanup error for ${bookId}/${chapterId}/${sceneId}/${unitId}: ${err.message}`);
                cleanupResult = { complete: false, failed_steps: ['route_await'], steps: [] };
            }
            log(`[DELETE UNIT] ${bookId}/${chapterId}/${sceneId}/${unitId} (removed ${before - after.length})`);
            return res.json({
                saved: true, book_id: bookId, chapter_id: chapterId, scene_id: sceneId, unit_id: unitId,
                cleanup: {
                    complete: cleanupResult.complete,
                    failed_steps: cleanupResult.failed_steps || [],
                },
                full_text: fullTextReport(sc, fullTextBefore, fullTextRebuilt), rev: revOf(sc),
            });
        } catch (err) {
            console.error('[DELETE UNIT] Error:', err.message);
            return res.status(err.statusCode || 500).json({ error: err.message });
        }
    });

    // ======================================================
    // BLANK BOOK — "Create visual book" scaffold (File page)
    //
    // Builds the minimal valid structure the Editor can anchor on right away:
    //   chapters[0] → one scene → one module. The user then builds the book
    //   manually with the Editor's +/- controls (AI stays an optional assistant).
    // Reuses generateBookId (paths.js) for the book id — no new id mechanism.
    //
    // Ownership is mandatory: the registry row (books.workspace_id) is
    // resolved BEFORE anything is written to disk. No owner → 503, nothing
    // committed. A failed commit rolls the registry row back, so neither an
    // unowned book on disk nor a registry row without a book survives.
    // ======================================================
    const BLANK_LABELS = {
        ru: { book: 'Новая книга', chapter: 'Новая глава', scene: 'Сцена 1' },
        en: { book: 'New book', chapter: 'New chapter', scene: 'Scene 1' },
    };

    app.post('/api/v1/book/blank', async (req, res) => {
        try {
            const { title, language: rawLanguage } = req.body || {};
            // Unknown/missing language → 'ru' (historical default).
            const language = Object.prototype.hasOwnProperty.call(BLANK_LABELS, rawLanguage) ? rawLanguage : 'ru';
            const labels = BLANK_LABELS[language];

            // Identified request (user or guest) must own the book through its
            // own workspace — never fall back to the default (developer)
            // workspace. Pre-auth (no identity) keeps the historical default.
            const hasIdentity = !!(req.user || req.guest);
            if (hasIdentity && !req.workspace?.id) {
                return res.status(401).json({ error: 'Authentication required' });
            }

            const label = title && String(title).trim() ? String(title).trim() : labels.book;
            const bookId = generateBookId(label);
            if (editorModel.read(bookId)) {
                // Extremely unlikely (timestamp-suffixed), but never clobber.
                return res.status(409).json({ error: `Book ${bookId} already exists` });
            }

            const chFile = `${chapterId()}.json`;
            const scId = sceneId();
            const uId = unitId();
            const now = new Date().toISOString();

            const blankBook = {
                manifest: {
                    vbook_version: SUPPORTED_VBOOK_VERSION,
                    book_id: bookId,
                    // One build id per book (post171): `manual_<ms>` repeated
                    // for two blank books created in the same millisecond, and
                    // the build dir (voices/ included) is per build id. Not
                    // manual_<bookId>: book ids may be Cyrillic, build ids are
                    // ASCII (safe-paths BUILD_ID_RE). Nothing parses the suffix.
                    build_id: `manual_${crypto.randomUUID()}`,
                    created_at: now,
                },
                book: {
                    book_id: bookId,
                    title: label,
                    author: '',
                    language,
                    structure: { chapters_order: [chFile], characters_order: ['narrator'] },
                    defaults: { narration_voice: 'narrator' },
                },
                bible: {},
                // A v4 book is born with the narrator's file and behaviour.json
                // (VBOOK_FORMAT_V4 §4, §6.3).
                heroes: [defaultNarrator(language)],
                behaviour: emptyBehaviourGlobals(),
                locations: {},
                chapters: [{
                    chapter_id: chFile.replace('.json', ''),
                    title: labels.chapter,
                    type: 'chapter',
                    scenes: [{
                        scene_id: scId,
                        scene_title: labels.scene,
                        type: 'narration',
                        participants: [],
                        audio: { voice: 'narrator', full_text: '' },
                        units: [{ id: uId, type: 'narration', text: '' }],
                    }],
                }],
            };

            let workspaceId = null;
            try {
                workspaceId = await editorPorts.resolveOwnership(bookId, {
                    bookTitle: label,
                    preferredWorkspaceId: hasIdentity ? req.workspace.id : null,
                });
            } catch (err) {
                console.error(`[CREATE BLANK BOOK] Ownership resolve failed for ${bookId}: ${err.message}`);
            }
            if (!workspaceId) {
                console.error(`[CREATE BLANK BOOK] No owner for ${bookId} — not created`);
                return res.status(503).json({ error: 'ownership_unavailable' });
            }

            try {
                editorModel.commit(blankBook);
            } catch (err) {
                console.error(`[CREATE BLANK BOOK] Commit failed for ${bookId}: ${err.message} — rolling back registry row`);
                try {
                    await editorPorts.rollbackOwnership(bookId);
                } catch (rbErr) {
                    console.error(`[CREATE BLANK BOOK] Registry rollback failed for ${bookId}: ${rbErr.message}`);
                }
                return res.status(500).json({ error: err.message });
            }
            log(`[CREATE BLANK BOOK] ${bookId} (title=${label.slice(0, 40)}, language=${language})`);
            return res.json({ saved: true, book_id: bookId, title: label });
        } catch (err) {
            console.error('[CREATE BLANK BOOK] Error:', err.message);
            return res.status(500).json({ error: err.message });
        }
    });
};
