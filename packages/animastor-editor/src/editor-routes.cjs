// ======================================================
// EDITOR ROUTES — Core Book GET/PUT/PATCH/DELETE + Cover
// ======================================================
// Editor contour (@animastor/editor — Phase 4 physical move;
// docs/architecture/editor-module-extraction-audit.md §13/§Phase 4).
// Moved byte-for-byte from routes/book/core-routes.cjs (route split,
// the 4d1f6f0e playbook): same endpoints, same handlers, same HTTP
// semantics. Host implementation modules (PG repos, services, agent
// constants) no longer land here via direct requires — they arrive via
// the editorPorts seam wired at the composition root
// (src/editor-ports.cjs), the playerPorts analog.
//
// 8 endpoints: GET book, GET source-coverage, GET cover, PUT book,
// PATCH scene/metadata/locations, DELETE book (VBook 4 step 4 removed
// PATCH characters/voices/behaviors — heroes: ./hero-routes.cjs).

const { setDeep, findUnitInScene, normalizeFieldValue, sceneKeysInUnitPatch } = require('./scene-patch-utils.cjs');
// 0.12.0 (EDITOR_LAYOUT_V2 §6.6): a manual edit of audio.full_text is not overwritten
const {
    isNarrationScene, joinUnitTexts, fullTextInSync, fullTextState,
    rebuildFullText, rebuildIfAuto, applyReplacedScene, fullTextReport,
} = require('./full-text.cjs');
// 0.9.0 (VBook 5 step 4c): the step after every commit (host book-persist)
const { createAfterCommit } = require('./after-commit.cjs');
// VBook 4 (VBOOK_FORMAT_V4): the model is { manifest, book, bible, locations,
// behaviour, heroes, hero_issues, chapters }. Heroes are edited through the
// hero routes (./hero-routes.cjs); the 3.1 routes /characters, /voices,
// /behaviors are gone (step 4).
const { legacyBodyKeys, enrichHero, stripComputed } = require('./hero-api.cjs');
const { revOf, refusedByRev } = require('./rev.cjs');
const { decorateBook, stripView, stripSceneView } = require('./book-view.cjs');
const { registerPageRoutes } = require('./page-routes.cjs');
const { joinInside, isValidBuildId, isValidBookId, isSafeChapterFile } = require('@animastor/vbook-runtime/safe-paths');
const {
    isUnsupportedVersionError, unsupportedVersionBody,
} = require('@animastor/vbook-runtime/vbook-version.cjs');

function requestLanguage(req) {
    const header = req && req.headers ? req.headers['accept-language'] : '';
    return /^\s*ru/i.test(String(header || '')) ? 'ru' : 'en';
}

// ── Editor-save prompt guard ─────────────────────────────────────────
// A frame prompt (image.prompt / video.action) longer than the ceiling is almost
// always a stray paste ("collected a wall of text and hit Save"). Reject it at the
// boundary with a clear message instead of silently truncating — truncation would
// let downstream polish passes rewrite the unseen part (see the
// IMAGE_PROMPT_MAX_CHARS policy in agent-prompts.js — the constant now
// flows through the editorPorts.promptLimit seam; the policy doc stays
// host-side).

module.exports = function(app, redis, deps) {
    const {
        book, bookDiff, storage, bookDeletion, editorModel,
        editorPorts, utils,
    } = deps;
    const { log } = utils;

    // Host legs via the port object (composition root wires the same
    // function references the pre-split code required directly).
    const sceneAssetsRepo = editorPorts.sceneAssetsRepo;
    // 0.9.0 (VBook 5 step 4c): one step after every commit — the host book-persist
    const afterCommit = createAfterCommit({ editorPorts, bookDiff, storage, sceneAssetsRepo });
    const sourceCoverageAudit = editorPorts.auditCoverage;
    const IMAGE_PROMPT_MAX_CHARS = editorPorts.promptLimit;
    // 0.12.0: the host middleware; without it the route is closed to everyone
    const requireUser = editorPorts.requireUser
        || ((req, res) => res.status(401).json({ error: 'Sign in required', code: 'login_required' }));
    const PROMPT_PATH_KEYS = new Set(['image.prompt', 'visual.prompt', 'video.action']);

    // <outputRoot>/<build_id> — where a hero's reference files live (read only).
    function buildDirOf(bookData) {
        const root = editorPorts.outputRoot;
        const buildId = bookData && bookData.manifest && bookData.manifest.build_id;
        if (!root || !isValidBuildId(buildId)) return null;
        try { return joinInside(root, buildId); } catch (_) { return null; }
    }

    /** Read a book for a write route; answers 404 / 409 itself and returns null. */
    function readBookForWrite(req, res, bookId) {
        let data;
        try {
            data = editorModel.read(bookId);
        } catch (readErr) {
            if (isUnsupportedVersionError(readErr)) {
                res.status(409).json(unsupportedVersionBody(readErr, requestLanguage(req)));
                return null;
            }
            throw readErr;
        }
        if (!data) { res.status(404).json({ error: 'Book not found' }); return null; }
        return data;
    }

    function promptLengthError(field, value) {
        return `Field "${field}" is ${value.length} chars — exceeds the ${IMAGE_PROMPT_MAX_CHARS}-char limit for a frame prompt. It looks like a large text block was pasted in; please shorten it.`;
    }

    function assertPromptLength(field, value) {
        if (typeof value === 'string' && value.length > IMAGE_PROMPT_MAX_CHARS) {
            const err = new Error(promptLengthError(field, value));
            err.statusCode = 400;
            throw err;
        }
    }

    // ── scene look fields (VBOOK_FORMAT_V4 §4a.3, §4a.4) ──────────────
    const LOOK_PATCH_FIELDS = ['appearance', 'clothes', 'video_tokens'];
    const SNAKE_ID = /^[a-z0-9]+(?:_[a-z0-9]+)*$/;
    function sceneLookKeyProblem(key, value) {
        const parts = key.split('.');
        if (parts[0] === 'looks') {
            if (parts.length !== 2 || !SNAKE_ID.test(parts[1])) return 'looks.<hero_id>';
            if (value !== null && value !== '' && (typeof value !== 'string' || (value !== 'base' && !SNAKE_ID.test(value)))) {
                return 'looks.<hero_id>: a look id, "base" or null';
            }
            return null;
        }
        if (parts[0] === 'look_patch') {
            if (parts.length !== 3 || !SNAKE_ID.test(parts[1]) || !LOOK_PATCH_FIELDS.includes(parts[2])) {
                return `look_patch.<hero_id>.<${LOOK_PATCH_FIELDS.join('|')}>`;
            }
            return null;
        }
        return null;
    }
    /** Set or (null / '') remove one look field of a scene; empty maps are dropped. */
    function setSceneLookField(sceneObj, key, value) {
        const parts = key.split('.');
        const v = normalizeFieldValue(key, value);
        const map = parts[0];
        if (parts.length === 2) {
            if (v === null || v === undefined) {
                if (sceneObj[map]) delete sceneObj[map][parts[1]];
            } else {
                if (!sceneObj[map] || typeof sceneObj[map] !== 'object') sceneObj[map] = {};
                sceneObj[map][parts[1]] = v;
            }
        } else {
            const heroId = parts[1];
            const field = parts[2];
            if (v === null || v === undefined) {
                if (sceneObj[map] && sceneObj[map][heroId]) {
                    delete sceneObj[map][heroId][field];
                    if (Object.keys(sceneObj[map][heroId]).length === 0) delete sceneObj[map][heroId];
                }
            } else {
                if (!sceneObj[map] || typeof sceneObj[map] !== 'object') sceneObj[map] = {};
                if (!sceneObj[map][heroId] || typeof sceneObj[map][heroId] !== 'object') sceneObj[map][heroId] = {};
                sceneObj[map][heroId][field] = v;
            }
        }
        if (sceneObj[map] && typeof sceneObj[map] === 'object' && Object.keys(sceneObj[map]).length === 0) delete sceneObj[map];
    }

    function findOversizedPromptInScene(sceneObj) {
        const units = sceneObj && Array.isArray(sceneObj.units) ? sceneObj.units : [];
        for (let i = 0; i < units.length; i++) {
            const u = units[i] || {};
            for (const field of PROMPT_PATH_KEYS) {
                const [a, b] = field.split('.');
                const val = u[a] && u[a][b];
                if (typeof val === 'string' && val.length > IMAGE_PROMPT_MAX_CHARS) {
                    return { path: `units[${i}].${field}`, length: val.length };
                }
            }
        }
        return null;
    }

    // ======================================================
    // GET BOOK DATA
    // ======================================================
    app.get('/api/v1/book/:bookId', async (req, res) => {
        try {
            const { bookId } = req.params;
            let bookData;
            try {
                bookData = editorModel.read(bookId);
            } catch (readErr) {
                // A book that exists but is VBook 3.1 (or has no version, or is
                // newer): 409 with the same body the importer answers with
                // (VBOOK_FORMAT_V4 §9). Nothing on disk is touched.
                if (isUnsupportedVersionError(readErr)) {
                    return res.status(409).json(unsupportedVersionBody(readErr, requestLanguage(req)));
                }
                throw readErr;
            }
            if (!bookData) return res.status(404).json({ error: 'Book not found' });

            // ── VBook 5 §5: ready labels + the playback order (book-view) ──
            // Fronts build the queue, navigation and captions from
            // playback_order[] and the `label` fields — never from array
            // indices (scene_list / is_special / display_* are gone).
            decorateBook(book, bookData);

            // 0.6.0 (ORCHESTRATION_V2 этап 4): GET /book is read-only — the
            // read-time repair (placeholder audio + Redis chunks, read-recovery)
            // was a legacy-orchestration leg and is removed.

            // VBook 5: the model — { manifest, book, bible, locations,
            // behaviour, heroes, hero_issues, chapters, playback_order }. There is
            // no compatible projection of characters / voices / behaviors (§1.5).
            // Heroes carry the computed fields of §8.2 (rev, voice.reference_state,
            // voice.reference_outdated, image_refs[].state) — never stored.
            const buildDir = buildDirOf(bookData);
            bookData.heroes = (bookData.heroes || []).map((h) => enrichHero(h, buildDir));
            // 0.9.0 (VBook 5 step 4c, решение 22): layer_config lives in PostgreSQL
            // only — the value of GET /book is the host's (book.json never has it)
            if (typeof editorPorts.layerConfig === 'function' && bookData.book) {
                try {
                    bookData.book.layer_config = await editorPorts.layerConfig(bookId);
                } catch (lcErr) {
                    console.warn(`[GET BOOK] layer_config of ${bookId}: ${lcErr.message}`);
                }
            }
            return res.json(bookData);
        } catch (err) {
            console.error('[GET BOOK] Error:', err.message);
            return res.status(500).json({ error: err.message });
        }
    });

    app.get('/api/v1/book/:bookId/source-coverage', async (req, res) => {
        try {
            const { bookId } = req.params;
            const report = sourceCoverageAudit.auditBookCoverage(bookId);
            return res.json(report);
        } catch (err) {
            console.error('[SOURCE-COVERAGE] Error:', err.message);
            return res.status(500).json({ error: err.message });
        }
    });

    // ======================================================
    // UPDATE BOOK DATA (PUT — full replace with merge)
    // ======================================================
    app.put('/api/v1/book/:bookId', async (req, res) => {
        try {
            const { bookId } = req.params;
            const updatedBookData = req.body;
            if (!updatedBookData || !updatedBookData.manifest || !updatedBookData.manifest.book_id) {
                return res.status(400).json({ error: 'Invalid book data: manifest.book_id required' });
            }
            if (updatedBookData.manifest.book_id !== bookId) {
                return res.status(400).json({ error: 'bookId mismatch' });
            }

            // VBook 4 has no characters / voices / behaviors maps: a body that
            // still carries one comes from a 3.1 client and is refused as a
            // whole — never saved with those fields silently dropped.
            const legacy = legacyBodyKeys(updatedBookData);
            if (legacy.length > 0) {
                return res.status(400).json({
                    error: 'legacy_fields',
                    fields: legacy,
                    message: 'characters, voices and behaviors are not part of VBook 4 — heroes live in `heroes`',
                });
            }
            // hero_issues and the computed hero fields (rev, reference_state, …)
            // are computed on load and never stored.
            delete updatedBookData.hero_issues;
            // VBook 5: playback_order and the labels of GET /book are computed
            stripView(book, updatedBookData);
            if (Array.isArray(updatedBookData.heroes)) {
                updatedBookData.heroes = updatedBookData.heroes.map(stripComputed);
            }

            let oldBook;
            try {
                oldBook = editorModel.read(bookId);
            } catch (readErr) {
                if (isUnsupportedVersionError(readErr)) {
                    return res.status(409).json(unsupportedVersionBody(readErr, requestLanguage(req)));
                }
                throw readErr;
            }

            if (oldBook) {
                // A body without `heroes` does not change the cast. An EMPTY
                // list against a non-empty cast is a stale response, not a wish
                // to delete everyone (the same guard `characters` had) — §8.2.
                if (Array.isArray(updatedBookData.heroes) && updatedBookData.heroes.length === 0
                    && Array.isArray(oldBook.heroes) && oldBook.heroes.length > 0) {
                    return res.status(400).json({ error: 'heroes_empty', message: 'an empty heroes list would delete every hero of the book' });
                }
                if (updatedBookData.behaviour === undefined || updatedBookData.behaviour === null) {
                    delete updatedBookData.behaviour; // keep behaviour.json as it is on disk
                }
                if (!updatedBookData.bible || (typeof updatedBookData.bible === 'object' && Object.keys(updatedBookData.bible).length === 0)) {
                    if (oldBook.bible && Object.keys(oldBook.bible).length > 0) {
                        updatedBookData.bible = oldBook.bible;
                        log(`[UPDATE BOOK] ${bookId}: preserved bible data from existing book`);
                    }
                }
                if (!updatedBookData.manifest || !updatedBookData.manifest.book_id) {
                    if (oldBook.manifest && oldBook.manifest.book_id) {
                        updatedBookData.manifest = oldBook.manifest;
                        log(`[UPDATE BOOK] ${bookId}: preserved manifest from existing book`);
                    }
                }
            }

            // Editor-save guard: reject full-book saves carrying an oversized frame
            // prompt (stray paste) — otherwise polish passes would later rewrite the
            // unseen part of it (see the IMAGE_PROMPT_MAX_CHARS policy).
            for (const ch of (updatedBookData.chapters || [])) {
                for (const sc of (ch.scenes || [])) {
                    const oversized = findOversizedPromptInScene(sc);
                    if (oversized) {
                        return res.status(400).json({ error: promptLengthError(`chapters[${ch.chapter_id}].${oversized.path}`, oversized) });
                    }
                }
            }

            editorModel.commit(updatedBookData);
            log(`[UPDATE BOOK] ${bookId}: ${updatedBookData.chapters?.length || 0} chapters saved`);

            const newBook = editorModel.read(bookId) || updatedBookData;

            const synced = await afterCommit(bookId, oldBook || { chapters: [] }, newBook, { tag: 'UPDATE BOOK' });
            if (synced.dirty_scenes.length > 0) log(`[UPDATE BOOK] ${bookId}: ${synced.dirty_scenes.length} dirty scene(s), ${synced.purged.length} removed purged`);

            return res.json({ saved: true, book_id: bookId });
        } catch (err) {
            console.error('[UPDATE BOOK] Error:', err.message);
            return res.status(500).json({ error: err.message });
        }
    });

    // ======================================================
    // PATCH BOOK DATA (targeted update — no round-trip loss)
    // ======================================================
    app.patch('/api/v1/book/:bookId/scene/:chapterId/:sceneId', async (req, res) => {
        try {
            const { bookId, chapterId, sceneId } = req.params;
            const { scene: incomingScene, unit_id, chapter_title, fields } = req.body;
            // VBook 5: the chapter field is `title`; `chapter_title` (v4 name) is
            // still accepted from a client and written to `title`.
            const chapterTitle = req.body.title !== undefined ? req.body.title : chapter_title;

            if (!incomingScene && !unit_id && !fields) {
                return res.status(400).json({ error: 'Provide "scene", "unit_id", or "fields"' });
            }
            // 0.14.0: the answer to APK ≤ 0.7.3, which sent its «Scene» and «Audio»
            // tabs with a unit_id — the fields landed in the unit, where nobody
            // reads them. Refused as a whole, before anything is read.
            const misplaced = sceneKeysInUnitPatch(req.body);
            if (misplaced.length > 0) {
                return res.status(400).json({
                    error: 'scene_fields_in_unit', code: 'scene_fields_in_unit', fields: misplaced,
                    message: 'these are fields of the scene — send them without unit_id',
                });
            }

            const oldBook = editorModel.read(bookId);
            if (!oldBook) return res.status(404).json({ error: 'Book not found' });

            const bookBeforePatch = JSON.parse(JSON.stringify(oldBook));

            stripSceneView(incomingScene); // computed fields of GET /book are never stored

            let targetScene = null;
            let targetChapter = null;
            let sceneIndex = -1;
            for (const ch of oldBook.chapters) {
                if (ch.chapter_id === chapterId && ch.scenes) {
                    for (let i = 0; i < ch.scenes.length; i++) {
                        if (ch.scenes[i].scene_id === sceneId) {
                            targetScene = ch.scenes[i];
                            targetChapter = ch;
                            sceneIndex = i;
                            break;
                        }
                    }
                }
                if (targetScene) break;
            }

            if (!targetScene) {
                return res.status(404).json({ error: 'Scene not found in book' });
            }

            // 0.13.0 (§6.3): the rev of a unit is the rev of its scene. A unit that is
            // gone is 404, not a conflict. No await from the read to the commit.
            const targetUnit = unit_id && !incomingScene ? findUnitInScene(targetScene, unit_id) : null;
            if (unit_id && !incomingScene && !targetUnit) {
                return res.status(404).json({ error: `Unit ${unit_id} not found in scene` });
            }
            const { units: _units, ...sceneFields } = targetScene;
            if (refusedByRev(req, res, targetScene, targetUnit || sceneFields)) return undefined;

            // §6.6: who owns full_text is decided before anything is applied
            const fullTextBefore = fullTextState(targetScene);
            let fullTextRebuilt = false;

            if (fields) {
                // F8: flat dotted-path fields — server merges using setDeep().
                // The frontend sends { fields: { "key": "value", ... } } where keys
                // can be dotted paths like "location.id", "env.time", "visual.prompt".
                if (unit_id) {
                    const unit = findUnitInScene(targetScene, unit_id);
                    if (!unit) {
                        return res.status(404).json({ error: `Unit ${unit_id} not found in scene` });
                    }
                    // Validate both dotted keys ("image.prompt") and nested objects
                    // (image: { prompt: ... }) before applying.
                    for (const [key, value] of Object.entries(fields)) {
                        if (PROMPT_PATH_KEYS.has(key)) assertPromptLength(key, value);
                    }
                    for (const field of PROMPT_PATH_KEYS) {
                        const [a, b] = field.split('.');
                        const v = fields[a] && fields[a][b];
                        if (v !== undefined) assertPromptLength(field, v);
                    }
                    const textChanged = fields.text !== undefined || fields.type !== undefined;
                    for (const [key, value] of Object.entries(fields)) {
                        setDeep(unit, key, value === '' ? null : value);
                    }
                    // Rebuild audio.full_text when unit text or type changes so narration
                    // audio generation uses the current unit structure — unless the
                    // text was edited by hand.
                    if (textChanged) fullTextRebuilt = rebuildIfAuto(targetScene, fullTextBefore);
                    log(`[PATCH BOOK] ${bookId}/${chapterId}/${sceneId}/${unit_id}: fields=${Object.keys(fields).join(', ')}`);
                } else {
                    // VBook 4 (§4a): a scene overrides a hero's look by
                    // `looks.<hero_id>` (a look id, "base" or null) and edits single
                    // fields by `look_patch.<hero_id>.<field>`. scene.passport is gone.
                    const legacy = Object.keys(fields).filter((k) => k === 'passport' || k.startsWith('passport.'));
                    if (legacy.length > 0) {
                        return res.status(400).json({
                            error: 'legacy_field', fields: legacy,
                            message: 'scene.passport is not part of VBook 4 — use looks.<hero_id> and look_patch.<hero_id>.<field>',
                        });
                    }
                    for (const key of Object.keys(fields)) {
                        const lookProblem = sceneLookKeyProblem(key, fields[key]);
                        if (lookProblem) return res.status(400).json({ error: 'invalid_look_field', field: key, message: lookProblem });
                    }
                    for (const [key, value] of Object.entries(fields)) {
                        if (key === 'full_text_in_sync') continue; // computed, never stored
                        if (key.startsWith('looks.') || key.startsWith('look_patch.')) {
                            setSceneLookField(targetScene, key, value);
                            continue;
                        }
                        // scene_title → scene_title, location.id → location.id, env.time → location.environment.time
                        const resolvedKey = key.startsWith('env.') ? 'location.environment.' + key.slice(4) : key;
                        if (PROMPT_PATH_KEYS.has(resolvedKey)) assertPromptLength(resolvedKey, value);
                        setDeep(targetScene, resolvedKey, normalizeFieldValue(resolvedKey, value));
                        // Special handling for participants (comma-separated string → array)
                        if (key === 'participants' && typeof value === 'string') {
                            setDeep(targetScene, 'participants', value ? value.split(', ').map(s => s.trim()) : null);
                        }
                    }
                    log(`[PATCH BOOK] ${bookId}/${chapterId}/${sceneId}: fields=${Object.keys(fields).join(', ')}`);
                }
            } else if (unit_id) {
                const unit = findUnitInScene(targetScene, unit_id);
                if (!unit) {
                    return res.status(404).json({ error: `Unit ${unit_id} not found in scene` });
                }
                const unitFields = {};
                for (const [key, value] of Object.entries(req.body)) {
                    if (key === 'unit_id' || key === 'chapter_title' || key === 'title' || key === 'scene' || key === 'fields' || key === 'if_rev') continue;
                    unitFields[key] = value;
                }
                if (Object.keys(unitFields).length === 0) {
                    return res.status(400).json({ error: 'No unit fields to update' });
                }
                // Validate frame-prompt fields (dotted keys like "image.prompt" and
                // nested objects like image: { prompt: ... }) before applying.
                for (const [key, value] of Object.entries(unitFields)) {
                    if (PROMPT_PATH_KEYS.has(key)) assertPromptLength(key, value);
                }
                for (const field of PROMPT_PATH_KEYS) {
                    const [a, b] = field.split('.');
                    const v = unitFields[a] && unitFields[a][b];
                    if (v !== undefined) assertPromptLength(field, v);
                }
                const textChangedLegacy = unitFields.text !== undefined || unitFields.type !== undefined;
                for (const [key, value] of Object.entries(unitFields)) {
                    setDeep(unit, key, value);
                }
                if (textChangedLegacy) fullTextRebuilt = rebuildIfAuto(targetScene, fullTextBefore);
                log(`[PATCH BOOK] ${bookId}/${chapterId}/${sceneId}/${unit_id}: ${Object.keys(unitFields).join(', ')}`);
            } else {
                const oversized = findOversizedPromptInScene(incomingScene);
                if (oversized) {
                    return res.status(400).json({ error: promptLengthError(oversized.path, oversized) });
                }
                oldBook.chapters.find(ch => ch.chapter_id === chapterId).scenes[sceneIndex] = incomingScene;
                fullTextRebuilt = applyReplacedScene(targetScene, incomingScene);
                targetScene = incomingScene;
                log(`[PATCH BOOK] ${bookId}/${chapterId}/${sceneId}: full scene replaced`);
            }

            if (chapterTitle !== undefined && chapterTitle !== null && targetChapter) {
                targetChapter.title = chapterTitle;
            }

            editorModel.commit(oldBook);
            const rev = revOf(targetScene);

            const newBook = editorModel.read(bookId) || oldBook;
            const diff = await afterCommit(bookId, bookBeforePatch, newBook, { tag: 'PATCH BOOK' });

            return res.json({
                saved: true, book_id: bookId, chapter_id: chapterId, scene_id: sceneId,
                unit_id: unit_id || null, rev, dirty_scenes: diff.dirty_scenes.length,
                full_text: fullTextReport(targetScene, fullTextBefore, fullTextRebuilt),
            });
        } catch (err) {
            console.error('[PATCH BOOK] Error:', err.message);
            return res.status(err.statusCode || 500).json({ error: err.message });
        }
    });

    // ======================================================
    // REBUILD audio.full_text FROM THE UNITS (explicit command, §6.6)
    // ======================================================
    // The only way a manual voice text is replaced by the unit texts. Already in
    // step (up to whitespace) → nothing is written, the audio does not go stale.
    app.post('/api/v1/book/:bookId/chapters/:chapterId/scenes/:sceneId/full-text/rebuild', requireUser, async (req, res) => {
        try {
            const { bookId, chapterId, sceneId } = req.params;
            if (!isValidBookId(bookId)) return res.status(400).json({ error: 'invalid book id', code: 'invalid_book_id' });
            // both ids are single safe segments (the grammar of a chapter file name)
            if (![chapterId, sceneId].every((id) => isSafeChapterFile(`${id}.json`))) {
                return res.status(400).json({ error: 'invalid id', code: 'invalid_id' });
            }
            const bookData = readBookForWrite(req, res, bookId);
            if (!bookData) return undefined;
            const chapter = (bookData.chapters || []).find((c) => c && c.chapter_id === chapterId);
            const scene = chapter && (chapter.scenes || []).find((s) => s && s.scene_id === sceneId);
            if (!scene) return res.status(404).json({ error: 'scene_not_found', chapter_id: chapterId, scene_id: sceneId });
            if (!isNarrationScene(scene)) {
                return res.status(409).json({ error: 'not_narration', message: 'a dialogue scene is voiced from its units, full_text is not used' });
            }
            if (!joinUnitTexts(scene)) {
                return res.status(409).json({ error: 'no_unit_text', message: 'every unit of the scene is empty — the voice text is not erased' });
            }

            const state = fullTextState(scene);
            let rebuilt = false;
            let dirty = 0;
            if (!fullTextInSync(scene)) {
                const before = JSON.parse(JSON.stringify(bookData));
                rebuilt = rebuildFullText(scene);
                editorModel.commit(bookData);
                const after = editorModel.read(bookId) || bookData;
                const synced = await afterCommit(bookId, before, after, { tag: 'REBUILD FULL TEXT' });
                dirty = synced.dirty_scenes.length;
            }
            log(`[REBUILD FULL TEXT] ${bookId}/${chapterId}/${sceneId}: state=${state} rebuilt=${rebuilt}`);
            return res.json({
                saved: true, chapter_id: chapterId, scene_id: sceneId, rev: revOf(scene),
                full_text: fullTextReport(scene, state, rebuilt), dirty_scenes: dirty,
            });
        } catch (err) {
            console.error('[REBUILD FULL TEXT] Error:', err.message);
            return res.status(err.statusCode || 500).json({ error: err.message });
        }
    });

    // ======================================================
    // PATCH BOOK METADATA (lightweight — only book + bible fields)
    // ======================================================
    // Full replace of manifest.json / bible.json with PUT /book is risky:
    // if the frontend sends stale chapters, the entire book gets overwritten.
    // This endpoint only touches book-level and bible-level metadata:
    //   - book.json: title, author, language
    //   - bible.json: country, epoch, render_rules, narrator.voice.instruction
    // Chapters, characters, voices, locations are NOT touched.
    //
    app.patch('/api/v1/book/:bookId/metadata', async (req, res) => {
        try {
            const { bookId } = req.params;
            const {
                title, author, language,
                country, epoch,
                render_style, lighting_default,
                narration_voice
            } = req.body;

            const oldBook = editorModel.read(bookId);
            if (!oldBook) return res.status(404).json({ error: 'Book not found' });
            const bookBeforePatch = editorModel.read(bookId);

            const hasAnyField = title !== undefined || author !== undefined ||
                language !== undefined || country !== undefined ||
                epoch !== undefined || render_style !== undefined ||
                lighting_default !== undefined || narration_voice !== undefined;
            if (!hasAnyField) {
                return res.status(400).json({ error: 'No metadata fields to update' });
            }

            // ── Update book.json fields ──
            const bookMeta = oldBook.book || {};
            if (title !== undefined) bookMeta.title = title || null;
            if (author !== undefined) bookMeta.author = author || null;
            if (language !== undefined) bookMeta.language = language || null;

            // narration_voice lives in book.defaults.narration_voice
            if (narration_voice !== undefined) {
                if (!bookMeta.defaults) bookMeta.defaults = {};
                bookMeta.defaults.narration_voice = narration_voice || null;
            }

            oldBook.book = bookMeta;

            // ── Update bible.json fields ──
            if (!oldBook.bible) oldBook.bible = {};
            const bib = oldBook.bible;
            if (country !== undefined) bib.country = country || null;
            if (epoch !== undefined) bib.epoch = epoch || null;

            // render_rules
            if (render_style !== undefined || lighting_default !== undefined) {
                if (!bib.render_rules) bib.render_rules = {};
                if (render_style !== undefined) bib.render_rules.style = render_style || null;
                if (lighting_default !== undefined) bib.render_rules.lighting_default = lighting_default || null;
            }

            oldBook.bible = bib;

            // Save — preserves all other files untouched
            editorModel.commit(oldBook);
            // 0.9.0: the bible (render rules) is cross-cutting — the same step as every save
            await afterCommit(bookId, bookBeforePatch, editorModel.read(bookId) || oldBook, { tag: 'PATCH METADATA' });
            log(`[PATCH METADATA] ${bookId}: title=${title !== undefined} author=${author !== undefined} lang=${language !== undefined} country=${country !== undefined} epoch=${epoch !== undefined} render=${render_style !== undefined} light=${lighting_default !== undefined} narration_voice=${narration_voice !== undefined}`);

            return res.json({ saved: true, book_id: bookId });
        } catch (err) {
            console.error('[PATCH METADATA] Error:', err.message);
            return res.status(500).json({ error: err.message });
        }
    });

    // ======================================================
    // PATCH LOCATION (targeted per-location update — name, description,
    // environment template, etc.). Locations are cross-cutting: changes
    // trigger image+video regeneration for all scenes referencing the location.
    // ======================================================
    app.patch('/api/v1/book/:bookId/locations/:locationId', async (req, res) => {
        try {
            const { bookId, locationId } = req.params;
            const { fields } = req.body;

            if (!fields || typeof fields !== 'object' || Object.keys(fields).length === 0) {
                return res.status(400).json({ error: 'Provide "fields" object' });
            }

            const oldBook = editorModel.read(bookId);
            if (!oldBook) return res.status(404).json({ error: 'Book not found' });

            const bookBeforePatch = JSON.parse(JSON.stringify(oldBook));

            const locations = oldBook.locations || {};
            const loc = locations[locationId];
            if (!loc) {
                return res.status(404).json({ error: `Location ${locationId} not found` });
            }
            if (refusedByRev(req, res, loc)) return undefined;

            for (const [key, value] of Object.entries(fields)) {
                // "environment.time" → location.environment.time (same pattern as scene env.*)
                const resolvedKey = key.startsWith('environment.')
                    ? 'environment.' + key.slice('environment.'.length)
                    : key;
                setDeep(loc, resolvedKey, value === '' ? null : value);
            }
            log(`[PATCH LOCATION] ${bookId}/${locationId}: fields=${Object.keys(fields).join(', ')}`);

            editorModel.commit(oldBook);
            const rev = revOf(loc);

            const newBook = editorModel.read(bookId) || oldBook;
            const diff = await afterCommit(bookId, bookBeforePatch, newBook, { tag: 'PATCH LOCATION' });

            return res.json({
                saved: true, book_id: bookId, location_id: locationId, rev,
                dirty_scenes: diff.dirty_scenes.length,
            });
        } catch (err) {
            console.error('[PATCH LOCATION] Error:', err.message);
            return res.status(500).json({ error: err.message });
        }
    });

    // ======================================================
    // PAGES (VBook 5)
    // ======================================================
    // VBook 5: the cover is a page (book.cover) — GET /book gives it; the
    // VBook 4 GET /book/:id/cover (the scene of the cover chapter) is gone.
    // Pages: «Добавить обложку» and the page panel (page-routes.cjs).
    registerPageRoutes(app, {
        book, editorModel, bookDiff, storage, sceneAssetsRepo, log, afterCommit,
        promptLimit: IMAGE_PROMPT_MAX_CHARS,
        purge: editorPorts.purge,
        readBook: readBookForWrite,
    });

    // ======================================================
    // DELETE BOOK
    // ======================================================
    // Phase 4: the route no longer implements the deletion cascade itself —
    // ownership/cancel/runtime/derived-purge details live behind the
    // bookDeletion.deleteBook(bookId) contract (services/book-deletion.cjs).
    app.delete('/api/v1/book/:bookId', async (req, res) => {
        try {
            const { bookId } = req.params;
            log('[DELETE-BOOK] Deleting', bookId);

            const result = await bookDeletion.deleteBook(bookId);
            res.json(result);
        } catch (err) {
            console.error('[DELETE-BOOK] Error:', err.message);
            res.status(500).json({ error: err.message });
        }
    });
};
