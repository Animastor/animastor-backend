// ======================================================
// PLAYER ROUTES — IU MEDIA (iu-image / preview)
// ======================================================
// The picture of an image unit and its thumbnail.
//
// 0.3.0 (VBook 5 step 4c):
//   - GET /iu-image serves the EXACT file `{prefix}_{iuId}.png` (the name the
//     orchestration v2 image port writes) with ETag / Last-Modified /
//     Cache-Control like the audio and the video; the storyboard hands out
//     its URL with `?v=<sha256 prefix of the accepted picture>`;
//   - the versioned-pointer branch (IU_IMAGE_VERSIONED, gone with the legacy
//     orchestration — its resolver answered null since 2026-11-28) is removed;
//   - the chunk-keyed GET /chunk/:id and /chunk/:id/storyboard are removed
//     with the Redis chunk records (решение 22).
// The preview route may GENERATE a preview via the injected
// image.getOrCreatePreview dep (host image-pipeline internal — documented
// hidden write, audit §4 R3).

const fs = require('fs');
const path = require('path');
const naming = require('./artifact-naming.cjs');

module.exports = function(app, ctx, deps) {
    const { image } = deps;

    app.get('/api/v1/iu-image/:bookId/:chapterId/:sceneId/:iuId', async (req, res) => {
        try {
            const { bookId, chapterId, sceneId, iuId } = req.params;
            const buildId = ctx.getEffectiveBuildId(bookId, req.query.build_id, ctx.log);
            const imagePath = path.join(ctx.buildDir(buildId), naming.iuImageName(bookId, chapterId, sceneId, iuId));
            if (!fs.existsSync(imagePath)) return res.status(404).json({ error: 'IU image not found' });
            ctx.streamFileWithRange(req, res, imagePath, 'image/png');
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    app.get('/api/v1/preview/:bookId/:chapterId/:sceneId/:iuId', async (req, res) => {
        try {
            const { bookId, chapterId, sceneId, iuId } = req.params;
            const buildId = ctx.getEffectiveBuildId(bookId, req.query.build_id, ctx.log);
            const result = await image.getOrCreatePreview(bookId, chapterId, sceneId, iuId, buildId);
            if (!result) return res.status(404).json({ error: 'IU image not found, cannot generate preview' });
            res.setHeader('Content-Type', 'image/png');
            res.setHeader('X-Preview-Created', String(result.created));
            fs.createReadStream(result.path).pipe(res);
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });
};
