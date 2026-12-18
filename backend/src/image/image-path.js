// ======================================================
// image/image-path — how the frames of a book are drawn now (IMAGE_REFERENCES §2, Р1 изменено 18.12.2026)
// ======================================================
// Every book is drawn by references (Edit-2511) — the profile switch is gone. The one
// exception: no registered worker that can take the book's image jobs has ever reported
// the install profile image/qwen-image-edit (workers.capabilities.profiles_seen, worker
// 3.1.0). Then the frames are drawn by the text with the old workflow (img-qwen-image) and
// the reason is `no_reference_worker`. An offline worker that once reported the profile
// counts: the jobs wait for it, as any job waits for its worker.
//
//   imagePath(bookId) → { image_profile: 'reference' | 'passport',
//                         image_reference_mode: 'quality' | 'draft',
//                         reason: null | 'no_reference_worker' }
//
// The lane is the one a new command of the book would get (laneFor of the book's
// workspace, the same lookups as the orchestration core). Cached for a few seconds:
// readiness asks on every page load.

'use strict';

const REFERENCE_PROFILE = 'image/qwen-image-edit';
const NO_REFERENCE_WORKER = 'no_reference_worker';
const CACHE_MS = 10_000;

/**
 * @param {object} d
 * @param {(bookId:string) => Promise<string>} d.mode           image_reference_mode of the book (layer config)
 * @param {(bookId:string) => Promise<string|null>} d.workspaceOf
 * @param {(workspaceId:string|null, type:string) => Promise<object>} d.laneFor
 * @param {(lane:object, type:string, profile:string, o:object) => Promise<boolean>} d.hasProfileWorker
 * @param {() => boolean} [d.shareEnabled]
 * @param {number} [d.cacheMs]
 */
function createImagePath(d) {
    const cache = new Map();
    const cacheMs = d.cacheMs !== undefined ? d.cacheMs : CACHE_MS;

    async function hasReferenceWorker(bookId) {
        const workspaceId = await d.workspaceOf(bookId);
        const lane = await d.laneFor(workspaceId || null, 'image');
        return d.hasProfileWorker(lane, 'image', REFERENCE_PROFILE, { shareEnabled: d.shareEnabled ? d.shareEnabled() === true : false });
    }

    async function imagePath(bookId) {
        const mode = (await d.mode(bookId)) || 'quality';
        const hit = cache.get(bookId);
        let has;
        if (hit && Date.now() - hit.at < cacheMs) has = hit.has;
        else {
            has = await hasReferenceWorker(bookId);
            cache.set(bookId, { has, at: Date.now() });
            if (cache.size > 5000) cache.delete(cache.keys().next().value);
        }
        return has
            ? { image_profile: 'reference', image_reference_mode: mode, reason: null }
            : { image_profile: 'passport', image_reference_mode: mode, reason: NO_REFERENCE_WORKER };
    }

    return { imagePath, clear: () => cache.clear() };
}

/** The host wiring: layer config, the book's workspace, the core lanes, workers.capabilities. */
function defaultImagePath() {
    const layerConfig = require('../services/layer-config');
    const lanes = require('../runtime/worker-lanes');
    const workerRepo = require('../storage/postgres/repositories/worker-repo');
    const bookRepo = require('../storage/postgres/repositories/book-repo');
    const config = require('../config/runtime-config');
    let laneFor = null;
    return createImagePath({
        mode: async (bookId) => (await layerConfig.getImageProfile(bookId)).image_reference_mode,
        workspaceOf: (bookId) => bookRepo.getWorkspaceId(bookId),
        laneFor: (ws, type) => {
            if (!laneFactory) throw new Error('image-path: the lanes of the core are not configured (orchestration-v2 host)');
            if (!laneFor) {
                laneFor = laneFactory({
                    hasActivePrivateWorker: (w, t) => lanes.workspaceHasPrivateWorker(w, t),
                    grantPolicyLane: (w, t) => lanes.workspaceGrantPolicyLane(w, t),
                });
            }
            return laneFor(ws, type);
        },
        hasProfileWorker: (lane, type, profile, o) => workerRepo.hasProfileWorkerForLane(lane, type, profile, o),
        shareEnabled: () => (typeof config.shareFeaturesEnabled === 'function' ? config.shareFeaturesEnabled() : false),
    });
}

let shared = null;
let laneFactory = null;
/**
 * The core's `gen.defaults.makeLaneFor`, given by the orchestration-v2 host when it is created
 * (the package is consumed only there, PM-G9; no import back into orchestration-v2, P7-T7).
 */
function configureLanes(makeLaneFor) { laneFactory = typeof makeLaneFor === 'function' ? makeLaneFor : null; }
/** One instance per process (its cache is shared by the planner, readiness and the routes). */
function hostImagePath() {
    if (!shared) shared = defaultImagePath();
    return shared;
}

module.exports = { createImagePath, hostImagePath, configureLanes, REFERENCE_PROFILE, NO_REFERENCE_WORKER };
