// ======================================================
// orchestration-v2/voice-ports — host ports for kind voice_reference
// ======================================================
// VOICE_REFERENCES.md. A voice_reference command (explicit user click) plans
// one job per candidate:
//   design  — VoiceDesign(timbre[+manner], template phrase, seed) →
//             SaveAudioAnimastorReference (normalise + faster-whisper)
//   upload  — LoadAudio(user sample, delivered as an input file) → the same node
// artifactPath  → build_<id>/voices/<character_id>/<candidate_id>.wav
// onArtifactPlaced → canonical WAV (LIST cut), sha256, verdict (policy 3),
//                  candidate metadata JSON (audio/voice-references.onCandidatePlaced);
//                  an auto candidate (`auto-<series>-<n>`, AUTO_VOICE_REFERENCE.md) is
//                  pinned here through the hero store when it is the one to pin

'use strict';

const path = require('path');
const { AUTO_KEY_RE } = require('../audio/voice-references');

function createVoicePorts(opts = {}) {
    const d = opts.deps || {};
    const book = d.book || (() => { throw new Error('voice-ports: deps.book is required'); })();
    const voiceRefs = d.voiceRefs || (() => { throw new Error('voice-ports: deps.voiceRefs is required'); })();
    const provider = d.provider || require('@animastor/generation').comfyuiProvider;
    const outputDir = d.outputDir || (() => { throw new Error('voice-ports: deps.outputDir is required'); })();
    const log = opts.log || ((m) => console.log(m));
    // (bookId) → hero store; pins an auto reference (AUTO_VOICE_REFERENCE.md); absent → never pinned
    const heroStore = typeof d.heroStore === 'function' ? d.heroStore : null;

    async function planUnits(bookRef, scope) {
        const loadedBook = book.loadBook(bookRef.bookId);
        if (!loadedBook) throw Object.assign(new Error(`book ${bookRef.bookId} not found`), { status: 404 });
        const units = voiceRefs.planCandidates(loadedBook, bookRef.bookId, scope.voice || {}, provider);
        log(`[ORCH-V2] voice_reference ${bookRef.bookId} mode=${(scope.voice || {}).mode}: ${units.length} candidate job(s)`);
        return units;
    }

    async function buildPayload(job) {
        if (!job.input || typeof job.input.workflow_json !== 'string') throw Object.assign(new Error('voice_reference job without workflow snapshot'), { error_class: 'deterministic' });
        return JSON.parse(job.input.workflow_json);
    }

    function artifactPath(job) {
        return voiceRefs.paths.candidateWav(job.build_id, job.scene_id, job.unit_key);
    }

    function inputFiles(job) {
        return voiceRefs.jobInputFiles(job);
    }

    async function onArtifactPlaced(job, finalPath) {
        if (path.resolve(finalPath) !== path.resolve(artifactPath(job))) throw new Error('voice_reference placed at an unexpected path');
        const meta = voiceRefs.onCandidatePlaced(job, finalPath);
        if (!AUTO_KEY_RE.test(job.unit_key)) return;
        // AUTO_VOICE_REFERENCE.md §4: the first approved candidate, or after the last one
        // the best approved / review, is pinned NOW — the voice stage of the core plans the
        // waiting scenes right after this, on the same transaction
        const choice = voiceRefs.autoPinChoice(job.build_id, job.scene_id, job.unit_key);
        const tag = `[VOICE-REF] ${job.book_id}/${job.scene_id}/${job.unit_key}: auto ${meta.verdict || meta.verification}`;
        if (!choice) { log(`${tag} — not pinned${meta.verdict === 'approved' ? '' : ' (the series goes on or ends)'}`); return; }
        if (!heroStore) { log(`${tag} — NOT pinned: no hero store in this host`); return; }
        const loadedBook = book.loadBook(job.book_id);
        if (!loadedBook) throw new Error(`book ${job.book_id} not found`);
        const r = voiceRefs.pinAuto(loadedBook, heroStore(job.book_id), job.scene_id, choice.candidate_id);
        log(r.pinned
            ? `${tag} — pinned ${choice.candidate_id} (${choice.verdict}) sha=${String(r.reference.sha256).slice(0, 12)}`
            : `${tag} — not pinned: ${r.reason}`);
    }

    return { planUnits, buildPayload, artifactPath, inputFiles, onArtifactPlaced, outputDir };
}

module.exports = { createVoicePorts };
