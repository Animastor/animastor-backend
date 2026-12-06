'use strict';

// 2.1.0 — auto voice reference (animastor-docs architecture/AUTO_VOICE_REFERENCE.md):
// an audio command plans voice_reference units `auto-…` for the voices its scope
// lacks; the scenes of those voices are planned by the voice stage after the auto
// job is accepted (the host pinned the reference) or failed for good (next
// candidate / scenes skipped with a reason).

const assert = require('node:assert/strict');
const path = require('path');
const gen = require('../../src/gen');
const { setupDb, makePorts, makeBook, makeWorker, streamOf, count, SECRET } = require('./helpers');

function wav({ seconds = 1, rate = 24000, amp = 8000 } = {}) {
    const n = Math.round(seconds * rate);
    const data = Buffer.alloc(n * 2);
    for (let i = 0; i < n; i += 1) data.writeInt16LE(Math.round(amp * Math.sin((2 * Math.PI * 220 * i) / rate)), i * 2);
    const fmt = Buffer.alloc(16);
    fmt.writeUInt16LE(1, 0); fmt.writeUInt16LE(1, 2); fmt.writeUInt32LE(rate, 4);
    fmt.writeUInt32LE(rate * 2, 8); fmt.writeUInt16LE(2, 12); fmt.writeUInt16LE(16, 14);
    const chunk = (id, b) => Buffer.concat([Buffer.from(id, 'latin1'), Buffer.from(Uint32Array.of(b.length).buffer), b]);
    const body = Buffer.concat([Buffer.from('WAVE'), chunk('fmt ', fmt), chunk('data', data)]);
    return Buffer.concat([Buffer.from('RIFF'), Buffer.from(Uint32Array.of(body.length).buffer), body]);
}

// The book of the fake host: sc-1 → anna, sc-2 → no voice of its own (always ready),
// sc-3 → anna + bob. A series has two candidates auto-1-1, auto-1-2 (host grammar).
const SCENES = { 'sc-1': ['anna'], 'sc-2': [], 'sc-3': ['anna', 'bob'] };

describe('gen v2 — auto voice reference (2.1.0)', function () {
    this.timeout(30000);
    let ctx; let o; let book; let pinned; let pinOnAccept; let planCalls; let planThrows; let planHook; let videoHook; let events;

    /** host planner: chunks of ready scenes, auto units of missing voices, skips of exhausted ones */
    async function planAudio(b, scope, layer, planCtx = {}) {
        if (layer === 'video') { if (videoHook) { const h = videoHook; videoHook = null; await h(); } return []; }
        if (layer !== 'audio') return [];
        planCalls.push({ scope, afterVoice: planCtx.afterVoice || null });
        if (planThrows) throw new Error('planner broke');
        const db = planCtx.db;
        const stateOf = async (voice) => {
            if (pinned.has(voice)) return { ok: true };
            const rows = (await db.query(
                `SELECT DISTINCT ON (unit_key) unit_key, status FROM gen_jobs
                 WHERE book_id = $1 AND chapter_id = '_voices' AND scene_id = $2 AND kind = 'voice_reference'
                 ORDER BY unit_key, created_at DESC`, [b.bookId, voice])).rows;
            const by = Object.fromEntries(rows.map((r) => [r.unit_key, r.status]));
            const live = rows.find((r) => r.status === 'queued' || r.status === 'running');
            if (live) return { live: true };   // like the host: join the live job (waits), never re-plan it
            const fin = (k) => by[k] === 'done' || by[k] === 'failed';
            if (!fin('auto-1-1')) return { unit: 'auto-1-1', fresh: true };
            if (!fin('auto-1-2')) return { unit: 'auto-1-2' };
            return { exhausted: true };
        };
        const scenes = Object.keys(SCENES).filter((sc) => scope.level === 'book' || (scope.level === 'scene' && scope.scene_id === sc)
            || (scope.level === 'scenes' && scope.scene_ids.includes(sc)));
        const out = { units: [], waits: [], skipped: [] };
        const waitOn = new Set();
        const autos = new Map();
        const exhausted = [];
        for (const sc of scenes) {
            const voices = SCENES[sc];
            if (planCtx.afterVoice && !voices.includes(planCtx.afterVoice)) continue;
            const st = {};
            for (const v of voices) st[v] = await stateOf(v);
            if (voices.some((v) => st[v].exhausted)) {
                if (!planCtx.afterVoice) exhausted.push(...voices.filter((v) => st[v].exhausted));
                out.skipped.push({ chapter_id: 'ch-1', scene_id: sc, reason: 'skipped_voice_auto_failed' });
                continue;
            }
            for (const v of voices) {
                // a transition never starts a series; it only continues one
                if (st[v].unit && !(planCtx.afterVoice && st[v].fresh)) autos.set(v, st[v].unit);
                if (st[v].live) waitOn.add(v);
            }
            if (voices.every((v) => st[v].ok)) {
                out.units.push({ chapter_id: 'ch-1', scene_id: sc, kind: 'audio_chunk', unit_key: '0001', scene_hash: `h-${sc}-${voices.join('+')}`, build_id: 'build-1', input: { text: sc } });
            }
        }
        if (exhausted.length) throw Object.assign(new Error('auto_exhausted'), { status: 409, code: 'auto_exhausted' });
        for (const v of waitOn) out.waits.push({ chapter_id: '_voices', scene_id: v });
        for (const [v, k] of autos) out.units.push({ chapter_id: '_voices', scene_id: v, kind: 'voice_reference', unit_key: k, build_id: 'build-1', input: { candidate_id: k } });
        // 2.1.1 race tests: something happens between this plan and the command's join
        if (!planCtx.afterVoice && planHook) { const h = planHook; planHook = null; await h(); }
        return out;
    }

    beforeEach(async () => {
        ctx = await setupDb();
        pinned = new Set(); pinOnAccept = new Map(); planCalls = []; planThrows = false; planHook = null; videoHook = null; events = [];
        const base = makePorts(ctx, {});
        const ports = {
            ...base.ports,
            planUnits: planAudio,
            artifactPath: (job) => (job.kind === 'voice_reference'
                ? path.join(ctx.outputDir, job.build_id, 'voices', job.scene_id, `${job.unit_key}.wav`)
                : base.ports.artifactPath(job)),
            // the host pins (or not) inside the acceptance — the voice stage sees it
            // 2.1.1: the scenes of a scope (sweeper safety net skipped_voice_wait_lost)
            scopeScenes: async (b, scope, layer) => (layer !== 'audio' ? [] : Object.keys(SCENES)
                .filter((sc) => scope.level === 'book' || (scope.level === 'scene' && scope.scene_id === sc)
                    || (scope.level === 'scenes' && scope.scene_ids.includes(sc)))
                .map((sc) => ({ chapter_id: 'ch-1', scene_id: sc }))),
            onArtifactPlaced: async (job) => { if (job.kind === 'voice_reference' && pinOnAccept.get(job.unit_key) !== false) pinned.add(job.scene_id); },
        };
        o = gen.createOrchestration({ pool: ctx.pool, ports, uploadSecret: SECRET, outputDir: ctx.outputDir, logger: { info: (line) => events.push(String(line)) } });
        book = await makeBook(ctx);
    });
    afterEach(async () => { o.stop(); await ctx.teardown(); });

    const audioCmd = (scope = { level: 'book' }, extra = {}) => o.createCommand({ ...book, kind: 'regenerate', layers: ['audio'], scope, ...extra });
    const jobs = async () => (await ctx.q(`SELECT job_id, kind, scene_id, unit_key, status FROM gen_jobs ORDER BY created_at`)).rows;
    const linked = async (commandId) => (await ctx.q(
        `SELECT j.kind, j.scene_id, j.unit_key FROM gen_command_jobs l JOIN gen_jobs j ON j.job_id = l.job_id
         WHERE l.command_id = $1 ORDER BY j.kind, j.scene_id, j.unit_key`, [commandId])).rows.map((r) => `${r.kind}:${r.scene_id}:${r.unit_key}`);
    let worker;
    const claimAuto = async () => {
        worker = worker || await makeWorker(ctx, { workspaceId: book.workspaceId });
        // only the voice jobs are claimable here (chunks are not under test)
        await ctx.q(`UPDATE gen_jobs SET not_before = now() + interval '1 hour' WHERE kind <> 'voice_reference' AND status = 'queued'`);
        const { task } = await o.claim({ workerId: worker, workerType: 'audio', mode: 'private', workspaceId: book.workspaceId });
        assert.ok(task && task.kind === 'voice_reference', 'a voice_reference task to claim');
        return task;
    };

    it('the command waits: ready scenes now, an auto job for the missing voice, its scenes after the pin', async () => {
        const r = await audioCmd();
        assert.equal(r.status, 'active');
        assert.deepEqual((await jobs()).map((j) => `${j.kind}:${j.scene_id}:${j.unit_key}`).sort(),
            ['audio_chunk:sc-2:0001', 'voice_reference:anna:auto-1-1', 'voice_reference:bob:auto-1-1']);
        assert.deepEqual(r.summary, { jobs_created: 3, joined: 0, skipped_ready: 0 });

        const t = await claimAuto();
        assert.equal(t.unit_key, 'auto-1-1');
        const acc = await o.acceptResult(t.job_id, t.attempt, t.upload_token, streamOf(wav()));
        assert.equal(acc.status, 200);
        // anna pinned → sc-1 planned; sc-3 still waits for bob (no chunk, no skip)
        assert.equal(acc.stage_jobs_created, 1);
        assert.deepEqual(planCalls.at(-1).afterVoice, t.scene_id);
        const l = await linked(r.command_id);
        assert.ok(l.includes(`audio_chunk:sc-1:0001`) || l.includes(`audio_chunk:sc-3:0001`));
        // the command is still active (bob live) — the sweeper does not finish it
        await o.sweepOnce();
        assert.equal((await ctx.q(`SELECT status FROM gen_commands WHERE command_id = $1`, [r.command_id])).rows[0].status, 'active');

        const t2 = await claimAuto();
        await o.acceptResult(t2.job_id, t2.attempt, t2.upload_token, streamOf(wav()));
        assert.deepEqual((await linked(r.command_id)).filter((x) => x.startsWith('audio_chunk')).sort(),
            ['audio_chunk:sc-1:0001', 'audio_chunk:sc-2:0001', 'audio_chunk:sc-3:0001']);
        assert.equal(await count(ctx, `SELECT count(*) AS n FROM gen_command_skips`), 0);
    });

    it('a rejected candidate → the next one; the series exhausted → scenes skipped with a reason, command finishes', async () => {
        const r = await audioCmd({ level: 'scene', scene_id: 'sc-1' });
        pinOnAccept.set('auto-1-1', false);                         // verdict retry_needed: host does not pin
        const t1 = await claimAuto();
        const a1 = await o.acceptResult(t1.job_id, t1.attempt, t1.upload_token, streamOf(wav()));
        assert.equal(a1.stage_jobs_created, 1);                     // auto-1-2
        const t2 = await claimAuto();
        assert.equal(t2.unit_key, 'auto-1-2');
        // the second candidate fails for good (deterministic — no retry): the voice stage runs on the failure
        const f = await o.acceptError(t2.job_id, t2.attempt, t2.upload_token, { error_class: 'deterministic', reason: 'boom' });
        assert.equal(f.status, 200);
        assert.equal(f.job_status, 'failed');
        const skips = (await ctx.q(`SELECT scene_id, reason FROM gen_command_skips WHERE command_id = $1`, [r.command_id])).rows;
        assert.deepEqual(skips, [{ scene_id: 'sc-1', reason: 'skipped_voice_auto_failed' }]);
        assert.equal(await count(ctx, `SELECT count(*) AS n FROM gen_jobs WHERE kind = 'audio_chunk'`), 0);
        await o.sweepOnce();
        const c = (await ctx.q(`SELECT status FROM gen_commands WHERE command_id = $1`, [r.command_id])).rows[0];
        assert.equal(c.status, 'partial');                          // one candidate done, one failed
        const p = await o.progress(book.bookId, { finishedWithinMs: 60000 });
        const mine = p.commands.find((x) => x.command_id === r.command_id);
        assert.deepEqual(mine.skipped, { skipped_voice_auto_failed: ['sc-1'] });
    });

    it('a failed attempt that is retried does not run the voice stage', async () => {
        await audioCmd({ level: 'scene', scene_id: 'sc-1' });
        const t1 = await claimAuto();
        const calls = planCalls.length;
        const f = await o.acceptError(t1.job_id, t1.attempt, t1.upload_token, { error_class: 'transient', reason: 'lost' });
        assert.equal(f.job_status, 'queued');
        assert.equal(planCalls.length, calls);
    });

    it('two commands share ONE auto job per voice; its stage plans for both, each on its own scope', async () => {
        const a = await audioCmd({ level: 'scene', scene_id: 'sc-1' });
        const b = await audioCmd({ level: 'book' });
        assert.equal(b.summary.joined, 1);                          // anna auto-1-1 of command a
        assert.equal(await count(ctx, `SELECT count(*) AS n FROM gen_jobs WHERE kind = 'voice_reference' AND scene_id = 'anna'`), 1);
        assert.ok((await linked(a.command_id)).includes('voice_reference:anna:auto-1-1'));
        assert.ok((await linked(b.command_id)).includes('voice_reference:anna:auto-1-1'));
        let t = await claimAuto();
        if (t.scene_id !== 'anna') { await o.acceptResult(t.job_id, t.attempt, t.upload_token, streamOf(wav())); t = await claimAuto(); }
        await o.acceptResult(t.job_id, t.attempt, t.upload_token, streamOf(wav()));
        assert.equal(await count(ctx, `SELECT count(*) AS n FROM gen_jobs WHERE kind = 'audio_chunk' AND scene_id = 'sc-1'`), 1);
        assert.ok((await linked(a.command_id)).includes('audio_chunk:sc-1:0001'));
        assert.ok((await linked(b.command_id)).includes('audio_chunk:sc-1:0001'));
    });

    it('«Стоп»: a cancelled command plans nothing after the voice; a shared auto job keeps running for the other', async () => {
        const a = await audioCmd({ level: 'scene', scene_id: 'sc-1' });
        const b = await audioCmd({ level: 'scene', scene_id: 'sc-1' });
        const s1 = await o.cancel({ commandId: a.command_id });
        assert.equal(s1.jobs_cancelled, 0);                         // b still waits for it
        assert.equal(s1.kept_shared, 1);
        const t = await claimAuto();
        await o.acceptResult(t.job_id, t.attempt, t.upload_token, streamOf(wav()));
        assert.ok(!(await linked(a.command_id)).includes('audio_chunk:sc-1:0001'));
        assert.ok((await linked(b.command_id)).includes('audio_chunk:sc-1:0001'));
        // the pin stays (owner В7) — the host's business; and stopping b cancels its jobs
        const s2 = await o.cancel({ commandId: b.command_id });
        assert.equal(s2.jobs_cancelled, 1);
    });

    it('«Стоп» of the only command cancels the auto job; no voice stage, the command is cancelled', async () => {
        const a = await audioCmd({ level: 'scene', scene_id: 'sc-1' });
        const s = await o.cancel({ commandId: a.command_id });
        assert.equal(s.jobs_cancelled, 1);
        assert.equal((await jobs())[0].status, 'cancelled');
        const n = planCalls.length;
        await o.sweepOnce();
        assert.equal(planCalls.length, n);
        assert.equal((await ctx.q(`SELECT status FROM gen_commands WHERE command_id = $1`, [a.command_id])).rows[0].status, 'cancelled');
    });

    it('a host 409 at planning rolls the command back (no rows)', async () => {
        const r = await audioCmd({ level: 'scene', scene_id: 'sc-1' });
        pinOnAccept.set('auto-1-1', false); pinOnAccept.set('auto-1-2', false);
        for (let i = 0; i < 2; i += 1) { const t = await claimAuto(); await o.acceptResult(t.job_id, t.attempt, t.upload_token, streamOf(wav())); }
        await o.sweepOnce();
        assert.equal((await ctx.q(`SELECT status FROM gen_commands WHERE command_id = $1`, [r.command_id])).rows[0].status, 'done');
        const before = await count(ctx, `SELECT count(*) AS n FROM gen_commands`);
        await assert.rejects(audioCmd({ level: 'scene', scene_id: 'sc-1' }), (e) => e.status === 409 && e.code === 'auto_exhausted');
        assert.equal(await count(ctx, `SELECT count(*) AS n FROM gen_commands`), before);
    });

    it('a planner error in the voice stage is logged, the acceptance still commits', async () => {
        await audioCmd({ level: 'scene', scene_id: 'sc-1' });
        const t = await claimAuto();
        planThrows = true;
        const acc = await o.acceptResult(t.job_id, t.attempt, t.upload_token, streamOf(wav()));
        assert.equal(acc.status, 200);
        assert.equal(acc.stage_jobs_created, 0);
        assert.equal((await ctx.q(`SELECT status FROM gen_jobs WHERE job_id = $1`, [t.job_id])).rows[0].status, 'done');
    });

    it('checkUnit: an auto voice unit is allowed only in the audio layer of a non-voice command', async () => {
        const mk = (unit, layers) => gen.createOrchestration({
            pool: ctx.pool, uploadSecret: SECRET, outputDir: ctx.outputDir,
            ports: { ...makePorts(ctx, {}).ports, planUnits: async (b, s, layer) => (layer === layers[0] ? [unit] : []) },
        });
        const auto = { chapter_id: '_voices', scene_id: 'a', kind: 'voice_reference', unit_key: 'auto-1-1', build_id: 'b', input: {} };
        const ok = mk(auto, ['audio']);
        const bad = mk({ ...auto, unit_key: 'c1' }, ['audio']);
        const img = mk(auto, ['image']);
        try {
            const r = await ok.createCommand({ ...book, scope: { level: 'book' }, layers: ['audio'] });
            assert.equal(r.summary.jobs_created, 1);
            await assert.rejects(bad.createCommand({ ...book, scope: { level: 'book' }, layers: ['audio'] }), (e) => e.code === 'bad_plan');
            await assert.rejects(img.createCommand({ ...book, scope: { level: 'book' }, layers: ['image'] }), (e) => e.code === 'bad_plan');
        } finally { ok.stop(); bad.stop(); img.stop(); }
    });

    // ── 2.1.1: the join race (reports/2026-12-06/auto-voice-reference-stage1.md) ──

    it('race: the auto job is ACCEPTED between the plan and the join → the command plans the voice scenes itself', async () => {
        const a = await audioCmd({ level: 'scene', scene_id: 'sc-1' });
        const t = await claimAuto();
        planHook = async () => {                                     // b saw anna live; now it is accepted and pinned
            const acc = await o.acceptResult(t.job_id, t.attempt, t.upload_token, streamOf(wav()));
            assert.equal(acc.status, 200);
        };
        const b = await audioCmd({ level: 'scene', scene_id: 'sc-1' });
        assert.equal(planHook, null, 'the hook ran');
        assert.ok((await linked(a.command_id)).includes('audio_chunk:sc-1:0001'), 'the voice stage of a');
        assert.ok((await linked(b.command_id)).includes('audio_chunk:sc-1:0001'), 'b got the scene of the voice');
        assert.equal(await count(ctx, `SELECT count(*) AS n FROM gen_jobs WHERE kind = 'audio_chunk' AND scene_id = 'sc-1'`), 1);
        assert.deepEqual(planCalls.at(-1), { scope: { level: 'scene', scene_id: 'sc-1' }, afterVoice: 'anna' });
        assert.ok(events.some((e) => e.includes('voice-wait') && e.includes('resolved_at_join') && e.includes('voice=anna')), events.join('\n'));
        await o.sweepOnce();
        assert.equal((await ctx.q(`SELECT status FROM gen_commands WHERE command_id = $1`, [b.command_id])).rows[0].status, 'active');
    });

    it('race: the auto job FAILS for good between the plan and the join → skipped_voice_auto_failed for the command', async () => {
        const a = await audioCmd({ level: 'scene', scene_id: 'sc-1' });
        pinOnAccept.set('auto-1-1', false);
        const t1 = await claimAuto();
        await o.acceptResult(t1.job_id, t1.attempt, t1.upload_token, streamOf(wav()));   // → auto-1-2
        const t2 = await claimAuto();
        assert.equal(t2.unit_key, 'auto-1-2');
        planHook = async () => {
            const f = await o.acceptError(t2.job_id, t2.attempt, t2.upload_token, { error_class: 'deterministic', reason: 'boom' });
            assert.equal(f.job_status, 'failed');
        };
        const b = await audioCmd({ level: 'scene', scene_id: 'sc-1' });
        assert.equal(planHook, null, 'the hook ran');
        const skipsOf = async (id) => (await ctx.q(`SELECT scene_id, reason FROM gen_command_skips WHERE command_id = $1`, [id])).rows;
        assert.deepEqual(await skipsOf(a.command_id), [{ scene_id: 'sc-1', reason: 'skipped_voice_auto_failed' }]);
        assert.deepEqual(await skipsOf(b.command_id), [{ scene_id: 'sc-1', reason: 'skipped_voice_auto_failed' }]);
        assert.deepEqual(b.summary.skipped_voice_auto_failed, ['sc-1']);
        await o.sweepOnce();
        assert.equal((await ctx.q(`SELECT status FROM gen_commands WHERE command_id = $1`, [b.command_id])).rows[0].status, 'done');
    });

    it('race: an acceptance that starts after the join waits for the joining command and then plans for it too', async () => {
        await audioCmd({ level: 'scene', scene_id: 'sc-1' });
        const t = await claimAuto();
        let accP = null; let settled = false;
        videoHook = async () => {                                    // b has joined anna's job, not committed yet
            accP = o.acceptResult(t.job_id, t.attempt, t.upload_token, streamOf(wav())).finally(() => { settled = true; });
            await new Promise((res) => setTimeout(res, 400));
            assert.equal(settled, false, 'the acceptance waits for the voice lock of the joining command');
        };
        const b = await o.createCommand({ ...book, kind: 'regenerate', layers: ['audio', 'video'], scope: { level: 'scene', scene_id: 'sc-1' } });
        assert.ok(accP, 'the hook ran');
        assert.equal((await accP).status, 200);
        assert.ok((await linked(b.command_id)).includes('audio_chunk:sc-1:0001'), 'the voice stage saw b');
    });

    it('safety net: an audio command finishing without work or a skip for a scene gets skipped_voice_wait_lost', async () => {
        const a = await audioCmd({ level: 'scene', scene_id: 'sc-1' });
        const t = await claimAuto();
        planThrows = true;                                           // the voice stage plans nothing (logged)
        await o.acceptResult(t.job_id, t.attempt, t.upload_token, streamOf(wav()));
        await o.sweepOnce();
        const c = (await ctx.q(`SELECT status FROM gen_commands WHERE command_id = $1`, [a.command_id])).rows[0];
        assert.equal(c.status, 'done');
        assert.deepEqual((await ctx.q(`SELECT scene_id, reason FROM gen_command_skips WHERE command_id = $1`, [a.command_id])).rows,
            [{ scene_id: 'sc-1', reason: 'skipped_voice_wait_lost' }]);
        assert.ok(events.some((e) => e.includes('voice_wait_lost') && e.includes('scenes=sc-1')), events.join('\n'));
        const p = await o.progress(book.bookId, { finishedWithinMs: 60000 });
        assert.deepEqual(p.commands.find((x) => x.command_id === a.command_id).skipped, { skipped_voice_wait_lost: ['sc-1'] });
    });

    it('safety net: not applied to a command a stop cancelled jobs of, nor when every scene is covered', async () => {
        const a = await audioCmd({ level: 'scene', scene_id: 'sc-1' });
        await o.cancel({ bookId: book.bookId, layer: 'audio' });   // the layer stop keeps the command active
        await o.sweepOnce();
        assert.equal(await count(ctx, `SELECT count(*) AS n FROM gen_command_skips WHERE command_id = '${a.command_id}'`), 0);
        pinned.add('anna'); pinned.add('bob');
        const b = await audioCmd({ level: 'book' });
        await ctx.q(`UPDATE gen_jobs SET status = 'done', finished_at = now() WHERE command_id = $1`, [b.command_id]);
        await o.sweepOnce();
        assert.equal(await count(ctx, `SELECT count(*) AS n FROM gen_command_skips WHERE command_id = '${b.command_id}'`), 0);
    });
});
