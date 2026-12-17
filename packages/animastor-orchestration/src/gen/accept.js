// ======================================================
// gen/accept — result / error acceptance (ADR §7, transitions §6.3)
// ======================================================
// I2: the job status lives only in gen_jobs; scene_assets is written only
//     here (the acceptance transaction).
// I4: a result is accepted only for the CURRENT attempt of a running job;
//     anything else → 409 stale_attempt and the uploaded file is discarded.
// I5: `ready` only after a real result with sha256 has been renamed into place.
//
// Lock order everywhere: gen_commands rows linked to the job (FOR SHARE /
// UPDATE) → gen_jobs row (FOR UPDATE) → scene advisory lock. cancel() takes
// the same order. Stage transitions follow gen_command_jobs (§4.2a, §6.3).

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const {
    GenError, withTx, isUuid, notifyProgress, verifyUploadToken, linkJobs,
    EXECUTOR_OF_KIND, LAYER_OF_KIND, LIVE, NON_SCENE_KINDS, isAutoVoiceUnit, isAutoImageRefUnit, lockAutoRefOf, lockImageRefs, AUTO_VOICE_PREFIX,
} = require('./util');
const { checkLane } = require('./ports');
const { msBetween } = require('./log');
const {
    normalisePlan, readyParts, mergePartsOf, mergeUnitFor, linkSceneLive, liveAutoRefs, refreshSceneParts, recordSkips,
} = require('./stage');

const NOOP_LOG = Object.freeze({ event() {} });
/** Mode of an accepted artifact: world-readable like the legacy outputs (О3; the tmp file is 0640). */
const ARTIFACT_MODE = 0o644;
const dim = (v) => (Number.isInteger(v) && v > 0 ? v : null);

const PART_KINDS = new Set(['audio_chunk', 'iu_image', 'video_group']);
const FINAL_FORMAT = { audio_merge: 'mp3', video_merge: 'mp4' };
const PART_FORMAT = { iu_image: 'png' };

/** input.scene_parts → [{unit_key, part_hash}] (non-empty, string fields) or null. */
function partsManifest(v) {
    if (!Array.isArray(v) || v.length === 0) return null;
    const out = [];
    for (const p of v) {
        if (!p || typeof p.unit_key !== 'string' || !p.unit_key || typeof p.part_hash !== 'string' || !p.part_hash) return null;
        out.push({ unit_key: p.unit_key, part_hash: p.part_hash });
    }
    return out;
}
const DEFAULT_MAX_UPLOAD_BYTES = 2 * 1024 * 1024 * 1024;

function epochS() { return Math.floor(Date.now() / 1000); }

async function unlinkQuiet(p) {
    if (!p) return;
    try { await fs.promises.unlink(p); } catch (_) { /* already gone */ }
}

async function drain(stream) {
    if (!stream || typeof stream.resume !== 'function') return;
    try { stream.resume(); } catch (_) { /* ignore */ }
}

function createAccept({ pool, ports, uploadSecret, maxUploadBytes = DEFAULT_MAX_UPLOAD_BYTES, genLog = NOOP_LOG }) {
    const sceneLockKey = (j) => `animastor:gen-v2:scene:${JSON.stringify([j.book_id, j.chapter_id, j.scene_id])}`;

    // ── shared: a failed attempt → retry with backoff or failed (§7 «Ошибка», §9 пп.1–2)
    async function failAttemptTx(client, job, errorClass, reason) {
        const policy = ports.retryPolicy(job.kind, errorClass, job.attempt, { previousErrorClass: job.error_class || null }) || { retry: false, delay_ms: 0 };
        const retry = policy.retry === true && job.attempt < job.max_attempts;
        const delay = Math.max(0, Number(policy.delay_ms) || 0);
        const r = retry
            ? await client.query(
                `UPDATE gen_jobs SET status = 'queued', not_before = now() + make_interval(secs => $2::numeric / 1000),
                        worker_id = NULL, deadline = NULL, error_class = $3, error = $4
                 WHERE job_id = $1 RETURNING status, not_before`,
                [job.job_id, delay, errorClass, reason])
            : await client.query(
                `UPDATE gen_jobs SET status = 'failed', finished_at = now(), deadline = NULL, error_class = $2, error = $3
                 WHERE job_id = $1 RETURNING status, not_before`,
                [job.job_id, errorClass, reason]);
        if (job.worker_id) {
            await client.query(
                'UPDATE workers SET current_job_id = NULL WHERE worker_id = $1 AND current_job_id = $2',
                [job.worker_id, job.job_id]);
        }
        await notifyProgress(client, job.book_id, job.command_id);
        return { status: r.rows[0].status, not_before: r.rows[0].not_before, retry, delay_ms: retry ? delay : undefined };
    }

    /**
     * Fail the given attempt (one transaction). 409 when it is not the current running attempt.
     * @returns {Promise<{status:number, job_status?:string, retry?:boolean, code?:string}>}
     */
    async function failAttempt(jobId, attempt, errorClass, reason) {
        const cls = typeof errorClass === 'string' && errorClass ? errorClass.slice(0, 64) : 'unknown';
        const why = reason == null ? null : String(reason).slice(0, 2000);
        let job = null;
        let out = null;
        const r = await withTx(pool, async (client) => {
            // 2.1.1: an auto reference job — its voice / image-ref lock first (kind / unit_key / scene never change)
            const ident = (await client.query(
                'SELECT book_id, scene_id, kind, unit_key FROM gen_jobs WHERE job_id = $1', [jobId])).rows[0];
            if (ident) await lockAutoRefOf(client, ident.book_id, ident);
            // lock order of acceptance / cancel: the linked commands first, then the job
            const cmds = (await client.query(
                `SELECT c.* FROM gen_commands c JOIN gen_command_jobs l ON l.command_id = c.command_id
                 WHERE l.job_id = $1 ORDER BY c.created_at, c.command_id FOR SHARE OF c`, [jobId])).rows;
            job = (await client.query('SELECT * FROM gen_jobs WHERE job_id = $1 FOR UPDATE', [jobId])).rows[0];
            if (!job) return { status: 404, code: 'not_found' };
            if (job.status !== 'running' || job.attempt !== attempt) return { status: 409, code: 'stale_attempt' };
            out = await failAttemptTx(client, job, cls, why);
            // 2.1.0: an auto voice reference failed for good — the waiting audio is re-planned
            // now (next candidate, or the scenes skipped with a reason), in this transaction
            // 2.2.0: an image_reference candidate failed for good — its series goes on (next candidate)
            // 2.3.0: the host hears of it first (it may pin the best of the candidates it has)
            if (out.status === 'failed' && ports.onJobFailed) {
                try {
                    await client.query('SAVEPOINT job_failed');
                    await ports.onJobFailed({ ...job, status: 'failed', error_class: cls }, { db: client });
                    await client.query('RELEASE SAVEPOINT job_failed');
                } catch (err) {
                    await client.query('ROLLBACK TO SAVEPOINT job_failed');
                    genLog.event('error', {
                        book_id: job.book_id, job_id: job.job_id, kind: job.kind, unit_key: job.unit_key,
                        code: 'on_job_failed_failed', error: String((err && err.message) || err).slice(0, 300),
                    });
                }
            }
            if (out.status === 'failed' && (isAutoVoiceUnit(job) || job.kind === 'image_reference')) {
                out.stage_jobs_created = await transitions(client, cmds, { ...job, status: 'failed' });
            }
            return { status: 200, job_status: out.status, retry: out.retry };
        });
        // О3, after commit: `error` for every failed attempt, `requeue` when it goes back to the queue
        const ids = job ? {
            book_id: job.book_id, command_id: job.command_id, job_id: job.job_id, kind: job.kind, unit_key: job.unit_key,
            worker_id: job.worker_id,
        } : { job_id: jobId };
        if (r.status !== 200) {
            genLog.event('error', { ...ids, attempt, error_class: cls, code: r.code });
        } else {
            genLog.event('error', {
                ...ids, attempt, max_attempts: job.max_attempts, error_class: cls, job_status: out.status, retry: out.retry,
                run_ms: msBetween(job.claimed_at),
            });
            if (out.retry) genLog.event('requeue', { ...ids, attempt, max_attempts: job.max_attempts, error_class: cls, delay_ms: out.delay_ms });
        }
        return r;
    }

    // ── scene_assets (§4.3: written only by acceptance) ──────────────────────
    async function upsertSceneAsset(client, job, finalPath, sha, bytes, validation) {
        if (NON_SCENE_KINDS.includes(job.kind)) return;   // 1.4.0 / 2.2.0: voice_reference, image_reference are not scene assets
        const assetType = job.layer;
        const build = job.build_id;
        const sceneHash = job.input.scene_hash || null;
        if (PART_KINDS.has(job.kind)) {
            // a part (chunk / IU / group) is recorded, the scene asset is not ready yet
            // 2.3.0: input.asset_meta — host data kept with the part (e.g. profile, seed, references of a
            // frame); the fields of the core always win
            const hostMeta = job.input.asset_meta && typeof job.input.asset_meta === 'object' && !Array.isArray(job.input.asset_meta)
                ? job.input.asset_meta : {};
            const entry = { ...hostMeta, kind: job.kind, path: finalPath, sha256: sha, bytes, job_id: job.job_id, attempt: job.attempt };
            // О3: the PNG validator knows the size — keep it with the part (scene_assets.width/height below)
            if (validation && dim(validation.width) && dim(validation.height)) { entry.width = validation.width; entry.height = validation.height; }
            if (typeof job.input.part_hash === 'string' && job.input.part_hash) entry.part_hash = job.input.part_hash;
            const part = { [job.unit_key]: entry };
            const sceneParts = partsManifest(job.input.scene_parts);
            if (sceneParts) {
                // 1.1.0 — a part kind WITHOUT a merge stage (iu_image): the scene asset is
                // `ready` exactly when every part the planner listed for the scene
                // (input.scene_parts = [{unit_key, part_hash}] in scene order) has an
                // accepted entry with that part_hash; the acceptance that completes the
                // set writes ready + sha256 (of the parts manifest «unit_key:sha256» per
                // line, scene order) + job_id + path (the first part's file). Not complete
                // → 'pending' (a half-regenerated scene is not ready for the new content).
                // The row lock taken by the upsert serialises two IUs of one scene accepted
                // in parallel; the second one sees the first one's part (READ COMMITTED
                // re-reads the committed row on conflict).
                const up = (await client.query(
                    `INSERT INTO scene_assets (book_id, chapter_id, scene_id, asset_type, build_id, scene_hash, status, metadata, updated_at)
                     VALUES ($1, $2, $3, $4, $5, $6, 'pending', jsonb_build_object('gen_parts', $7::jsonb), $8)
                     ON CONFLICT (book_id, chapter_id, scene_id, asset_type, build_id) DO UPDATE SET
                         metadata = jsonb_set(
                             CASE WHEN jsonb_typeof(scene_assets.metadata) = 'object' THEN scene_assets.metadata ELSE '{}'::jsonb END,
                             '{gen_parts}',
                             COALESCE(CASE WHEN jsonb_typeof(scene_assets.metadata->'gen_parts') = 'object'
                                           THEN scene_assets.metadata->'gen_parts' END, '{}'::jsonb) || $7::jsonb),
                         updated_at = EXCLUDED.updated_at
                     RETURNING id, metadata->'gen_parts' AS parts`,
                    [job.book_id, job.chapter_id, job.scene_id, assetType, build, sceneHash, JSON.stringify(part), epochS()])).rows[0];
                const parts = up.parts && typeof up.parts === 'object' ? up.parts : {};
                const complete = sceneParts.every((p) => parts[p.unit_key] && parts[p.unit_key].part_hash === p.part_hash);
                if (complete) {
                    const manifest = sceneParts.map((p) => `${p.unit_key}:${parts[p.unit_key].sha256 || ''}`).join('\n');
                    const first = parts[sceneParts[0].unit_key];
                    // width/height = those of the file `path` points at (the first part)
                    await client.query(
                        `UPDATE scene_assets SET scene_hash = $2, status = 'ready', error = NULL, sha256 = $3, job_id = $4,
                                path = $5, format = $6, width = $7, height = $8
                         WHERE id = $1`,
                        [up.id, sceneHash, crypto.createHash('sha256').update(manifest).digest('hex'), job.job_id,
                            first.path || finalPath, PART_FORMAT[job.kind] || null, dim(first.width), dim(first.height)]);
                } else {
                    await client.query(
                        `UPDATE scene_assets SET scene_hash = $2, status = 'pending', sha256 = NULL, job_id = NULL WHERE id = $1`,
                        [up.id, sceneHash]);
                }
                return;
            }
            await client.query(
                `INSERT INTO scene_assets (book_id, chapter_id, scene_id, asset_type, build_id, scene_hash, status, metadata, updated_at)
                 VALUES ($1, $2, $3, $4, $5, $6, 'pending', jsonb_build_object('gen_parts', $7::jsonb), $8)
                 ON CONFLICT (book_id, chapter_id, scene_id, asset_type, build_id) DO UPDATE SET
                     metadata = jsonb_set(
                         CASE WHEN jsonb_typeof(scene_assets.metadata) = 'object' THEN scene_assets.metadata ELSE '{}'::jsonb END,
                         '{gen_parts}',
                         COALESCE(CASE WHEN jsonb_typeof(scene_assets.metadata->'gen_parts') = 'object'
                                       THEN scene_assets.metadata->'gen_parts' END, '{}'::jsonb) || $7::jsonb),
                     updated_at = EXCLUDED.updated_at`,
                [job.book_id, job.chapter_id, job.scene_id, assetType, build, sceneHash, JSON.stringify(part), epochS()]);
            return;
        }
        const duration = validation && Number.isFinite(validation.durationSec) ? validation.durationSec : null;
        const width = validation ? dim(validation.width) : null;
        const height = validation ? dim(validation.height) : null;
        await client.query(
            `INSERT INTO scene_assets (book_id, chapter_id, scene_id, asset_type, path, build_id, scene_hash, status,
                                       job_id, sha256, duration_sec, format, updated_at, width, height)
             VALUES ($1, $2, $3, $4, $5, $6, $7, 'ready', $8, $9, $10, $11, $12, $13, $14)
             ON CONFLICT (book_id, chapter_id, scene_id, asset_type, build_id) DO UPDATE SET
                 path = EXCLUDED.path, scene_hash = EXCLUDED.scene_hash, status = 'ready', error = NULL,
                 job_id = EXCLUDED.job_id, sha256 = EXCLUDED.sha256,
                 duration_sec = COALESCE(EXCLUDED.duration_sec, scene_assets.duration_sec),
                 width = COALESCE(EXCLUDED.width, scene_assets.width),
                 height = COALESCE(EXCLUDED.height, scene_assets.height),
                 format = EXCLUDED.format, updated_at = EXCLUDED.updated_at`,
            [job.book_id, job.chapter_id, job.scene_id, assetType, finalPath, build, sceneHash,
                job.job_id, sha, duration, FINAL_FORMAT[job.kind], epochS(), width, height]);
    }

    // ── stage transitions (§6.3) — same transaction as the finished job ─────
    /** Insert (or join) next-stage jobs and link them to every qualifying command. */
    async function insertStageJobs(client, cmds, units) {
        let created = 0;
        const owner = cmds[0];
        const ids = cmds.map((c) => c.command_id);
        for (const u of units) {
            const executor = EXECUTOR_OF_KIND[u.kind];
            let lane = null;
            if (executor !== 'local') {
                lane = await ports.laneFor(owner.workspace_id, executor.slice(4));
                if (!checkLane(lane)) throw new GenError('bad_lane', 500, 'laneFor returned an invalid lane');
            }
            const r = await client.query(
                `INSERT INTO gen_jobs (command_id, workspace_id, user_id, book_id, chapter_id, scene_id, unit_key,
                                       kind, executor, layer, build_id, lane, max_attempts, input, created_at)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, $13, $14::jsonb, clock_timestamp())
                 ON CONFLICT (book_id, chapter_id, scene_id, kind, unit_key) WHERE status IN ('queued','running')
                 DO NOTHING RETURNING job_id`,
                [owner.command_id, owner.workspace_id, owner.user_id, owner.book_id, u.chapter_id, u.scene_id, u.unit_key,
                    u.kind, executor, LAYER_OF_KIND[u.kind], u.build_id, lane ? JSON.stringify(lane) : null,
                    ports.maxAttemptsFor(u.kind), JSON.stringify(u.input)]);
            created += r.rowCount;
            const live = await client.query(
                `SELECT job_id FROM gen_jobs WHERE book_id = $1 AND chapter_id = $2 AND scene_id = $3 AND kind = $4
                   AND unit_key = $5 AND status IN ('queued','running')`,
                [owner.book_id, u.chapter_id, u.scene_id, u.kind, u.unit_key]);
            await linkJobs(client, ids, live.rows.map((x) => x.job_id));
        }
        return created;
    }

    /**
     * Stage complete for the scene: nothing of `kind` live for the scene, and every unit of
     * `kind` the qualifying commands wait for has its LATEST job (same build + content) done.
     */
    async function sceneStageComplete(client, job, kind, commandIds) {
        const live = await client.query(
            `SELECT 1 FROM gen_jobs WHERE book_id = $1 AND chapter_id = $2 AND scene_id = $3 AND kind = $4
               AND status = ANY($5::text[]) LIMIT 1`,
            [job.book_id, job.chapter_id, job.scene_id, kind, LIVE]);
        if (live.rowCount) return false;
        const r = await client.query(
            `WITH units AS (
                SELECT DISTINCT j.unit_key FROM gen_jobs j JOIN gen_command_jobs l ON l.job_id = j.job_id
                WHERE l.command_id = ANY($6::uuid[]) AND j.book_id = $1 AND j.chapter_id = $2 AND j.scene_id = $3 AND j.kind = $4
             ), latest AS (
                SELECT DISTINCT ON (j.unit_key) j.unit_key, j.status FROM gen_jobs j JOIN units u ON u.unit_key = j.unit_key
                WHERE j.book_id = $1 AND j.chapter_id = $2 AND j.scene_id = $3 AND j.kind = $4 AND j.build_id = $5
                ORDER BY j.unit_key, j.created_at DESC
             )
             SELECT (SELECT count(*) FROM units)::int AS units,
                    (SELECT count(*) FROM latest WHERE status = 'done')::int AS done`,
            [job.book_id, job.chapter_id, job.scene_id, kind, job.build_id, commandIds]);
        return r.rows[0].units > 0 && r.rows[0].units === r.rows[0].done;
    }

    /** Latest done part of every unit of the scene for this build/content (merge input snapshot). */
    async function doneParts(client, job, kind) {
        const r = await client.query(
            `SELECT DISTINCT ON (unit_key) unit_key, job_id, result_path, result_sha256, input->'part_meta' AS meta
             FROM gen_jobs
             WHERE book_id = $1 AND chapter_id = $2 AND scene_id = $3 AND kind = $4 AND status = 'done'
               AND build_id = $5 AND (input->>'scene_hash') IS NOT DISTINCT FROM $6
             ORDER BY unit_key, finished_at DESC`,
            [job.book_id, job.chapter_id, job.scene_id, kind, job.build_id, job.input.scene_hash ?? null]);
        return r.rows.map((x) => ({ unit_key: x.unit_key, job_id: x.job_id, path: x.result_path, sha256: x.result_sha256, meta: x.meta || null }));
    }

    /** Is the scene asset of this layer already ready for exactly this content? */
    async function sceneReady(client, job, layer, sceneHash) {
        if (!sceneHash) return false;
        const r = await client.query(
            `SELECT 1 FROM scene_assets WHERE book_id = $1 AND chapter_id = $2 AND scene_id = $3 AND asset_type = $4
               AND build_id = $5 AND status = 'ready' AND scene_hash = $6 LIMIT 1`,
            [job.book_id, job.chapter_id, job.scene_id, layer, job.build_id, sceneHash]);
        return r.rowCount > 0;
    }

    /**
     * 1.3.0 — the video stage of one scene (§6.3, §6.5, §13 п.11): asked after the last
     * IU of the scene and after its audio merge. The host video planner, run on THIS
     * transaction, decides: groups now / wait (join the live images or audio) / skip
     * with a reason (recorded for the commands, insert-only).
     */
    async function videoStage(client, qualifying, job) {
        const owner = qualifying[0];
        const ids = qualifying.map((c) => c.command_id);
        const force = qualifying.some((c) => c.force === true);
        const plan = normalisePlan(await ports.planUnits(
            { bookId: owner.book_id, workspaceId: owner.workspace_id, userId: owner.user_id },
            { level: 'scene', chapter_id: job.chapter_id, scene_id: job.scene_id }, 'video',
            { db: client, force, layers: [...new Set(qualifying.flatMap((c) => c.layers))] }), 'video');
        let units = plan.units.filter((u) => u && u.kind === 'video_group'
            && u.chapter_id === job.chapter_id && u.scene_id === job.scene_id
            && typeof u.unit_key === 'string' && u.unit_key && typeof u.build_id === 'string' && u.build_id
            && u.input && typeof u.input === 'object')
            .map((u) => ({ ...u, input: { ...u.input, scene_hash: u.scene_hash ?? u.input.scene_hash ?? null } }));
        let created = 0;
        if (units.length && !force) {
            const sceneHash = units[0].input.scene_hash;
            if (await sceneReady(client, units[0], 'video', sceneHash)) {
                units = [];                                         // the scene video is current
            } else {
                const done = await readyParts(client, job.book_id, units);
                if (done.size === units.length && mergePartsOf(units[0].input)) {
                    const merge = await mergeUnitFor(client, job.book_id, units[0]);
                    if (merge) { created += await insertStageJobs(client, qualifying, [merge]); units = []; }
                } else if (done.size) {
                    units = units.filter((u) => !done.has(u));
                }
            }
        }
        created += await insertStageJobs(client, qualifying, units);
        if (plan.waits.length) await linkSceneLive(client, ids, job.book_id, plan.waits);
        if (plan.skipped.length) await recordSkips(client, ids, plan.skipped);
        return created;
    }

    /**
     * 2.1.0 — the voice stage (AUTO_VOICE_REFERENCE.md): an auto voice_reference job is
     * finished (accepted — the host has pinned the reference or not in onArtifactPlaced —
     * or failed for good). Every active command waiting for it (linked, not a
     * voice_reference command, with the audio layer enabled) re-plans ITS audio scope on
     * this transaction with ctx.afterVoice = the voice: the host returns the chunks of the
     * scenes that can be voiced now, the next candidate of the series, and the scenes
     * skipped with a reason. Each command is planned on its own scope; the live-job unique
     * index joins what two commands both plan. A planner error is logged, never thrown:
     * it would roll back the acceptance / failure of the job.
     */
    async function voiceStage(client, active, job) {
        let created = 0;
        for (const c of active) {
            if (c.kind === 'voice_reference' || !c.layers.includes('audio')) continue;
            if (!(await ports.isLayerEnabled(c.book_id, 'audio'))) continue;
            let plan;
            try {
                await client.query('SAVEPOINT voice_stage');
                plan = normalisePlan(await ports.planUnits(
                    { bookId: c.book_id, workspaceId: c.workspace_id, userId: c.user_id },
                    c.scope, 'audio', { db: client, kind: c.kind, afterVoice: job.scene_id }), 'audio');
                await client.query('RELEASE SAVEPOINT voice_stage');
            } catch (err) {
                await client.query('ROLLBACK TO SAVEPOINT voice_stage');
                genLog.event('error', {
                    book_id: job.book_id, command_id: c.command_id, job_id: job.job_id, kind: job.kind, unit_key: job.unit_key,
                    code: 'voice_stage_plan_failed', error: String((err && err.message) || err).slice(0, 300),
                });
                continue;
            }
            const units = plan.units.filter((u) => u && (u.kind === 'audio_chunk' || isAutoVoiceUnit(u))
                && typeof u.chapter_id === 'string' && u.chapter_id && typeof u.scene_id === 'string' && u.scene_id
                && typeof u.unit_key === 'string' && u.unit_key && typeof u.build_id === 'string' && u.build_id
                && u.input && typeof u.input === 'object')
                .map((u) => ({ ...u, input: { ...u.input, scene_hash: u.scene_hash ?? u.input.scene_hash ?? null } }));
            created += await insertStageJobs(client, [c], units);
            if (plan.waits.length) await linkSceneLive(client, [c.command_id], c.book_id, plan.waits, ['voice_reference']);
            if (plan.skipped.length) await recordSkips(client, [c.command_id], plan.skipped);
        }
        return created;
    }

    /**
     * 2.2.0 — the series stage of a portrait (IMAGE_REFERENCES.md §5.1, Р14): an
     * image_reference job is finished (accepted — the host wrote its verdict in
     * onArtifactPlaced — or failed for good). Every active image_reference command linked
     * to it re-plans ITS scope on this transaction with ctx.afterRef = the (hero.look) of
     * the job and ctx.afterUnit = its unit_key: the host returns the next candidate of the
     * series (the 2nd only when the 1st is not approved) or nothing. Only image_reference
     * units of the same (hero.look) are taken. The layer-config does not apply (a reference
     * is not a book layer). A planner error is logged, never thrown (SAVEPOINT): it would
     * roll back the acceptance / failure of the job.
     *
     * 2.3.0 — the job is an auto reference (unit_key auto-…): every other active command linked to
     * it with the image layer enabled re-plans ITS image scope with the same ctx (+ force of the
     * command): the host returns the frames that can be made now, the next auto reference (next
     * candidate, or the look reference after the portrait), the waits and the skipped scenes.
     */
    async function imageRefStage(client, active, job) {
        let created = 0;
        for (const c of active) {
            if (c.kind !== 'image_reference') {
                if (isAutoImageRefUnit(job)) created += await imagesAfterRef(client, c, job);
                continue;
            }
            let plan;
            try {
                await client.query('SAVEPOINT image_ref_stage');
                plan = normalisePlan(await ports.planUnits(
                    { bookId: c.book_id, workspaceId: c.workspace_id, userId: c.user_id },
                    c.scope, 'image', { db: client, kind: c.kind, afterRef: job.scene_id, afterUnit: job.unit_key }), 'image');
                await client.query('RELEASE SAVEPOINT image_ref_stage');
            } catch (err) {
                await client.query('ROLLBACK TO SAVEPOINT image_ref_stage');
                refStageError(c, job, err);
                continue;
            }
            const units = plan.units.filter((u) => u && u.kind === 'image_reference'
                && u.chapter_id === job.chapter_id && u.scene_id === job.scene_id
                && typeof u.unit_key === 'string' && u.unit_key && typeof u.build_id === 'string' && u.build_id
                && u.input && typeof u.input === 'object')
                .map((u) => ({ ...u, input: { ...u.input, scene_hash: null } }));
            created += await insertStageJobs(client, [c], units);
            if (plan.skipped.length) await recordSkips(client, [c.command_id], plan.skipped);
        }
        return created;
    }

    const refStageError = (c, job, err) => genLog.event('error', {
        book_id: job.book_id, command_id: c.command_id, job_id: job.job_id, kind: job.kind, unit_key: job.unit_key,
        code: 'image_ref_stage_plan_failed', error: String((err && err.message) || err).slice(0, 300),
    });

    /** 2.3.0 — the images of ONE command after the auto reference `job` (see imageRefStage). */
    async function imagesAfterRef(client, c, job) {
        if (!c.layers.includes('image') || !(await ports.isLayerEnabled(c.book_id, 'image'))) return 0;
        const bookRef = { bookId: c.book_id, workspaceId: c.workspace_id, userId: c.user_id };
        const ctx = { db: client, kind: c.kind, force: c.force === true, layers: c.layers };
        const wkey = (w) => `${w.chapter_id}\u0000${w.scene_id}`;
        const units = [];
        const skipped = [];
        const waits = new Map();
        const planned = new Set([job.scene_id]);
        let todo = [{ afterRef: job.scene_id, afterUnit: job.unit_key }];
        let created = 0;
        try {
            await client.query('SAVEPOINT image_ref_stage');
            while (todo.length) {
                const next = [];
                for (const after of todo) {
                    const plan = normalisePlan(await ports.planUnits(bookRef, c.scope, 'image', { ...ctx, ...after }), 'image');
                    units.push(...plan.units);
                    skipped.push(...plan.skipped);
                    next.push(...plan.waits);
                }
                todo = [];
                // a wait for ANOTHER reference (the look reference after its portrait): under its lock,
                // like a joining command — still live → linked; finished since the plan → planned here
                const others = next.filter((w) => w.scene_id !== job.scene_id && !waits.has(wkey(w)));
                if (others.length) {
                    await lockImageRefs(client, c.book_id, others.map((w) => w.scene_id));
                    const live = await liveAutoRefs(client, c.book_id, others, 'image_reference');
                    for (const w of others) {
                        if (live.has(wkey(w))) waits.set(wkey(w), w);
                        else if (!planned.has(w.scene_id)) { planned.add(w.scene_id); todo.push({ afterRef: w.scene_id }); }
                    }
                }
                for (const w of next) if (w.scene_id === job.scene_id) waits.set(wkey(w), w);
            }
            const seen = new Set();
            let take = units.filter((u) => u && (u.kind === 'iu_image' || isAutoImageRefUnit(u))
                && typeof u.chapter_id === 'string' && u.chapter_id && typeof u.scene_id === 'string' && u.scene_id
                && typeof u.unit_key === 'string' && u.unit_key && typeof u.build_id === 'string' && u.build_id
                && u.input && typeof u.input === 'object')
                .map((u) => ({ ...u, input: { ...u.input, scene_hash: u.scene_hash ?? u.input.scene_hash ?? null } }))
                .filter((u) => {
                    const k = `${u.chapter_id}\u0000${u.scene_id}\u0000${u.kind}\u0000${u.unit_key}`;
                    if (seen.has(k)) return false;
                    seen.add(k);
                    return true;
                });
            await refreshSceneParts(client, c.book_id, take);
            if (!c.force) {
                const done = await readyParts(client, c.book_id, take);
                take = take.filter((u) => !done.has(u));
            }
            created = await insertStageJobs(client, [c], take);
            if (waits.size) await linkSceneLive(client, [c.command_id], c.book_id, [...waits.values()], ['image_reference'], AUTO_VOICE_PREFIX);
            if (skipped.length) await recordSkips(client, [c.command_id], skipped);
            await client.query('RELEASE SAVEPOINT image_ref_stage');
        } catch (err) {
            await client.query('ROLLBACK TO SAVEPOINT image_ref_stage');
            refStageError(c, job, err);
            return 0;
        }
        return created;
    }

    /**
     * §6.3: a next stage is created only if at least one command linked to the finished job is
     * active, has the layer and the layer is enabled; the new job is linked to all such commands.
     *   audio_chunk (last of the scene) → audio_merge  — commands with audio, and (1.3.0) video
     *                                                    commands waiting for this audio (§13 п.11 п.3)
     *   iu_image (last of the scene)    → video stage   — commands with video
     *   audio_merge                     → video stage   — commands with video (1.3.0)
     *   video_group (last of the plan)  → video_merge   — by input.merge_parts (1.3.0) or, without
     *                                                    it, every linked group of the scene
     *   voice_reference auto-…          → voice stage   — audio commands waiting for the voice (2.1.0);
     *                                                    also on the final failure (failAttempt)
     *   image_reference                 → series stage  — the next portrait candidate of the
     *                                                    image_reference command (2.2.0); auto-… →
     *                                                    also the images of the commands waiting for
     *                                                    it (2.3.0); also on the final failure
     */
    async function transitions(client, cmds, job) {
        const active = cmds.filter((c) => c.status === 'active');
        if (!active.length) return 0;
        const pick = async (layers, enabledLayer) => {
            const out = [];
            for (const c of active) {
                if (layers.some((l) => c.layers.includes(l)) && await ports.isLayerEnabled(c.book_id, enabledLayer)) out.push(c);
            }
            return out;
        };
        const lockScene = () => client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [sceneLockKey(job)]);
        const mergeInput = async (kind) => ({
            scene_hash: job.input.scene_hash ?? null,
            parts: await doneParts(client, job, kind),
        });
        const sceneUnit = (kind, input) => ({ chapter_id: job.chapter_id, scene_id: job.scene_id, kind, unit_key: 'scene', build_id: job.build_id, input });

        if (isAutoVoiceUnit(job)) return voiceStage(client, active, job);   // 2.1.0
        if (job.kind === 'image_reference') return imageRefStage(client, active, job);   // 2.2.0
        if (job.kind === 'audio_chunk') {
            const q = await pick(['audio', 'video'], 'audio');
            if (!q.length) return 0;
            await lockScene();
            if (!(await sceneStageComplete(client, job, 'audio_chunk', q.map((c) => c.command_id)))) return 0;
            return insertStageJobs(client, q, [sceneUnit('audio_merge', await mergeInput('audio_chunk'))]);
        }
        if (job.kind === 'video_group') {
            const q = await pick(['video'], 'video');
            if (!q.length) return 0;
            await lockScene();
            if (mergePartsOf(job.input)) {
                const merge = await mergeUnitFor(client, job.book_id, job);
                return merge ? insertStageJobs(client, q, [merge]) : 0;
            }
            if (!(await sceneStageComplete(client, job, 'video_group', q.map((c) => c.command_id)))) return 0;
            return insertStageJobs(client, q, [sceneUnit('video_merge', await mergeInput('video_group'))]);
        }
        if (job.kind === 'iu_image' || job.kind === 'audio_merge') {
            const q = await pick(['video'], 'video');
            if (!q.length) return 0;
            await lockScene();
            if (job.kind === 'iu_image' && !(await sceneStageComplete(client, job, 'iu_image', q.map((c) => c.command_id)))) return 0;
            return videoStage(client, q, job);
        }
        return 0;
    }

    /**
     * Steps 1(validate)–5 of §7 for a file already on disk at tmpPath.
     * @returns {Promise<{status:number, code?:string, reason?:string, idempotent?:boolean, sha256?:string, job_status?:string, stage_jobs_created?:number}>}
     */
    async function finishAccept(pre, attempt, tmpPath, sha, bytes, t0 = Date.now(), localMeta = null) {
        const r = await finishAcceptInner(pre, attempt, tmpPath, sha, bytes, localMeta);
        // О3: `accept` for a committed result (or its idempotent replay); a stale
        // attempt is an `error` line (code stale_attempt); invalid_result is logged by failAttempt.
        const ids = {
            book_id: pre.book_id, command_id: pre.command_id, job_id: pre.job_id, kind: pre.kind, unit_key: pre.unit_key,
            attempt, worker_id: pre.worker_id,
        };
        if (r && r.status === 200) {
            genLog.event('accept', {
                ...ids, sha256: sha, bytes, width: r.width, height: r.height, idempotent: r.idempotent === true ? true : undefined,
                stage_jobs_created: r.stage_jobs_created, ms: Date.now() - t0, run_ms: msBetween(pre.claimed_at),
            });
        } else if (r && r.code === 'stale_attempt') {
            genLog.event('error', { ...ids, code: 'stale_attempt', sha256: sha, bytes });
        }
        if (r) { delete r.width; delete r.height; }
        return r;
    }

    async function finishAcceptInner(pre, attempt, tmpPath, sha, bytes, localMeta = null) {
        const finalPath = ports.artifactPath(pre);
        if (typeof finalPath !== 'string' || !path.isAbsolute(finalPath)) {
            await unlinkQuiet(tmpPath);
            throw new GenError('bad_artifact_path', 500, 'artifactPath(job) must return an absolute path');
        }
        // replay of an already committed attempt — no validation, no writes
        if (pre.status === 'done' && pre.attempt === attempt) {
            await unlinkQuiet(tmpPath);
            return pre.result_sha256 === sha
                ? { status: 200, idempotent: true, sha256: sha, job_status: 'done' }
                : { status: 409, code: 'stale_attempt' };
        }
        const validation = await ports.validateResult(pre, tmpPath);
        if (!validation || validation.ok !== true) {
            await unlinkQuiet(tmpPath);
            const reason = (validation && validation.reason) || 'invalid';
            const r = await failAttempt(pre.job_id, attempt, 'invalid_result', `invalid_result: ${reason}`);
            if (r.status !== 200) return r;
            return { status: 422, code: 'invalid_result', reason, job_status: r.job_status };
        }

        let renamed = false;
        try {
            return await withTx(pool, async (client) => {
                // 2.1.1: an auto reference job — its voice / image-ref lock first: a command joining it either
                // committed its link (seen below) or waits and then sees the job finished
                await lockAutoRefOf(client, pre.book_id, pre);
                const cmds = (await client.query(
                    `SELECT c.* FROM gen_commands c JOIN gen_command_jobs l ON l.command_id = c.command_id
                     WHERE l.job_id = $1 ORDER BY c.created_at, c.command_id FOR SHARE OF c`, [pre.job_id])).rows;
                const job = (await client.query('SELECT * FROM gen_jobs WHERE job_id = $1 FOR UPDATE', [pre.job_id])).rows[0];
                if (job && job.status === 'done' && job.attempt === attempt && job.result_sha256 === sha) {
                    return { status: 200, idempotent: true, sha256: sha, job_status: 'done' };
                }
                if (!job || job.status !== 'running' || job.attempt !== attempt) {
                    return { status: 409, code: 'stale_attempt' };
                }
                await fs.promises.mkdir(path.dirname(finalPath), { recursive: true });
                await fs.promises.rename(tmpPath, finalPath);           // §7 п.3 (atomic, same partition)
                renamed = true;
                await fs.promises.chmod(finalPath, ARTIFACT_MODE).catch(() => {});   // О3: 0644 like legacy outputs
                // e.g. drop the placeholder sidecar; 1.3.0: ctx.db = this transaction, ctx.meta = what runLocal returned
                if (ports.onArtifactPlaced) await ports.onArtifactPlaced(job, finalPath, { db: client, meta: localMeta });
                await client.query(
                    `UPDATE gen_jobs SET status = 'done', result_path = $2, result_sha256 = $3, result_bytes = $4,
                            finished_at = now(), deadline = NULL
                     WHERE job_id = $1`, [job.job_id, finalPath, sha, bytes]);
                if (job.worker_id) {
                    await client.query(
                        'UPDATE workers SET current_job_id = NULL WHERE worker_id = $1 AND current_job_id = $2',
                        [job.worker_id, job.job_id]);
                }
                await upsertSceneAsset(client, job, finalPath, sha, bytes, validation);
                const stage = await transitions(client, cmds, job);
                await notifyProgress(client, job.book_id, job.command_id);
                return {
                    status: 200, sha256: sha, job_status: 'done', stage_jobs_created: stage,
                    width: validation ? dim(validation.width) : null, height: validation ? dim(validation.height) : null,
                };
            });
        } finally {
            if (!renamed) await unlinkQuiet(tmpPath);              // rejected / failed before rename → discard
        }
    }

    async function readJob(jobId) {
        return (await pool.query('SELECT * FROM gen_jobs WHERE job_id = $1', [jobId])).rows[0] || null;
    }

    function checkIds(jobId, attempt) {
        if (!isUuid(jobId)) throw new GenError('not_found', 404, 'unknown job');
        if (!Number.isInteger(attempt) || attempt < 1) throw new GenError('bad_request', 400, 'attempt must be an integer >= 1');
    }

    /**
     * PUT /internal/gen/jobs/:job_id/result?attempt=N (ADR §7).
     * @param {string} jobId
     * @param {number} attempt
     * @param {string} token upload token from claim
     * @param {AsyncIterable<Buffer>} stream raw file body
     */
    async function acceptResult(jobId, attempt, token, stream) {
        const t0 = Date.now();
        checkIds(jobId, attempt);
        if (!verifyUploadToken(uploadSecret, token, jobId, attempt)) {
            await drain(stream);
            throw new GenError('unauthorized', 401, 'bad upload token');
        }
        const pre = await readJob(jobId);
        if (!pre) { await drain(stream); throw new GenError('not_found', 404, 'unknown job'); }
        const current = (pre.status === 'running' || pre.status === 'done') && pre.attempt === attempt;
        if (!current) {
            await drain(stream);
            genLog.event('error', { book_id: pre.book_id, command_id: pre.command_id, job_id: jobId, kind: pre.kind, unit_key: pre.unit_key, attempt, code: 'stale_attempt' });
            return { status: 409, code: 'stale_attempt' };
        }

        const finalPath = ports.artifactPath(pre);
        if (typeof finalPath !== 'string' || !path.isAbsolute(finalPath)) {
            await drain(stream);
            throw new GenError('bad_artifact_path', 500, 'artifactPath(job) must return an absolute path');
        }
        // §7 п.1: stream → {dir}/.incoming/{job_id}.{attempt}.{nonce}.tmp, sha256 + size on the fly, fsync
        const incoming = path.join(path.dirname(finalPath), '.incoming');
        await fs.promises.mkdir(incoming, { recursive: true });
        const tmpPath = path.join(incoming, `${jobId}.${attempt}.${crypto.randomBytes(4).toString('hex')}.tmp`);
        const hash = crypto.createHash('sha256');
        let bytes = 0;
        const fh = await fs.promises.open(tmpPath, 'wx', 0o640);
        try {
            for await (const chunk of stream) {
                const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
                bytes += buf.length;
                if (bytes > maxUploadBytes) throw new GenError('too_large', 413, 'upload exceeds the size limit');
                hash.update(buf);
                await fh.write(buf);
            }
            await fh.sync();
        } catch (err) {
            await fh.close().catch(() => {});
            await unlinkQuiet(tmpPath);
            throw err;
        }
        await fh.close();
        return finishAccept(pre, attempt, tmpPath, hash.digest('hex'), bytes, t0);
    }

    /**
     * POST /internal/gen/jobs/:job_id/error?attempt=N (ADR §7 «Ошибка», §13.2).
     * @param {{error_class?:string, reason?:string}} body
     */
    async function acceptError(jobId, attempt, token, body = {}) {
        checkIds(jobId, attempt);
        if (!verifyUploadToken(uploadSecret, token, jobId, attempt)) throw new GenError('unauthorized', 401, 'bad upload token');
        return failAttempt(jobId, attempt, body.error_class, body.reason);
    }

    /** Accept a file produced by the backend itself (executor='local'); no token. */
    async function acceptLocalFile(job, filePath, meta = null) {
        const hash = crypto.createHash('sha256');
        let bytes = 0;
        for await (const chunk of fs.createReadStream(filePath)) { hash.update(chunk); bytes += chunk.length; }
        return finishAccept(job, job.attempt, filePath, hash.digest('hex'), bytes, Date.now(), meta);
    }

    return { acceptResult, acceptError, failAttempt, acceptLocalFile };
}

module.exports = { createAccept };
