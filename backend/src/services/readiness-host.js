// ======================================================
// Readiness wiring of the host (VBook 5 step 4c, решение 20)
// ======================================================
// THE readiness (services/readiness) over the host's real legs: the planning
// ports of orchestration v2 (own instances: planning is read only) for the
// hash of the current content, scene_assets through its repository, the disk,
// ffprobe. One place for the composition root and the integration tests.
'use strict';

const { createReadiness } = require('./readiness');

/**
 * @param {object} o
 * @param {object}   o.book            the book module (loadBook + projections)
 * @param {Function} o.voiceRefs       () → voice references (orchestration v2 host)
 * @param {object}   [o.imageRefs]    image references of the orchestration v2 host (image_profile=reference)
 * @param {Function} [o.imageProfile] (bookId) → image profile; default services/layer-config
 * @param {Function} o.getPool         () → pg pool (video planner reads)
 * @param {string|Function} o.outputDir
 * @param {Function} [o.log]
 */
function createHostReadiness(o) {
    const { createAudioPorts } = require('../orchestration-v2/audio-ports');
    const { createImagePorts } = require('../orchestration-v2/image-ports');
    const { createVideoPorts } = require('../orchestration-v2/video-ports');
    const sceneAssetsRepo = require('../storage/postgres/repositories/scene-assets-repo');
    const quiet = () => {};
    // IMAGE_REFERENCES §2 (Р1 изменено 18.12.2026): the actual path, the same answer as the planner's
    const imageProfile = o.imageProfile || ((bookId) => require('../image/image-path').hostImagePath().imagePath(bookId));
    const imagePorts = createImagePorts({ log: quiet, deps: { book: o.book, imageRefs: o.imageRefs || null, imageProfile } });
    return createReadiness({
        book: o.book,
        audioPorts: createAudioPorts({ log: quiet, deps: { book: o.book, voiceRefs: o.voiceRefs } }),
        imagePorts,
        imageProfile,
        videoPorts: createVideoPorts({ log: quiet, deps: { book: o.book, imagePorts } }),
        loadAssets: (bookId, buildId) => sceneAssetsRepo.listLayerAssetsOfBuild(bookId, buildId),
        db: () => o.getPool(),
        outputDir: o.outputDir,
        artifactNaming: require('@animastor/generation').artifactNaming,
        segments: require('../audio/segments'),
        marker: require('../audio/placeholder-marker'),   // legacy silent files (решение 23)
        probe: require('../audio/ffmpeg').probeDuration,
        pageHold: (page) => require('./book-timeline').pageHoldSeconds(page),
        estimate: (bookId, ch, sc) => require('./text-duration').estimateDurationFromSceneText(bookId, ch, sc),
        log: o.log || quiet,
    });
}

module.exports = { createHostReadiness };
