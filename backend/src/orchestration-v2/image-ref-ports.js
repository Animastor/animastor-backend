// ======================================================
// orchestration-v2/image-ref-ports — host ports for kind image_reference
// ======================================================
// IMAGE_REFERENCES.md stage 1. An image_reference command (explicit user click on
// the hero card) plans portrait candidates of one (hero, look):
//   first plan         → m-<series>-1 (img-qwen-image-portrait: Qwen-Image 2512 txt2img
//                         + SaveImageAnimastorReference — PNG + face check in tEXt)
//   core series stage  → after m-<series>-1 is accepted (or failed for good) the core
//                         calls planUnits again with ctx.afterRef/afterUnit; the plan gives
//                         m-<series>-2 only when the first is not approved (Р14)
// artifactPath     → build_<id>/refs/images/<hero>/<look>.<candidate>.png
// onArtifactPlaced → canonical PNG (text chunks cut), sha256, verdict (policy 1 from
//                    the node's `check`), candidate metadata JSON. Never pins: a manual
//                    series is pinned by a person (auto pin — stage 3).

'use strict';

const path = require('path');

function createImageRefPorts(opts = {}) {
    const d = opts.deps || {};
    const book = d.book || (() => { throw new Error('image-ref-ports: deps.book is required'); })();
    const imageRefs = d.imageRefs || (() => { throw new Error('image-ref-ports: deps.imageRefs is required'); })();
    const provider = d.provider || require('@animastor/generation').comfyuiProvider;
    const log = opts.log || ((m) => console.log(m));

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

    async function onArtifactPlaced(job, finalPath) {
        if (path.resolve(finalPath) !== path.resolve(artifactPath(job))) throw new Error('image_reference placed at an unexpected path');
        imageRefs.onCandidatePlaced(job, finalPath);
    }

    return { planUnits, buildPayload, artifactPath, inputFiles: () => [], onArtifactPlaced };
}

module.exports = { createImageRefPorts };
