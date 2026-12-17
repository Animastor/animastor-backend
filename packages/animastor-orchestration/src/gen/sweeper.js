// ======================================================
// gen/sweeper — the only background loop of v2 generation (ADR §9)
// ======================================================
//   1. running with deadline < now()             → error 'timeout'        (retry or failed)
//   2. running on a worker silent > offlineAfter → error 'worker_offline' (retry or failed)
//   3. active command with no live job in gen_command_jobs (created + joined + next stages)
//      → done | partial | failed | cancelled
//   4. .incoming/*.tmp older than incomingMaxAge → deleted
// Idempotent. I1: it never INSERTs into gen_jobs — a retry re-queues the
// SAME row (attempt is kept, the next claim increments it).

'use strict';

const fs = require('fs');
const path = require('path');
const { withTx, notifyProgress } = require('./util');
const { recordSkips } = require('./stage');
const { msBetween } = require('./log');

const BATCH = 200;

const NOOP_LOG = Object.freeze({ event() {} });

function createSweeper({ pool, accept, ports = null, outputDir = null, offlineAfterMs = 60_000, incomingMaxAgeMs = 60 * 60_000, logger = null, genLog = NOOP_LOG }) {
    const offlineAfterS = Math.max(1, Math.round(offlineAfterMs / 1000));

    async function failMany(rows, cls, reason) {
        let n = 0;
        for (const row of rows) {
            const r = await accept.failAttempt(row.job_id, row.attempt, cls, reason);
            if (r.status === 200) n += 1;
        }
        return n;
    }

    /**
     * 2.1.1 — safety net of the invariant «an audio command does not finish before every
     * scene of its scope got work or a skip reason»: scenes the host lists for the scope
     * (optional port scopeScenes) with no audio job of the command, no skip of the command
     * and no ready audio asset are recorded as skipped_voice_wait_lost and logged.
     * Not checked when something was cancelled (a stop leaves scenes undone on purpose).
     */
    async function lostAudioScenes(client, c, k) {
        if (!ports || typeof ports.scopeScenes !== 'function') return [];
        if (c.kind === 'voice_reference' || !c.layers.includes('audio') || k.cancelled > 0) return [];
        let scenes;
        try {
            scenes = await ports.scopeScenes({ bookId: c.book_id, workspaceId: c.workspace_id, userId: c.user_id }, c.scope, 'audio');
        } catch (err) {
            genLog.event('error', { book_id: c.book_id, command_id: c.command_id, code: 'scope_scenes_failed' });
            return [];
        }
        const list = (Array.isArray(scenes) ? scenes : [])
            .filter((s) => s && typeof s.chapter_id === 'string' && typeof s.scene_id === 'string');
        if (!list.length) return [];
        const r = await client.query(
            `SELECT s.ch AS chapter_id, s.sc AS scene_id FROM unnest($2::text[], $3::text[]) AS s(ch, sc)
             WHERE NOT EXISTS (SELECT 1 FROM gen_command_jobs l JOIN gen_jobs j ON j.job_id = l.job_id
                               WHERE l.command_id = $1 AND j.chapter_id = s.ch AND j.scene_id = s.sc AND j.layer = 'audio')
               AND NOT EXISTS (SELECT 1 FROM gen_command_skips x
                               WHERE x.command_id = $1 AND x.chapter_id = s.ch AND x.scene_id = s.sc)
               AND NOT EXISTS (SELECT 1 FROM scene_assets a
                               WHERE a.book_id = $4 AND a.chapter_id = s.ch AND a.scene_id = s.sc
                                 AND a.asset_type = 'audio' AND a.status = 'ready')`,
            [c.command_id, list.map((s) => s.chapter_id), list.map((s) => s.scene_id), c.book_id]);
        if (!r.rows.length) return [];
        const lost = r.rows.map((x) => ({ chapter_id: x.chapter_id, scene_id: x.scene_id, reason: 'skipped_voice_wait_lost' }));
        await recordSkips(client, [c.command_id], lost);
        genLog.event('error', {
            book_id: c.book_id, command_id: c.command_id, code: 'voice_wait_lost', scenes: lost.map((x) => x.scene_id),
        });
        return lost;
    }

    /**
     * 2.3.0 — the same net for images made with references: every image job of the command in a
     * listed scene is done, yet the scene asset is not ready and no skip is recorded → its frames
     * waiting for a reference were lost: skipped_image_reference_wait_lost.
     */
    async function lostImageScenes(client, c, k) {
        if (!ports || typeof ports.scopeScenes !== 'function') return [];
        if (c.kind === 'voice_reference' || c.kind === 'image_reference' || !c.layers.includes('image') || k.cancelled > 0) return [];
        let scenes;
        try {
            scenes = await ports.scopeScenes({ bookId: c.book_id, workspaceId: c.workspace_id, userId: c.user_id }, c.scope, 'image');
        } catch (err) {
            genLog.event('error', { book_id: c.book_id, command_id: c.command_id, code: 'scope_scenes_failed' });
            return [];
        }
        const list = (Array.isArray(scenes) ? scenes : [])
            .filter((s) => s && typeof s.chapter_id === 'string' && typeof s.scene_id === 'string');
        if (!list.length) return [];
        const r = await client.query(
            `SELECT s.ch AS chapter_id, s.sc AS scene_id FROM unnest($2::text[], $3::text[]) AS s(ch, sc)
             WHERE NOT EXISTS (SELECT 1 FROM gen_command_jobs l JOIN gen_jobs j ON j.job_id = l.job_id
                               WHERE l.command_id = $1 AND j.chapter_id = s.ch AND j.scene_id = s.sc AND j.layer = 'image'
                                 AND j.status <> 'done')
               AND NOT EXISTS (SELECT 1 FROM gen_command_skips x
                               WHERE x.command_id = $1 AND x.chapter_id = s.ch AND x.scene_id = s.sc)
               AND NOT EXISTS (SELECT 1 FROM scene_assets a
                               WHERE a.book_id = $4 AND a.chapter_id = s.ch AND a.scene_id = s.sc
                                 AND a.asset_type = 'image' AND a.status = 'ready')`,
            [c.command_id, list.map((s) => s.chapter_id), list.map((s) => s.scene_id), c.book_id]);
        if (!r.rows.length) return [];
        const lost = r.rows.map((x) => ({ chapter_id: x.chapter_id, scene_id: x.scene_id, reason: 'skipped_image_reference_wait_lost' }));
        await recordSkips(client, [c.command_id], lost);
        genLog.event('error', {
            book_id: c.book_id, command_id: c.command_id, code: 'image_reference_wait_lost', scenes: lost.map((x) => x.scene_id),
        });
        return lost;
    }

    const NOTHING_LIVE_SQL = `
        NOT EXISTS (SELECT 1 FROM gen_command_jobs l JOIN gen_jobs j ON j.job_id = l.job_id
                    WHERE l.command_id = c.command_id AND j.status IN ('queued','running'))`;

    async function finishCommands() {
        const cand = await pool.query(
            `SELECT c.command_id FROM gen_commands c WHERE c.status = 'active' AND ${NOTHING_LIVE_SQL} LIMIT ${BATCH}`);
        let n = 0;
        for (const { command_id: id } of cand.rows) {
            const done = await withTx(pool, async (client) => {
                const c = (await client.query(
                    `SELECT c.* FROM gen_commands c WHERE c.command_id = $1 AND c.status = 'active' AND ${NOTHING_LIVE_SQL}
                     FOR UPDATE OF c SKIP LOCKED`, [id])).rows[0];
                if (!c) return false;
                const k = (await client.query(
                    `SELECT count(*) FILTER (WHERE status = 'done')::int AS done,
                            count(*) FILTER (WHERE status = 'failed')::int AS failed,
                            count(*) FILTER (WHERE status = 'cancelled')::int AS cancelled
                     FROM gen_command_jobs l JOIN gen_jobs j ON j.job_id = l.job_id
                     WHERE l.command_id = $1`, [id])).rows[0];
                await lostAudioScenes(client, c, k);
                await lostImageScenes(client, c, k);
                let status;
                if (k.failed === 0 && k.cancelled === 0) status = 'done';
                else if (k.done > 0) status = 'partial';
                else if (k.failed > 0) status = 'failed';
                else status = 'cancelled';
                const err = k.failed || k.cancelled ? `failed=${k.failed} cancelled=${k.cancelled}` : null;
                await client.query(
                    `UPDATE gen_commands SET status = $2, finished_at = now(), error = $3 WHERE command_id = $1`,
                    [id, status, err]);
                await notifyProgress(client, c.book_id, id);
                return { book_id: c.book_id, status, k, run_ms: msBetween(c.created_at) };
            });
            if (done) {
                n += 1;
                genLog.event('command-finished', {
                    book_id: done.book_id, command_id: id, status: done.status,
                    done: done.k.done, failed: done.k.failed, cancelled: done.k.cancelled, run_ms: done.run_ms,
                });
            }
        }
        return n;
    }

    async function cleanIncoming() {
        if (!outputDir) return 0;
        let removed = 0;
        let builds;
        try { builds = await fs.promises.readdir(outputDir, { withFileTypes: true }); } catch (_) { return 0; }
        const cutoff = Date.now() - incomingMaxAgeMs;
        for (const d of builds) {
            if (!d.isDirectory()) continue;
            const dir = path.join(outputDir, d.name, '.incoming');
            let files;
            try { files = await fs.promises.readdir(dir); } catch (_) { continue; }
            for (const f of files) {
                if (!f.endsWith('.tmp')) continue;
                const p = path.join(dir, f);
                try {
                    const st = await fs.promises.stat(p);
                    if (st.isFile() && st.mtimeMs < cutoff) { await fs.promises.unlink(p); removed += 1; }
                } catch (_) { /* raced with acceptance */ }
            }
        }
        return removed;
    }

    /** One pass. @returns {Promise<{timeouts:number, offline:number, commands_finished:number, tmp_removed:number}>} */
    async function sweepOnce() {
        const expired = await pool.query(
            `SELECT job_id, attempt FROM gen_jobs WHERE status = 'running' AND deadline < now()
             ORDER BY deadline LIMIT ${BATCH}`);
        const timeouts = await failMany(expired.rows, 'timeout', 'deadline exceeded');

        const silent = await pool.query(
            `SELECT j.job_id, j.attempt FROM gen_jobs j
               LEFT JOIN workers w ON w.worker_id = j.worker_id
              WHERE j.status = 'running' AND j.executor <> 'local'
                AND (w.worker_id IS NULL OR w.last_seen IS NULL
                     OR w.last_seen < floor(extract(epoch from now()))::bigint - $1)
              LIMIT ${BATCH}`, [offlineAfterS]);
        const offline = await failMany(silent.rows, 'worker_offline', `worker silent > ${offlineAfterS}s`);

        const commandsFinished = await finishCommands();
        const tmpRemoved = await cleanIncoming();
        return { timeouts, offline, commands_finished: commandsFinished, tmp_removed: tmpRemoved };
    }

    let timer = null;
    let busy = false;
    let stopped = true;
    function startSweeper(intervalMs = 10_000) {
        if (!stopped) return;
        stopped = false;
        const tick = async () => {
            if (stopped) return;
            if (!busy) {
                busy = true;
                try { await sweepOnce(); } catch (err) {
                    logger && logger.error && logger.error(`[gen-v2] sweeper: ${err && err.message}`);
                } finally { busy = false; }
            }
            if (!stopped) { timer = setTimeout(tick, intervalMs); if (timer.unref) timer.unref(); }
        };
        timer = setTimeout(tick, intervalMs);
        if (timer.unref) timer.unref();
    }
    function stopSweeper() {
        stopped = true;
        if (timer) clearTimeout(timer);
        timer = null;
    }

    return { sweepOnce, startSweeper, stopSweeper };
}

module.exports = { createSweeper };
