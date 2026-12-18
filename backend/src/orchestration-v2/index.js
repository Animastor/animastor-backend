// ======================================================
// orchestration-v2 — composition of the gen core into the backend host
// ======================================================
// ADR animastor-docs architecture/ORCHESTRATION_V2.md (этап 1: аудио; этап 2a:
// изображения IU; этап 3: видео — video_group + video_merge; этап 4 — все книги).
//
// Ports are routed by job kind EXPLICITLY (PORT_OF_KIND); an unknown kind is a
// deterministic error, never the audio port. Video needs core >= 1.3.0 (ctx.db
// for the planner, input files, merge_parts); an older core → the video layer is
// refused (409 v2_video_unavailable), audio / image unaffected.
//
// Image layer (2a) is fail-closed: it is refused (409 at the command) when the
// gen core lacks the 1.1.0 PNG check. (The IU_IMAGE_VERSIONED refusal is gone
// with the versioned pointer layer — 2026-11-28, этап 4.)
//
// Master flag ORCH_V2_ENABLED (unset / not 1|true = OFF): nothing of v2 runs —
// no migration, no sweeper, no local runner, the /internal/gen/* routes answer
// 503 and v2 books refuse generation commands (409 orch_v2_disabled).
// ON: requires ORCH_V2_UPLOAD_SECRET (>= 32 bytes) and the ffmpeg binary
// (silence check + merge); missing either → logged, v2 stays OFF.
//
// Since 2026-11-28 (этап 4) every book is on v2: there is no legacy/v2 split
// predicate any more (book-flag removed).

'use strict';

const { spawnSync } = require('child_process');
const { createAudioPorts } = require('./audio-ports');
const { createImagePorts } = require('./image-ports');
const { createVideoPorts } = require('./video-ports');
const { createVoicePorts } = require('./voice-ports');
const { createVoiceReferences } = require('../audio/voice-references');
const { createImageRefPorts } = require('./image-ref-ports');
const { createImageReferences } = require('../image/image-references');

/** job kind → the host port family that owns it (ADR §5). */
const PORT_OF_KIND = Object.freeze({
    audio_chunk: 'audio', audio_merge: 'audio',
    iu_image: 'image',
    video_group: 'video', video_merge: 'video',
    voice_reference: 'voice',        // 1.4.0 — VOICE_REFERENCES.md
    image_reference: 'imageRef',     // core 2.2.0 — IMAGE_REFERENCES.md stage 1
});
function unknownKind(kind) {
    return Object.assign(new Error(`orchestration v2: unknown job kind ${JSON.stringify(kind)}`), { error_class: 'deterministic' });
}
const { createProgressAdapter } = require('./progress-adapter');
const { createProgressHub } = require('./progress-hub');

/**
 * VBook 5 step 4c (§4): the duration the acceptance writes into
 * scene_assets.duration_sec for a merged scene audio is the EXACT length of the
 * accepted file (ffprobe), not the core's MP3 frame count (frames × 1152 /
 * rate — it counts the encoder padding: +0.024 s on the recon's book). The
 * core validator still decides ok / silence; only durationSec is replaced, and
 * only for audio_merge (the scene file the player plays). ffprobe unavailable
 * (0) → the core's value stays.
 */
function exactAudioDuration(validate, probe, log = () => {}) {
    return async function validateResult(job, tmpPath) {
        const v = await validate(job, tmpPath);
        if (!v || v.ok !== true || !job || job.kind !== 'audio_merge') return v;
        let exact = 0;
        try { exact = Number(await probe(tmpPath)) || 0; } catch (_) { exact = 0; }
        if (exact > 0) {
            if (Number.isFinite(v.durationSec) && Math.abs(exact - v.durationSec) > 0.0005) {
                log(`[ORCH-V2] ${job.chapter_id}/${job.scene_id}: duration ${exact.toFixed(3)} s (ffprobe; frame count ${Number(v.durationSec).toFixed(3)} s)`);
            }
            return { ...v, durationSec: exact };
        }
        return v;
    };
}

function flagOn(v) { return v === '1' || v === 'true' || v === 'yes'; }

function hasFfmpeg(bin = 'ffmpeg') {
    try { return spawnSync(bin, ['-version'], { stdio: 'ignore', timeout: 10_000 }).status === 0; } catch (_) { return false; }
}

/**
 * @param {object} o
 * @param {object} o.env             process.env
 * @param {Function} o.getPool       () => pg Pool (storage/postgres/database.getPool)
 * @param {object} o.redis
 * @param {object} o.layerConfig     services/layer-config (get(bookId), PG)
 * @param {object} o.gpuDispatcher   runtime/gpu-dispatcher (lane lookups) — injected, never required here
 * @param {object} o.book            vbook-runtime facade (loadBook / collectScenes) — injected
 * @param {boolean} [o.listen]     false → no LISTEN gen_progress (tests drive hub.onNotify)
 * @param {number[]} [o.listenDelaysMs] re-LISTEN pauses after a lost connection (tests; core default 1→2→5→10→30 s)
 * @param {string} o.outputDir
 * @param {Function} [o.heroStore] (bookId) → hero store {update(heroId, mutate)} — pins an auto voice / image reference
 * @param {Function} [o.onProgress] (evt {book_id, command_id}) — every NOTIFY gen_progress, next to the hub
 * @param {Function} [o.log]
 * @param {object} [o.gen]           @animastor/orchestration .gen (test override)
 * @param {object} [o.portOverrides] (tests)
 */
function createOrchV2Host(o) {
    // IMAGE_REFERENCES.md §2 (Р1 изменено 18.12.2026): the actual path of the book (reference, or by
    // text without a reference worker) chooses the planner and is what layer-config answers
    const imagePathMod = require('../image/image-path');
    imagePathMod.configureLanes((ports) => (o.gen || require('@animastor/orchestration').gen).defaults.makeLaneFor(ports));
    const imagePathOf = (bookId) => (typeof o.imagePath === 'function' ? o.imagePath : imagePathMod.hostImagePath().imagePath)(bookId);
    const env = o.env || process.env;
    const log = o.log || ((m) => console.log(m));
    const state = { enabled: false, reason: 'not_started', orch: null, listener: null, started: false };
    // VOICE_REFERENCES.md: the voice-reference store of the content folder (OUTPUT_DIR/build_<id>/voices)
    state.voiceRefs = o.outputDir ? createVoiceReferences({ outputDir: o.outputDir, log }) : null;
    // IMAGE_REFERENCES.md: portrait references of hero looks (OUTPUT_DIR/build_<id>/refs/images)
    state.imageRefs = o.outputDir ? createImageReferences({ outputDir: o.outputDir, log }) : null;

    const requested = flagOn(String(env.ORCH_V2_ENABLED || '').toLowerCase());
    const secret = env.ORCH_V2_UPLOAD_SECRET || '';
    if (!requested) state.reason = 'ORCH_V2_ENABLED is off';
    else if (Buffer.byteLength(secret) < 32) state.reason = 'ORCH_V2_UPLOAD_SECRET missing or shorter than 32 bytes';
    else if (!(o.hasFfmpeg || hasFfmpeg)()) state.reason = 'ffmpeg binary not found (silence check / merge)';
    else state.reason = null;

    const publicBaseUrl = String(env.ORCH_V2_PUBLIC_URL || 'https://animastor.org').replace(/\/+$/, '');
    const maxUploadBytes = Number(env.ORCH_V2_MAX_UPLOAD_BYTES) > 0 ? Number(env.ORCH_V2_MAX_UPLOAD_BYTES) : 512 * 1024 * 1024;

    async function start() {
        if (state.started) return state;
        state.started = true;
        if (state.reason) {
            log(`[ORCH-V2] disabled: ${state.reason}`);
            return state;
        }
        const gen = o.gen || require('@animastor/orchestration').gen;
        const pool = o.getPool();
        await gen.migrate(pool);
        const voiceRefs = (o.portOverrides && o.portOverrides.voiceRefs) || state.voiceRefs;
        const audio = createAudioPorts({ log, deps: { book: o.book, voiceRefs, ...((o.portOverrides && o.portOverrides.audioDeps) || {}) } });
        // AUTO_VOICE_REFERENCE.md: an auto candidate is pinned in its acceptance through the hero store
        const voice = createVoicePorts({ log, deps: { book: o.book, voiceRefs, outputDir: o.outputDir, heroStore: o.heroStore || null, ...((o.portOverrides && o.portOverrides.voiceDeps) || {}) } });
        const imageRefs = (o.portOverrides && o.portOverrides.imageRefs) || state.imageRefs;
        const imageProfile = { imageProfile: (bookId) => imagePathOf(bookId) };
        const image = createImagePorts({ log, deps: { book: o.book, imageRefs, ...imageProfile, ...((o.portOverrides && o.portOverrides.imageDeps) || {}) } });
        const video = createVideoPorts({ log, deps: { book: o.book, imagePorts: image, ...((o.portOverrides && o.portOverrides.videoDeps) || {}) } });
        state.coreHasPngCheck = !!(gen.media && typeof gen.media.inspectPng === 'function');
        const imageRef = createImageRefPorts({ log, deps: { book: o.book, imageRefs, heroStore: o.heroStore || null, ...((o.portOverrides && o.portOverrides.imageRefDeps) || {}) } });
        const families = { audio, image, video, voice, imageRef };
        const byKind = (kind) => {
            const f = PORT_OF_KIND[kind];
            if (!f) throw unknownKind(kind);
            return families[f];
        };
        const dispatcher = o.gpuDispatcher;           // injected by the composition root (provider-seam guard)
        if (!dispatcher) throw new Error('orchestration v2: gpuDispatcher (lane lookups) is not injected');
        const numEnv = (name, dflt) => (env[name] !== undefined && env[name] !== '' && Number.isFinite(Number(env[name])) ? Number(env[name]) : dflt);
        const ports = {
            planUnits: async (bookRef, scope, layer, planCtx) => {
                // 1.4.0: a voice_reference command plans voice candidates only
                if (planCtx && planCtx.kind === 'voice_reference') return voice.planUnits(bookRef, scope, layer);
                // core 2.2.0: an image_reference command plans portrait candidates only (also the series stage)
                if (planCtx && planCtx.kind === 'image_reference') return imageRef.planUnits(bookRef, scope, layer, planCtx);
                if (layer === 'audio') return audio.planUnits(bookRef, scope, layer, planCtx);   // ctx.db / afterVoice (core ≥ 2.1.0)
                if (layer === 'image') {
                    const why = imageUnsupportedReason();
                    if (why) throw Object.assign(new Error(`image layer unavailable: ${why}`), { status: 409, code: 'v2_image_unavailable' });
                    return image.planUnits(bookRef, scope, layer, planCtx);      // ctx.db / afterRef / force (core ≥ 2.3.0)
                }
                if (layer === 'video') {
                    const why = videoUnsupportedReason();
                    if (why) throw Object.assign(new Error(`video layer unavailable: ${why}`), { status: 409, code: 'v2_video_unavailable' });
                    return video.planUnits(bookRef, scope, layer, planCtx);
                }
                throw Object.assign(new Error(`orchestration v2: unknown layer ${JSON.stringify(layer)}`), { status: 400, code: 'bad_request' });
            },
            // core 2.1.1: scenes of a scope that need the layer (sweeper safety net skipped_voice_wait_lost)
            // core 2.3.0: the same net for frames that wait for an image reference
            scopeScenes: async (bookRef, scope, layer) => (layer === 'audio' ? audio.scopeScenes(bookRef, scope, layer)
                : layer === 'image' ? image.scopeScenes(bookRef, scope) : []),
            buildPayload: (job) => byKind(job.kind).buildPayload(job),
            artifactPath: (job) => byKind(job.kind).artifactPath(job),
            runLocal: (job) => {
                const f = byKind(job.kind);
                if (typeof f.runLocal !== 'function') throw unknownKind(job.kind);
                return f.runLocal(job);
            },
            onArtifactPlaced: (job, finalPath, ctx) => byKind(job.kind).onArtifactPlaced(job, finalPath, ctx),
            onJobFailed: async (job, ctx) => { const f = byKind(job.kind); if (f.onJobFailed) await f.onJobFailed(job, ctx); },
            inputFiles: (job) => byKind(job.kind).inputFiles ? byKind(job.kind).inputFiles(job) : [],
            validateResult: exactAudioDuration(gen.defaults.createDefaultValidateResult({
                rmsThresholdDbfs: numEnv('ORCH_V2_SILENCE_DBFS', gen.media.DEFAULT_RMS_THRESHOLD_DBFS),
                minLumaStddev: numEnv('ORCH_V2_MIN_LUMA_STDDEV', gen.media.DEFAULT_MIN_LUMA_STDDEV),
            }), (o.portOverrides && o.portOverrides.probeDuration) || require('../audio/ffmpeg').probeDuration, log),
            laneFor: gen.defaults.makeLaneFor({
                hasActivePrivateWorker: (ws, type) => dispatcher.workspaceHasPrivateWorker(ws, type),
                grantPolicyLane: (ws, type) => dispatcher.workspaceGrantPolicyLane(ws, type),
            }),
            timeoutFor: gen.defaults.timeoutFor,
            retryPolicy: gen.defaults.retryPolicy,
            isLayerEnabled: async (bookId, layer) => {
                const cfg = await o.layerConfig.get(bookId);
                return cfg[`${layer}_enabled`] !== false;
            },
            ...((o.portOverrides && o.portOverrides.ports) || {}),
        };
        state.coreHasVideo = gen.MIGRATIONS.some((m) => m.id === '004-command-skips');
        state.audio = audio;
        state.image = image;
        state.orch = gen.createOrchestration({
            pool, ports, uploadSecret: secret, outputDir: o.outputDir, sharedLimit: null,
            maxUploadBytes, logger: console,
        });
        state.progress = createProgressAdapter({ orch: state.orch, book: o.book, readiness: o.readiness || null, db: () => o.getPool(), log });
        // ADR §4.3 / §9 (2026-11-27): progress goes ONLY through PG NOTIFY. One
        // LISTEN gen_progress per process; the hub fans events out to the SSE
        // clients of the book in process (/generate/stream, /progress-stream).
        // No Redis pub/sub on this path.
        state.hub = createProgressHub({
            aggregate: (bookId) => state.progress.aggregate(bookId),
            legacyEvents: (evt, publish) => state.progress.onNotify(evt, publish),
            coalesceMs: Number(env.ORCH_V2_PROGRESS_COALESCE_MS) >= 0 && env.ORCH_V2_PROGRESS_COALESCE_MS !== undefined && env.ORCH_V2_PROGRESS_COALESCE_MS !== ''
                ? Number(env.ORCH_V2_PROGRESS_COALESCE_MS) : undefined,
        });
        if (o.listen !== false) {
            // @animastor/orchestration >= 1.4.3: the listener survives a lost PG
            // connection (re-LISTEN with 1→2→5→10→30 s pauses); one log line per
            // drop and one per recovery; on recovery every subscriber gets the
            // current state (NOTIFYs sent while it was down are not lost for the UI).
            // An older core ignores the second argument (no reconnect).
            state.listener = await state.orch.listenProgress((evt) => {
                state.hub.onNotify(evt);
                if (typeof o.onProgress === 'function') o.onProgress(evt);
            }, {
                onDisconnect: (err) => console.warn(`[ORCH-V2] progress LISTEN lost: ${(err && err.message) || 'connection ended'} — reconnecting`),
                onReconnect: () => {
                    const n = state.hub.resync();
                    console.log(`[ORCH-V2] progress LISTEN restored — fresh progress sent for ${n} book(s)`);
                },
                ...(o.listenDelaysMs ? { delaysMs: o.listenDelaysMs } : {}),
            });
        }
        if (o.timers !== false) {
            state.orch.startSweeper(Number(env.ORCH_V2_SWEEP_MS) > 0 ? Number(env.ORCH_V2_SWEEP_MS) : 10_000);
            state.orch.startLocalRunner(2_000);
        }
        state.enabled = true;
        log(`[ORCH-V2] enabled: migration applied, sweeper + local runner started (upload base ${publicBaseUrl})`);
        return state;
    }

    /** null when v2 may run the image layer, otherwise the reason (fail-closed). */
    function imageUnsupportedReason() {
        if (!state.enabled && state.reason) return state.reason;
        if (state.coreHasPngCheck === false) return '@animastor/orchestration < 1.1.0 (no PNG check)';
        return null;
    }

    /** null when v2 may run the video layer, otherwise the reason (fail-closed). */
    function videoUnsupportedReason() {
        if (!state.enabled && state.reason) return state.reason;
        if (state.coreHasVideo === false) return '@animastor/orchestration < 1.3.0 (no video stage)';
        return null;
    }

    async function stop() {
        if (state.orch) state.orch.stop();
        if (state.hub) state.hub.stop();
        if (state.listener) { try { await state.listener.close(); } catch (_) { /* pool closing */ } state.listener = null; }
    }

    return {
        start,
        stop,
        isEnabled: () => state.enabled,
        disabledReason: () => state.reason,
        imageUnsupportedReason,
        videoUnsupportedReason,
        imagePath: imagePathOf,
        orch: () => state.orch,
        voiceRefs: () => state.voiceRefs,
        imageRefs: () => state.imageRefs,
        /** AUTO_VOICE_REFERENCE.md §7: scenes of a voice whose ready audio is not of the current content */
        staleAudioScenes: (bookId, voiceId) => {
            if (!state.audio) throw Object.assign(new Error('orchestration v2 is disabled'), { status: 503, code: 'orch_v2_disabled' });
            return state.audio.staleScenes(o.getPool(), bookId, voiceId);
        },
        /** IMAGE_REFERENCES.md §2.3, §6.4: accepted frames that are not of the current plan (o: {profile, hero, look}) */
        affectedImages: (bookId, opts) => {
            if (!state.image) throw Object.assign(new Error('orchestration v2 is disabled'), { status: 503, code: 'orch_v2_disabled' });
            return state.image.affected(o.getPool(), bookId, opts);
        },
        progress: () => state.progress,
        progressHub: () => state.hub || null,
        /** the LISTEN handle (connected(), pid() with core >= 1.4.3) — diagnostics / tests */
        progressListener: () => state.listener || null,
        /** {book_id, force, status} of a command (null: unknown) — /generate/stop {command_id} never stops another book's command. */
        commandRow: async (commandId) => {
            const r = await o.getPool().query('SELECT book_id, force, status FROM gen_commands WHERE command_id = $1', [commandId]);
            return r.rows[0] || null;
        },
        uploadUrl: (jobId, attempt) => `${publicBaseUrl}/internal/gen/jobs/${jobId}/result?attempt=${attempt}`,
        errorUrl: (jobId, attempt) => `${publicBaseUrl}/internal/gen/jobs/${jobId}/error?attempt=${attempt}`,
        inputUrl: (jobId, attempt, name) => `${publicBaseUrl}/internal/gen/jobs/${jobId}/input/${encodeURIComponent(name)}?attempt=${attempt}`,
        maxUploadBytes,
    };
}

module.exports = { createOrchV2Host, hasFfmpeg, PORT_OF_KIND, exactAudioDuration };
