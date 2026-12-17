// ======================================================
// orchestration-v2/image-ref-ports — host ports for kind image_reference
// ======================================================
// IMAGE_REFERENCES.md stages 1–2. An image_reference command (explicit user click on
// the hero card) plans candidates of one (hero, look), portrait or the look reference A:
//   first plan         → m-<series>-1 (img-qwen-image-portrait) / m-a<series>-1 (img-qwen-edit-outfit);
//                         both end with SaveImageAnimastorReference — PNG + check in tEXt
//   core series stage  → after m-<series>-1 is accepted (or failed for good) the core
//                         calls planUnits again with ctx.afterRef/afterUnit; the plan gives
//                         m-<series>-2 (always two, Р14)
// Auto candidates (auto-…) are planned by image-ports inside an image command; here they are
// accepted, and after the second one the better of the two is pinned.
// artifactPath     → build_<id>/refs/images/<hero>/<look>.<candidate>.png
// onArtifactPlaced → canonical PNG (text chunks cut), sha256, verdict (policy 1 from
//                    the node's `check`), candidate metadata JSON; A — its waist crop. A manual
//                    series is pinned by a person, an auto one by code.

'use strict';

const path = require('path');
const { AUTO_KEY_RE } = require('../image/image-references');

function createImageRefPorts(opts = {}) {
    const d = opts.deps || {};
    const book = d.book || (() => { throw new Error('image-ref-ports: deps.book is required'); })();
    const imageRefs = d.imageRefs || (() => { throw new Error('image-ref-ports: deps.imageRefs is required'); })();
    const provider = d.provider || require('@animastor/generation').comfyuiProvider;
    const log = opts.log || ((m) => console.log(m));
    const heroStore = typeof d.heroStore === 'function' ? d.heroStore : null;      // pins an auto reference

    async function planUnits(bookRef, scope, _layer, ctx = {}) {
        const loadedBook = book.loadBook(bookRef.bookId);
        if (!loadedBook) throw Object.assign(new Error(`book ${bookRef.bookId} not found`), { status: 404 });
        const units = await imageRefs.planUnits(loadedBook, bookRef.bookId, scope.image || {}, provider, ctx);
        const s = scope.image || {};
        log(`[ORCH-V2] image_reference ${bookRef.bookId} ${s.character_id}.${s.look || 'base'}${ctx.afterUnit ? ` after ${ctx.afterUnit}` : ''}: ${units.map((u) => u.unit_key).join(', ') || 'no candidate'}`);
        return units;
    }

    async function buildPayload(job) {
        if (!job.input || typeof job.input.workflow_json !== 'string') throw Object.assign(new Error('image_reference job without workflow snapshot'), { error_class: 'deterministic' });
        return JSON.parse(job.input.workflow_json);
    }

    function artifactPath(job) {
        const i = job.input || {};
        if (job.scene_id !== `${i.hero_id}.${i.look_id}` || i.candidate_id !== job.unit_key) {
            throw Object.assign(new Error('image_reference job input does not match its unit'), { error_class: 'deterministic' });
        }
        return imageRefs.paths.candidateFile(job.build_id, i.hero_id, i.look_id, job.unit_key, 'png');
    }

    function inputFiles(job) {
        return Array.isArray(job.input && job.input.inputs) ? job.input.inputs : [];
    }

    /** The last auto candidate of a series has ended: pin the best one NOW — the core plans the waiting frames right after. */
    function pinBest(job) {
        const i = job.input || {};
        const choice = imageRefs.autoPinChoice(job.build_id, i.hero_id, i.look_id, job.unit_key);
        if (!AUTO_KEY_RE.test(job.unit_key)) return;
        const tag = `[IMAGE-REF] ${job.book_id}/${job.scene_id}/${job.unit_key}`;
        if (!choice) { log(`${tag}: nothing pinned (the series goes on, or has no usable candidate)`); return; }
        if (!heroStore) { log(`${tag}: NOT pinned — no hero store in this host`); return; }
        const loadedBook = book.loadBook(job.book_id);
        if (!loadedBook) throw new Error(`book ${job.book_id} not found`);
        const r = imageRefs.pinAuto(loadedBook, heroStore(job.book_id), i.hero_id, i.look_id, choice.candidate_id);
        log(r.pinned ? `${tag}: pinned ${choice.candidate_id} (${choice.verdict}) sha=${r.reference.sha256.slice(0, 12)}` : `${tag}: not pinned — ${r.reason}`);
    }

    async function onArtifactPlaced(job, finalPath) {
        if (path.resolve(finalPath) !== path.resolve(artifactPath(job))) throw new Error('image_reference placed at an unexpected path');
        imageRefs.onCandidatePlaced(job, finalPath);
        await imageRefs.makeWaist(job.build_id, job.input.hero_id, job.input.look_id, job.unit_key);
        pinBest(job);
    }

    /** core 2.3.0: the job failed for good — its candidate is failed; a series that ends here still pins its best one. */
    async function onJobFailed(job) {
        const i = job.input || {};
        imageRefs.markCandidateFailed(job.build_id, i.hero_id, i.look_id, job.unit_key, job.error || 'failed', job.error_class || null);
        pinBest(job);
    }

    return { planUnits, buildPayload, artifactPath, inputFiles, onArtifactPlaced, onJobFailed };
}

module.exports = { createImageRefPorts };
