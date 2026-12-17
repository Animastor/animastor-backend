// ======================================================
// gen/util — shared helpers of the v2 orchestration core
// ======================================================
// No I/O except through the pg pool handed in by the host. No requires of
// src/legacy, Redis, Express or ComfyUI (ADR ORCHESTRATION_V2 §5).

'use strict';

const crypto = require('crypto');

/** Error with an HTTP-ish status and a stable machine code. */
class GenError extends Error {
    constructor(code, status, message, extra) {
        super(message || code);
        this.name = 'GenError';
        this.code = code;
        this.status = status;
        if (extra) Object.assign(this, extra);
    }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function isUuid(v) { return typeof v === 'string' && UUID_RE.test(v); }

function requireUuid(v, name) {
    if (!isUuid(v)) throw new GenError('bad_request', 400, `${name} must be a UUID`);
    return v;
}

function requireText(v, name, max = 256) {
    if (typeof v !== 'string' || v.length === 0 || v.length > max) {
        throw new GenError('bad_request', 400, `${name} must be a non-empty string (<= ${max})`);
    }
    return v;
}

/**
 * Run fn(client) inside BEGIN/COMMIT on a dedicated pooled client.
 * Rolls back on throw. The client is always released.
 */
async function withTx(pool, fn) {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const out = await fn(client);
        await client.query('COMMIT');
        return out;
    } catch (err) {
        try { await client.query('ROLLBACK'); } catch (_) { /* connection gone */ }
        throw err;
    } finally {
        client.release();
    }
}

// ── kinds / executors / layers ───────────────────────────────────────────
// voice_reference (1.4.0, VOICE_REFERENCES.md): one candidate of a character's
// voice reference (or the normalisation of an uploaded file) on the audio worker.
// Layer 'audio' (the worker type), but NOT a scene asset — acceptance never
// writes scene_assets for it and it has no stage transition.
// image_reference (2.2.0, IMAGE_REFERENCES.md §5): one portrait candidate of a
// (hero, look) on the image worker — txt2img + the code face check of the output
// node. Layer 'image' (the worker type), NOT a scene asset, like voice_reference.
const KINDS = Object.freeze(['audio_chunk', 'iu_image', 'video_group', 'audio_merge', 'video_merge', 'voice_reference', 'image_reference']);
const EXECUTOR_OF_KIND = Object.freeze({
    audio_chunk: 'gpu:audio',
    voice_reference: 'gpu:audio',
    iu_image: 'gpu:image',
    image_reference: 'gpu:image',
    video_group: 'gpu:video',
    audio_merge: 'local',
    video_merge: 'local',
});
const LAYER_OF_KIND = Object.freeze({
    audio_chunk: 'audio',
    audio_merge: 'audio',
    voice_reference: 'audio',
    iu_image: 'image',
    image_reference: 'image',
    video_group: 'video',
    video_merge: 'video',
});
/** Kinds a command may create directly (first stage, ADR §6.1 п.5 / §6.3). */
const FIRST_STAGE_KINDS = Object.freeze(['audio_chunk', 'iu_image', 'video_group', 'voice_reference', 'image_reference']);
/** Commands that create reference jobs only (no book layer, no layer-config). */
const REFERENCE_COMMAND_KINDS = Object.freeze({ voice_reference: 'audio', image_reference: 'image' });
/**
 * 2.1.0 — auto voice reference (animastor-docs AUTO_VOICE_REFERENCE.md): an
 * audio command whose scope lacks a voice reference plans voice_reference
 * units with unit_key `auto-…` itself (host grammar after the prefix). The
 * finished auto job (accepted, or failed for good) re-plans the audio of the
 * commands waiting for it — the stage transition `voice`.
 */
const AUTO_VOICE_PREFIX = 'auto-';
function isAutoVoiceUnit(u) {
    return !!u && u.kind === 'voice_reference' && typeof u.unit_key === 'string' && u.unit_key.startsWith(AUTO_VOICE_PREFIX);
}
/**
 * 2.1.1 — one transaction at a time per auto voice of a book: the acceptance / final
 * failure of its auto job and a command joining that job. Lock order everywhere:
 * voice (advisory, xact) → commands FOR SHARE → job FOR UPDATE. Then the joining command
 * either is seen by the voice stage (linked before it ran) or sees the job finished
 * (and re-plans itself), never neither.
 */
function voiceLockKey(bookId, voiceId) {
    return `animastor:gen-v2:voice:${JSON.stringify([bookId, voiceId])}`;
}
async function lockVoices(client, bookId, voiceIds) {
    for (const v of [...new Set(voiceIds)].sort()) {
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [voiceLockKey(bookId, v)]);
    }
}

/**
 * 2.3.0 — auto image reference (IMAGE_REFERENCES.md §5, stage 2): an image command whose
 * frames lack a reference plans image_reference units `auto-…` itself; the finished auto job
 * re-plans the images of the commands waiting for it. Same locking as a voice: one
 * transaction at a time per (hero.look) = scene_id of the job.
 */
function isAutoImageRefUnit(u) {
    return !!u && u.kind === 'image_reference' && typeof u.unit_key === 'string' && u.unit_key.startsWith(AUTO_VOICE_PREFIX);
}
async function lockImageRefs(client, bookId, keys) {
    for (const k of [...new Set(keys)].sort()) {
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`animastor:gen-v2:image-ref:${JSON.stringify([bookId, k])}`]);
    }
}
/** The lock of the auto reference job `u` (a voice or an image reference); other jobs take none. */
async function lockAutoRefOf(client, bookId, u) {
    if (isAutoVoiceUnit(u)) await lockVoices(client, bookId, [u.scene_id]);
    else if (isAutoImageRefUnit(u)) await lockImageRefs(client, bookId, [u.scene_id]);
}

/** Kinds that are not scene assets (acceptance skips scene_assets). */
const NON_SCENE_KINDS = Object.freeze(['voice_reference', 'image_reference']);
const LAYERS = Object.freeze(['audio', 'image', 'video']);
const WORKER_TYPES = LAYERS;
const LIVE = Object.freeze(['queued', 'running']);

// ── upload token (ADR §7: HMAC of job_id, attempt, exp) ──────────────────
function sign(secret, jobId, attempt, exp) {
    return crypto.createHmac('sha256', secret)
        .update(`gen-upload:v1:${jobId}:${attempt}:${exp}`)
        .digest('base64url');
}

function issueUploadToken(secret, jobId, attempt, exp) {
    return `v1.${exp}.${sign(secret, jobId, attempt, exp)}`;
}

/** @returns {boolean} true when the token is a valid, unexpired one for (jobId, attempt). */
function verifyUploadToken(secret, token, jobId, attempt, nowMs = Date.now()) {
    if (typeof token !== 'string') return false;
    const parts = token.split('.');
    if (parts.length !== 3 || parts[0] !== 'v1') return false;
    const exp = Number(parts[1]);
    if (!Number.isSafeInteger(exp) || exp < nowMs) return false;
    const expected = Buffer.from(sign(secret, jobId, attempt, exp));
    const got = Buffer.from(parts[2]);
    return expected.length === got.length && crypto.timingSafeEqual(expected, got);
}

// ── NOTIFY (ADR §9: payload book_id, command_id; delivered on COMMIT) ─────
const PROGRESS_CHANNEL = 'gen_progress';
async function notifyProgress(client, bookId, commandId) {
    await client.query('SELECT pg_notify($1, $2)', [PROGRESS_CHANNEL,
        JSON.stringify({ book_id: bookId, command_id: commandId || null })]);
}

/** Link jobs to commands (§4.2a). Idempotent. */
async function linkJobs(client, commandIds, jobIds) {
    if (!commandIds.length || !jobIds.length) return 0;
    const r = await client.query(
        `INSERT INTO gen_command_jobs (command_id, job_id)
         SELECT c, j FROM unnest($1::uuid[]) AS c CROSS JOIN unnest($2::uuid[]) AS j
         ON CONFLICT DO NOTHING`, [commandIds, jobIds]);
    return r.rowCount;
}

module.exports = {
    PROGRESS_CHANNEL,
    notifyProgress,
    linkJobs,
    GenError,
    isUuid,
    requireUuid,
    requireText,
    withTx,
    KINDS,
    EXECUTOR_OF_KIND,
    LAYER_OF_KIND,
    FIRST_STAGE_KINDS,
    REFERENCE_COMMAND_KINDS,
    NON_SCENE_KINDS,
    AUTO_VOICE_PREFIX,
    isAutoVoiceUnit,
    voiceLockKey,
    lockVoices,
    isAutoImageRefUnit,
    lockImageRefs,
    lockAutoRefOf,
    LAYERS,
    WORKER_TYPES,
    LIVE,
    issueUploadToken,
    verifyUploadToken,
};
