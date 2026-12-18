// ======================================================
// PLAYER ROUTES — SCENE MEDIA (audio / video / image serving)
// ======================================================
// Scene-keyed media of a playback element (a scene, or a page: chapter
// `_pages`, scene = page_id). Dependencies arrive exclusively through the
// shared context (player-shared.cjs): playerModel, outputRoot, naming grammar.
//
// 0.3.0 (VBook 5 step 4c):
//   - the chunk-keyed routes GET /chunk/:id/{audio,image,video} are removed
//     with the Redis chunk records (решение 22);
//   - /image serves the EXACT file name — a page: pageImageName
//     ({book}__pages_{page_id}_page.png); a scene: {prefix}.png — never «the
//     first png of the prefix»; it carries ETag / Last-Modified /
//     Cache-Control like the audio and the video (streamFileWithRange).
// 0.5.0 (VBook 5 §6.5, page text by overlay): a page whose text is laid over
//     its background is served as the composite ({…}_page.t<hash>.png) the
//     readiness answer names; a new text → a new file → a new ETag.
// The playback queue hands out these URLs with `?v=<version>`; the routes
// serve the current file whatever `v` is (the version is a cache key).

const fs = require('fs');
const path = require('path');
const naming = require('./artifact-naming.cjs');

const PAGES_CHAPTER = '_pages';

module.exports = function(app, ctx) {
    app.get('/api/v1/scene/:bookId/:chapterId/:sceneId/audio', async (req, res) => {
        try {
            const { bookId, chapterId, sceneId } = req.params;
            const buildId = ctx.getEffectiveBuildId(bookId, req.query.build_id, ctx.log);
            const audioPath = ctx.sceneAudioPath(buildId, bookId, chapterId, sceneId);
            if (!fs.existsSync(audioPath)) return res.status(404).json({ error: 'audio not ready' });
            ctx.streamFileWithRange(req, res, audioPath, 'audio/mpeg');
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    app.get('/api/v1/scene/:bookId/:chapterId/:sceneId/video', async (req, res) => {
        try {
            const { bookId, chapterId, sceneId } = req.params;
            const buildId = ctx.getEffectiveBuildId(bookId, req.query.build_id, ctx.log);
            const dir = ctx.buildDir(buildId);
            if (!fs.existsSync(dir)) return res.status(404).json({ error: 'build directory not found' });
            const filePath = ctx.resolveSceneVideoFile(dir, bookId, chapterId, sceneId);
            if (!filePath) return res.status(404).json({ error: 'video not ready' });
            ctx.streamFileWithRange(req, res, filePath, 'video/mp4');
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    app.get('/api/v1/scene/:bookId/:chapterId/:sceneId/image', async (req, res) => {
        try {
            const { bookId, chapterId, sceneId } = req.params;
            let filePath = null;
            if (chapterId === PAGES_CHAPTER) {
                const buildId = ctx.getEffectiveBuildId(bookId, req.query.build_id, ctx.log);
                filePath = path.join(ctx.buildDir(buildId), naming.pageImageName(bookId, sceneId));
                // 0.5.0 (VBOOK_FORMAT_V5 §6.5): an overlay page — its background with the text laid
                // over it (the host's readiness answer: `overlay.render()` draws the composite once)
                const view = ctx.readinessOf ? await ctx.readinessOf(bookId) : null;
                const img = view ? await view.get(chapterId, sceneId, 'image') : null;
                if (img && img.overlay && img.overlay.background === filePath) {
                    try {
                        filePath = await img.overlay.render();
                    } catch (err) {
                        if (ctx.log) ctx.log(`[PLAYER] page ${sceneId}: the text could not be laid over (${err.message}) — the background is served`);
                    }
                }
            } else {
                // a scene has one picture per unit: the scene picture is the one of
                // its first unit (JSON order) that has a file — exact names from the
                // readiness answer, never a prefix scan of the build folder
                const view = await ctx.readinessOf(bookId);
                const img = view ? await view.get(chapterId, sceneId, 'image') : null;
                filePath = img && img.file ? img.file : null;
            }
            if (!filePath || !fs.existsSync(filePath)) return res.status(404).json({ error: 'image not found' });
            ctx.streamFileWithRange(req, res, filePath, 'image/png');
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });
};
