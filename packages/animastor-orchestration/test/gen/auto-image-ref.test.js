'use strict';

// 2.3.0 — auto image reference (animastor-docs architecture/IMAGE_REFERENCES.md §5, stage 2): an
// image command plans image_reference units `auto-…` for the references its frames lack; the frames
// are planned by the stage after the auto job is accepted (the host pinned) or failed for good.

const assert = require('node:assert/strict');
const path = require('path');
const gen = require('../../src/gen');
const { setupDb, makePorts, makeBook, makeWorker, streamOf, count, noisePng, SECRET } = require('./helpers');

// frames of the fake book: key → the reference (hero.look) it needs, null — none.
// anna.red is made from the portrait anna.base: while the base is missing, the base is planned.
const FRAMES = {
    'sc-1': { 'iu-1': null, 'iu-2': 'anna.base' },
    'sc-2': { 'iu-1': 'anna.red' },
    'sc-3': { 'iu-1': null },
};
const PARENT = { 'anna.red': 'anna.base' };

describe('gen v2 — auto image reference (2.3.0)', function () {
    this.timeout(30000);
    let ctx; let o; let book; let pinned; let seen; let noPin; let failedCalls; let planHook; let planThrows; let events; let worker;

    async function planImages(b, scope, layer, c = {}) {
        if (layer !== 'image') return [];
        seen.push({ kind: c.kind, afterRef: c.afterRef || null, afterUnit: c.afterUnit || null, force: c.force, layers: c.layers });
        if (c.afterRef && planThrows) throw new Error('planner broke');
        const stateOf = async (key) => {
            if (pinned.has(key)) return { ok: true };
            if (PARENT[key] && !pinned.has(PARENT[key])) return stateOf(PARENT[key]);
            const rows = (await c.db.query(
                `SELECT DISTINCT ON (unit_key) unit_key, status FROM gen_jobs WHERE book_id = $1 AND scene_id = $2
                   AND kind = 'image_reference' ORDER BY unit_key, created_at DESC`, [b.bookId, key])).rows;
            if (rows.some((r) => r.status === 'queued' || r.status === 'running')) return { live: key };
            const fin = (k) => rows.some((r) => r.unit_key === k && ['done', 'failed'].includes(r.status));
            if (!fin('auto-1-1')) return { unit: 'auto-1-1', key };
            if (!fin('auto-1-2')) return { unit: 'auto-1-2', key };
            return { exhausted: key };
        };
        const out = { units: [], waits: [], skipped: [] };
        const autos = new Map(); const waits = new Set();
        for (const [sc, frames] of Object.entries(FRAMES)) {
            if (scope.level === 'scene' && scope.scene_id !== sc) continue;
            const hashOf = (k, key) => (key ? `${k}:${pinned.has(key) ? 'ref' : 'none'}` : k);
            const parts = Object.entries(frames).map(([k, key]) => ({ unit_key: k, part_hash: hashOf(k, key) }));
            for (const [k, key] of Object.entries(frames)) {
                if (c.afterRef && !(key && (key === c.afterRef || PARENT[key] === c.afterRef))) continue;
                const st = key ? await stateOf(key) : { ok: true };
                if (st.exhausted) { out.skipped.push({ chapter_id: 'ch-1', scene_id: sc, reason: 'skipped_image_reference_failed' }); continue; }
                if (st.live) { waits.add(st.live); continue; }
                if (st.unit) { autos.set(st.key, st.unit); continue; }
                out.units.push({
                    chapter_id: 'ch-1', scene_id: sc, kind: 'iu_image', unit_key: k, build_id: 'build-1', scene_hash: `h-${sc}-${parts.map((p) => p.part_hash)}`,
                    input: { part_hash: hashOf(k, key), scene_parts: parts, asset_meta: { image_profile: 'reference', kind: 'hacked', refs: key ? [key] : [] } },
                });
            }
        }
        for (const k of waits) out.waits.push({ chapter_id: '_image_refs', scene_id: k });
        for (const [k, u] of autos) out.units.push({ chapter_id: '_image_refs', scene_id: k, kind: 'image_reference', unit_key: u, build_id: 'build-1', input: {} });
        if (!c.afterRef && planHook) { const h = planHook; planHook = null; await h(); }
        return out;
    }

    beforeEach(async () => {
        ctx = await setupDb();
        pinned = new Set(); seen = []; noPin = new Set(); failedCalls = []; planHook = null; planThrows = false; events = []; worker = null;
        const base = makePorts(ctx, {});
        const pinSecond = (job) => { if (job.unit_key === 'auto-1-2' && !noPin.has(job.scene_id)) pinned.add(job.scene_id); };
        const ports = {
            ...base.ports,
            planUnits: planImages,
            artifactPath: (job) => path.join(ctx.outputDir, job.build_id, `${job.kind}_${job.scene_id}_${job.unit_key}.png`),
            scopeScenes: async (b, scope, layer) => (layer === 'image' ? Object.keys(FRAMES)
                .filter((sc) => scope.level === 'book' || scope.scene_id === sc).map((sc) => ({ chapter_id: 'ch-1', scene_id: sc })) : []),
            onArtifactPlaced: async (job) => { if (job.kind === 'image_reference') pinSecond(job); },
            onJobFailed: async (job, c) => {
                failedCalls.push([job.kind, job.unit_key, typeof c.db.query]);
                if (job.kind === 'image_reference') pinSecond(job);
                if (job.unit_key === 'iu-1') await c.db.query('SELECT broken');
            },
        };
        o = gen.createOrchestration({ pool: ctx.pool, ports, uploadSecret: SECRET, outputDir: ctx.outputDir, logger: { info: (l) => events.push(String(l)) } });
        book = await makeBook(ctx);
    });
    afterEach(async () => { o.stop(); await ctx.teardown(); });

    const cmd = (scope = { level: 'book' }, extra = {}) => o.createCommand({ ...book, kind: 'regenerate', layers: ['image'], scope, ...extra });
    const claim = async (kind) => {
        worker = worker || await makeWorker(ctx, { workspaceId: book.workspaceId, type: 'image' });
        await ctx.q(`UPDATE gen_jobs SET not_before = CASE WHEN kind = $1 THEN now() - interval '1 second' ELSE now() + interval '1 hour' END WHERE status = 'queued'`, [kind]);
        return (await o.claim({ workerId: worker, workerType: 'image', mode: 'private', workspaceId: book.workspaceId })).task;
    };
    let seed = 0;
    const accept = (t) => { seed += 1; return o.acceptResult(t.job_id, t.attempt, t.upload_token, streamOf(noisePng(64, 48, seed))); };
    const series = async (key) => {
        for (const k of ['auto-1-1', 'auto-1-2']) {
            const t = await claim('image_reference');
            assert.deepEqual([t.scene_id, t.unit_key], [key, k]);
            assert.equal((await accept(t)).status, 200);
        }
    };
    const frames = async () => (await ctx.q(`SELECT scene_id || ':' || unit_key AS k FROM gen_jobs WHERE kind = 'iu_image' ORDER BY 1`)).rows.map((r) => r.k);

    it('frames without references now; portrait → look reference → the rest of the frames; scenes complete', async () => {
        const r = await cmd();
        assert.deepEqual(await frames(), ['sc-1:iu-1', 'sc-3:iu-1']);
        assert.equal(r.summary.jobs_created, 3);
        await series('anna.base');
        assert.deepEqual(await frames(), ['sc-1:iu-1', 'sc-1:iu-2', 'sc-3:iu-1']);
        assert.deepEqual(seen.slice(1).map((x) => [x.afterRef, x.afterUnit]), [['anna.base', 'auto-1-1'], ['anna.base', 'auto-1-2']]);
        // the frame of sc-1 planned BEFORE the reference is still queued: it got the new manifest
        const inp = (await ctx.q(`SELECT input FROM gen_jobs WHERE scene_id = 'sc-1' AND unit_key = 'iu-1'`)).rows[0].input;
        assert.deepEqual(inp.scene_parts, [{ unit_key: 'iu-1', part_hash: 'iu-1' }, { unit_key: 'iu-2', part_hash: 'iu-2:ref' }]);
        await series('anna.red');
        assert.deepEqual(await frames(), ['sc-1:iu-1', 'sc-1:iu-2', 'sc-2:iu-1', 'sc-3:iu-1']);
        for (let t = await claim('iu_image'); t; t = await claim('iu_image')) await accept(t);
        const assets = (await ctx.q(`SELECT scene_id, status, metadata FROM scene_assets ORDER BY scene_id`)).rows;
        assert.deepEqual(assets.map((a) => [a.scene_id, a.status]), [['sc-1', 'ready'], ['sc-2', 'ready'], ['sc-3', 'ready']]);
        const part = assets[1].metadata.gen_parts['iu-1'];
        assert.deepEqual([part.image_profile, part.refs, part.kind], ['reference', ['anna.red'], 'iu_image']);   // asset_meta; core fields win
        await o.sweepOnce();
        assert.equal((await ctx.q(`SELECT status FROM gen_commands`)).rows[0].status, 'done');
        assert.equal(await count(ctx, `SELECT count(*) AS n FROM gen_command_skips`), 0);
    });

    it('the stage does not plan again what is ready (no force); with force it does, and ctx carries force and layers', async () => {
        await cmd({ level: 'scene', scene_id: 'sc-1' });
        assert.deepEqual([seen[0].force, seen[0].layers], [false, ['image']]);
        await ctx.q(`INSERT INTO scene_assets (book_id, chapter_id, scene_id, asset_type, build_id, status, metadata)
                     VALUES ($1, 'ch-1', 'sc-1', 'image', 'build-1', 'pending', '{"gen_parts":{"iu-2":{"part_hash":"iu-2:ref"}}}')`, [book.bookId]);
        await series('anna.base');
        assert.deepEqual(await frames(), ['sc-1:iu-1']);
        pinned.clear();
        await ctx.q(`DELETE FROM gen_command_jobs`); await ctx.q(`DELETE FROM gen_jobs`);
        await cmd({ level: 'scene', scene_id: 'sc-1' }, { force: true });
        await series('anna.base');
        assert.equal(seen.at(-1).force, true);
        assert.deepEqual(await frames(), ['sc-1:iu-1', 'sc-1:iu-2']);
    });

    it('the last candidate fails for good: onJobFailed may pin the best one → frames; an error in the port is undone', async () => {
        await cmd({ level: 'scene', scene_id: 'sc-1' });
        await accept(await claim('image_reference'));
        const t = await claim('image_reference');
        const f = await o.acceptError(t.job_id, t.attempt, t.upload_token, { error_class: 'deterministic', reason: 'boom' });
        assert.equal(f.job_status, 'failed');
        assert.deepEqual(failedCalls, [['image_reference', 'auto-1-2', 'function']]);
        assert.deepEqual(await frames(), ['sc-1:iu-1', 'sc-1:iu-2']);
        const u = await claim('iu_image');
        assert.equal(u.unit_key, 'iu-1');
        assert.equal((await o.acceptError(u.job_id, u.attempt, u.upload_token, { error_class: 'deterministic' })).job_status, 'failed');
        assert.ok(events.some((l) => l.includes('on_job_failed_failed')));
    });

    it('nothing pinned after the series → its scenes are skipped with a reason, the rest is made', async () => {
        noPin.add('anna.base');
        const r = await cmd();
        await series('anna.base');
        assert.deepEqual(await frames(), ['sc-1:iu-1', 'sc-3:iu-1']);
        assert.deepEqual((await ctx.q(`SELECT scene_id, reason FROM gen_command_skips WHERE command_id = $1 ORDER BY 1`, [r.command_id])).rows,
            [{ scene_id: 'sc-1', reason: 'skipped_image_reference_failed' }, { scene_id: 'sc-2', reason: 'skipped_image_reference_failed' }]);
    });

    it('two commands share ONE series; «Стоп» of one leaves it to the other', async () => {
        const a = await cmd({ level: 'scene', scene_id: 'sc-1' });
        const b = await cmd({ level: 'scene', scene_id: 'sc-2' });
        assert.equal(b.summary.joined, 1);
        assert.equal(await count(ctx, `SELECT count(*) AS n FROM gen_jobs WHERE kind = 'image_reference'`), 1);
        const c = await o.cancel({ commandId: a.command_id });
        assert.equal(c.kept_shared, 1);
        await series('anna.base');
        assert.deepEqual((await frames()).includes('sc-1:iu-2'), false);       // the stopped command plans nothing
        await series('anna.red');
        assert.ok((await frames()).includes('sc-2:iu-1'));
    });

    it('race: the series ends between the plan and the join → the command plans the frames itself', async () => {
        await cmd({ level: 'scene', scene_id: 'sc-2' });
        await accept(await claim('image_reference'));
        const t = await claim('image_reference');
        planHook = async () => { await accept(t); };
        const b = await cmd({ level: 'scene', scene_id: 'sc-1' });
        assert.ok(events.some((l) => l.includes('image-ref-wait') && l.includes('resolved_at_join')));
        assert.deepEqual((await ctx.q(`SELECT j.unit_key FROM gen_jobs j JOIN gen_command_jobs l USING (job_id)
            WHERE l.command_id = $1 AND j.kind = 'iu_image' ORDER BY 1`, [b.command_id])).rows.map((x) => x.unit_key), ['iu-1', 'iu-2']);
    });

    it('a planner error in the stage is logged, the acceptance commits; the sweeper names the lost scenes', async () => {
        await cmd({ level: 'scene', scene_id: 'sc-1' });
        await accept(await claim('iu_image'));
        planThrows = true;
        assert.equal((await accept(await claim('image_reference'))).status, 200);
        assert.ok(events.some((l) => l.includes('image_ref_stage_plan_failed')));
        await o.sweepOnce();
        assert.deepEqual((await ctx.q(`SELECT scene_id, reason FROM gen_command_skips`)).rows, [{ scene_id: 'sc-1', reason: 'skipped_image_reference_wait_lost' }]);
    });

    it('a manual image_reference series does not plan the frames of other commands; checkUnit allows only auto-… units', async () => {
        await ctx.q(`SELECT 1`);
        const mk = (u) => gen.createOrchestration({
            pool: ctx.pool, uploadSecret: SECRET, outputDir: ctx.outputDir, ports: { ...makePorts(ctx, {}).ports, planUnits: async () => [u] },
        });
        const unit = (k) => ({ chapter_id: '_image_refs', scene_id: 'anna.base', kind: 'image_reference', unit_key: k, build_id: 'b', input: {} });
        const send = (x, layers) => x.createCommand({ ...book, kind: 'regenerate', layers, scope: { level: 'book' } });
        await assert.rejects(send(mk(unit('m-1-1')), ['image']), (e) => e.code === 'bad_plan');
        await assert.rejects(send(mk(unit('auto-1-1')), ['audio']), (e) => e.code === 'bad_plan');
        assert.equal((await send(mk(unit('auto-1-1')), ['image'])).summary.jobs_created, 1);
    });
});
