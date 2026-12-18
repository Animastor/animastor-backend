// ======================================================
// ANIMASTOR BACKEND — BOOK EXPORT / DOWNLOAD ROUTES
// ======================================================
// GET /api/v1/book/:bookId/download   → .vbook bundle (format whitelist; the
//                                       order is book.structure.chapters_order)
// GET /api/v1/book/:bookId/storyboard → .zip of the build's images, archive
//                                       order = playback order (pages included)
// GET /api/v1/book/:bookId/audio      → merged book .mp3 in playback order
// GET /api/v1/book/:bookId/export     → merged + muxed final .mp4 in playback order
// VBook 5 §6.3 (services/book-timeline): cover → [part pages] → chapter title →
// scenes …; a page without audio is held hold_seconds | PAGE_HOLD_SECONDS
// (silence / its picture), a scene without audio is skipped on both tracks.
//
// build_id is resolved from manifest.json on the backend (manifest wins).
// The client may send ?build_id= but it is only a fallback hint.
//
// Usage:
//   require('./book/export-routes.cjs')(app, redis, deps);

const path = require('path');
const fs = require('fs');
const AdmZip = require('adm-zip');
const videoMerge = require('../../video/video-merge');
const { isValidBookId, isValidBuildId, joinInside } = require('@animastor/vbook-runtime/safe-paths');
const { requireUser } = require('../../middleware/input-guard');
const { importRefusal } = require('../../services/vbook-import.cjs');
// VBook 5 §6.3: every book export follows the playback order (scenes AND pages)
const genTargets = require('../../orchestration-v2/gen-targets');
const artifactNaming = require('@animastor/generation').artifactNaming;
const pageComposite = require('../../image/page-composite');

module.exports = function(app, redis, deps) {
    const { config, book, audio, utils } = deps;
    // VBook 5 step 4c: the merged mp3 / mp4 follow THE readiness (решения 20, 21)
    const readiness = deps.readiness;
    const { log } = utils;
    const OUTPUT_DIR = config.OUTPUT_DIR;
    const BOOKS_DIR = config.BOOKS_DIR;

    // Load the book, resolve its build_id from the manifest, and collect the
    // scenes and pages in playback order (gen-targets). Returns null when the
    // book does not exist on disk.
    // Exports are for signed-in owners only (ownership is checked by the
    // /api/v1/book/:bookId guard); ids are validated before any disk access.
    function loadContext(bookId, requestedBuildId) {
        if (!isValidBookId(bookId)) return null;
        const loaded = book.loadBook(bookId);
        if (!loaded) return null;
        const buildId = (loaded.manifest && loaded.manifest.build_id) || requestedBuildId || 'default';
        if (!isValidBuildId(buildId)) return null;
        const scenes = genTargets.genEntries(book, loaded);
        return { loaded, buildId, scenes };
    }
    async function readinessView(bookId, ctx) {
        if (!readiness || typeof readiness.forBook !== 'function') throw new Error('export: readiness is not wired');
        return readiness.forBook(bookId, { loaded: ctx.loaded });
    }

    function streamFile(res, filePath, contentType, filename) {
        const stat = fs.statSync(filePath);
        res.setHeader('Content-Type', contentType);
        res.setHeader('Content-Length', stat.size);
        res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
        fs.createReadStream(filePath).pipe(res);
    }

    function sendBuffer(res, buf, contentType, filename) {
        res.setHeader('Content-Type', contentType);
        res.setHeader('Content-Length', buf.length);
        res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
        res.end(buf);
    }

    // ======================================================
    // DOWNLOAD BOOK (.vbook bundle)
    // ======================================================
    // The archive is built by the format whitelist through the same serializer
    // that saves a book (book.exportBookBundle) — never "the book directory as
    // it is": stray files, links and anything outside VBOOK_FORMAT_V4 §3 stay
    // on the server.
    //   409 unsupported_vbook_version — the book is VBook 3.1 / has no version;
    //   409 hero_file_broken + issues — a hero file is broken (§10.3);
    //   409 behaviour_file_broken + issues — only behaviour.json is broken (В5);
    //       ?skip_broken=1 exports the book without those heroes and with the
    //       default behaviour rules.
    app.get('/api/v1/book/:bookId/download', requireUser, async (req, res) => {
        try {
            const { bookId } = req.params;
            if (!isValidBookId(bookId)) return res.status(400).json({ error: 'invalid book id' });
            const bookDir = joinInside(BOOKS_DIR, bookId);
            let st = null;
            try { st = fs.lstatSync(bookDir); } catch (_) { st = null; }
            if (!st || !st.isDirectory()) return res.status(404).json({ error: 'book not found' });

            const skipBroken = req.query.skip_broken === '1' || req.query.skip_broken === 'true';
            let exported;
            try {
                exported = book.exportBookBundle(bookId, { skipBroken });
            } catch (exportErr) {
                const refusal = importRefusal(exportErr, req, 409);
                const brokenFile = refusal.body.error === 'hero_file_broken' || refusal.body.error === 'behaviour_file_broken';
                if (brokenFile) refusal.status = 409;
                if (refusal.body.error === 'unsupported_vbook_version' || brokenFile) {
                    return res.status(refusal.status).json(refusal.body);
                }
                throw exportErr;
            }
            if (!exported) return res.status(404).json({ error: 'book not found' });
            if (exported.skipped.length > 0) {
                const skippedHeroes = exported.skipped.filter((i) => i.file !== 'behaviour.json').length;
                log(`[EXPORT] vbook ${bookId}: ${exported.skipped.length} broken file(s) skipped`);
                res.setHeader('X-Animastor-Skipped-Heroes', String(skippedHeroes));
                res.setHeader('X-Animastor-Skipped-Files', String(exported.skipped.length));
            }
            log(`[EXPORT] vbook ${bookId} (${exported.buffer.length} bytes, ${exported.files.length} files)`);
            sendBuffer(res, exported.buffer, 'application/zip', `${bookId}.vbook`);
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    // ======================================================
    // DOWNLOAD STORYBOARD (.zip of build images)
    // ======================================================
    app.get('/api/v1/book/:bookId/storyboard', requireUser, async (req, res) => {
        try {
            const { bookId } = req.params;
            const ctx = loadContext(bookId, req.query.build_id);
            if (!ctx) return res.status(404).json({ error: 'book not found' });

            const dir = joinInside(OUTPUT_DIR, ctx.buildId);
            if (!fs.existsSync(dir)) return res.status(404).json({ error: 'no build output for this book' });

            // Archive name → absolute source path. (The Stage 143a versioned
            // pointer union is gone with iu_image_pointers — 2026-11-28, этап 4;
            // with the flag OFF the archive was exactly this disk scan.)
            const byName = new Map();
            // A build dir may contain files from more than one book; keep the
            // historical `${bookId}_` filter.
            // §6.5: composites ({…}_page.t<hash>.png) are not files of their own in the archive —
            // an overlay page is archived under its page name with the text laid over it (below)
            const pngs = fs.readdirSync(dir)
                .filter(f => f.startsWith(`${bookId}_`) && f.endsWith('.png') && !pageComposite.isComposite(f))
                .sort();
            for (const f of pngs) byName.set(f, path.join(dir, f));
            const pageEntries = ctx.scenes.filter((e) => genTargets.isPageEntry(e));
            if (pageEntries.length && readiness && typeof readiness.forBook === 'function') {
                const view = await readinessView(bookId, ctx);
                for (const e of pageEntries) {
                    const img = view ? await view.get(e.chapter_id, e.scene_id, 'image') : null;
                    const name = img && img.overlay ? path.basename(img.overlay.background) : null;
                    if (!name || !byName.has(name)) continue;
                    try { byName.set(name, await img.overlay.render()); } catch (err) { log(`[EXPORT] storyboard ${bookId}: page ${e.scene_id} without its text (${err.message})`); }
                }
            }

            // Archive order = playback order: the pictures of each scene / page in
            // name order, element after element; files of no element last.
            const names = [...byName.keys()].sort((a, b) => a.localeCompare(b));
            const ordered = [];
            const taken = new Set();
            for (const e of ctx.scenes) {
                const prefix = `${artifactNaming.scenePrefix(bookId, e.chapter_id, e.scene_id)}_`;
                for (const n of names) if (!taken.has(n) && n.startsWith(prefix)) { taken.add(n); ordered.push(n); }
            }
            for (const n of names) if (!taken.has(n)) ordered.push(n);
            const entries = ordered.map((n) => [n, byName.get(n)]);
            if (entries.length === 0) return res.status(404).json({ error: 'no storyboard images to export' });

            const zip = new AdmZip();
            for (const [name, filePath] of entries) zip.addLocalFile(filePath, '', name);
            const buf = zip.toBuffer();
            log(`[EXPORT] storyboard ${bookId} build=${ctx.buildId} (${entries.length} images)`);
            sendBuffer(res, buf, 'application/zip', `${bookId}_storyboard.zip`);
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    // ======================================================
    // DOWNLOAD AUDIO (merged .mp3)
    // ======================================================
    app.get('/api/v1/book/:bookId/audio', requireUser, async (req, res) => {
        try {
            const { bookId } = req.params;
            const ctx = loadContext(bookId, req.query.build_id);
            if (!ctx) return res.status(404).json({ error: 'book not found' });

            const view = await readinessView(bookId, ctx);
            const finalPath = await audio.mergeBookAudio(ctx.buildId, bookId, ctx.scenes, { readiness: view });
            if (!finalPath || !fs.existsSync(finalPath)) {
                return res.status(404).json({ error: 'no audio to export' });
            }
            log(`[EXPORT] audio ${bookId} build=${ctx.buildId}`);
            streamFile(res, finalPath, 'audio/mpeg', `${bookId}.mp3`);
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    // ======================================================
    // EXPORT VIDEO (merged scene videos + book audio → final .mp4)
    // ======================================================
    app.get('/api/v1/book/:bookId/export', requireUser, async (req, res) => {
        try {
            const { bookId } = req.params;
            const ctx = loadContext(bookId, req.query.build_id);
            if (!ctx) return res.status(404).json({ error: 'book not found' });

            const dir = joinInside(OUTPUT_DIR, ctx.buildId);
            if (!fs.existsSync(dir)) return res.status(404).json({ error: 'no build output for this book' });

            // Export builds from the pipeline SOURCE clips (_gN.mp4, master
            // quality): the Player's merged scene files are a lightweight
            // playback derivative (PLAYBACK_VIDEO_BITRATE_KBPS ≈ 2 Mbps) and
            // must NOT be the export source — the final file would lose the
            // pipeline's original quality.
            const view = await readinessView(bookId, ctx);
            const bookVideo = await videoMerge.mergeBookVideosFromSources(redis, bookId, ctx.buildId, ctx.scenes, { readiness: view });
            if (!bookVideo || !fs.existsSync(bookVideo)) {
                return res.status(404).json({ error: 'no scene videos to export' });
            }

            // Mux the merged book audio onto the merged video when audio exists.
            let finalPath = bookVideo;
            const bookAudio = await audio.mergeBookAudio(ctx.buildId, bookId, ctx.scenes, { readiness: view });
            if (bookAudio && fs.existsSync(bookAudio)) {
                const muxed = path.join(dir, `${bookId}_final.mp4`);
                const r = await videoMerge.muxVideoAudio(bookVideo, bookAudio, muxed);
                if (r && fs.existsSync(r)) finalPath = r;
            }
            log(`[EXPORT] video ${bookId} build=${ctx.buildId} → ${path.basename(finalPath)}`);
            streamFile(res, finalPath, 'video/mp4', `${bookId}_final.mp4`);
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });
};
