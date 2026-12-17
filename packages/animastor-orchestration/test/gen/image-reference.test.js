'use strict';

// 2.2.0 — kind image_reference (animastor-docs architecture/IMAGE_REFERENCES.md §5, stage 1):
// a portrait candidate of a (hero, look) on gpu:image, not a scene asset; an image_reference
// command plans candidates one after another — the series stage plans the next one after
// the acceptance or the final failure of the previous one (Р14).

const assert = require('node:assert/strict');
const path = require('path');
const gen = require('../../src/gen');
const { setupDb, makePorts, makeBook, makeWorker, streamOf, noisePng, makePng, SECRET } = require('./helpers');

describe('gen v2 — image_reference (2.2.0)', function () {
    this.timeout(30000);
    let ctx; let o; let book; let planned; let placed; let nextOf; let base;

    const unitOf = (look, key) => ({
        chapter_id: '_image_refs', scene_id: `anna.${look}`, kind: 'image_reference',
        unit_key: key, build_id: 'build-1', input: { candidate_id: key },
    });

    beforeEach(async () => {
        ctx = await setupDb();
        planned = []; placed = [];
        // series: m1 → m2 (host decides; here: after m1 comes m2, after m2 nothing)
        nextOf = { m1: 'm2' };
        base = makePorts(ctx, { 'ch-1': { 'sc-1': 1 } });
        const ports = {
            ...base.ports,
            planUnits: async (b, scope, layer, planCtx) => {
                planned.push({ scope, layer, kind: planCtx && planCtx.kind, afterRef: planCtx && planCtx.afterRef, afterUnit: planCtx && planCtx.afterUnit });
                if (planCtx && planCtx.kind === 'image_reference') {
                    const look = scope.image.look;
                    if (planCtx.afterUnit) {
                        const n = nextOf[planCtx.afterUnit];
                        return n ? [unitOf(look, n)] : [];
                    }
                    return [unitOf(look, 'm1')];
                }
                return base.ports.planUnits(b, scope, layer);
            },
            artifactPath: (job) => (job.kind === 'image_reference'
                ? path.join(ctx.outputDir, job.build_id, 'refs', 'images', 'anna', `${job.scene_id.split('.')[1]}.${job.unit_key}.png`)
                : base.ports.artifactPath(job)),
            onArtifactPlaced: async (job, finalPath) => { placed.push({ kind: job.kind, unit_key: job.unit_key, finalPath }); },
        };
        o = gen.createOrchestration({ pool: ctx.pool, ports, uploadSecret: SECRET, outputDir: ctx.outputDir });
        book = await makeBook(ctx);
    });
    afterEach(async () => { o.stop(); await ctx.teardown(); });

    const imageCmd = (extra = {}) => o.createCommand({
        ...book, kind: 'image_reference', layers: ['image'],
        scope: { level: 'book', image: { character_id: 'anna', look: 'base' } }, ...extra,
    });
    const claimImage = async () => {
        const w = await makeWorker(ctx, { workspaceId: book.workspaceId, type: 'image' });
        return (await o.claim({ workerId: w, workerType: 'image', mode: 'private', workspaceId: book.workspaceId })).task;
    };

    it('creates ONE image_reference job on gpu:image (layer image), planCtx.kind passed, scope.image stored', async () => {
        const r = await imageCmd({ clientActionId: 'i1' });
        assert.deepEqual(r.summary, { jobs_created: 1, joined: 0, skipped_ready: 0 });
        assert.deepEqual(planned.map((p) => [p.kind, p.layer]), [['image_reference', 'image']]);
        const rows = (await ctx.q(`SELECT kind, executor, layer, chapter_id, scene_id, unit_key FROM gen_jobs`)).rows;
        assert.deepEqual(rows.map((x) => [x.kind, x.executor, x.layer, x.chapter_id, x.scene_id, x.unit_key]),
            [['image_reference', 'gpu:image', 'image', '_image_refs', 'anna.base', 'm1']]);
        const c = (await ctx.q(`SELECT kind, layers, scope FROM gen_commands`)).rows[0];
        assert.equal(c.kind, 'image_reference');
        assert.deepEqual(c.layers, ['image']);
        assert.deepEqual(c.scope.image, { character_id: 'anna', look: 'base' });
    });

    it('ignores the book layer-config; validates layers and scope', async () => {
        const r = await imageCmd({ enabledLayers: [] });
        assert.equal(r.summary.jobs_created, 1);
        await assert.rejects(imageCmd({ layers: ['audio'] }), (e) => e.status === 400 && /layers must be \['image'\]/.test(e.message));
        await assert.rejects(imageCmd({ layers: ['image', 'video'] }), (e) => e.status === 400);
        await assert.rejects(imageCmd({ scope: { level: 'scene', scene_id: 'x', image: {} } }), (e) => e.status === 400);
        await assert.rejects(imageCmd({ scope: { level: 'book' } }), (e) => e.status === 400 && /scope\.image/.test(e.message));
        await assert.rejects(imageCmd({ scope: { level: 'book', image: { pad: 'x'.repeat(17 * 1024) } } }), (e) => e.status === 400);
    });

    it('a regenerate command may not plan image_reference units; an image_reference command plans nothing else', async () => {
        const mk = (units) => gen.createOrchestration({
            pool: ctx.pool, uploadSecret: SECRET, outputDir: ctx.outputDir,
            ports: { ...makePorts(ctx, {}).ports, planUnits: async () => units },
        });
        const a = mk([unitOf('base', 'm-1-1')]);   // 2.3.0: only auto-… units are allowed there
        const b = mk([{ chapter_id: 'ch-1', scene_id: 'sc-1', kind: 'iu_image', unit_key: 'u', build_id: 'b', input: {} }]);
        try {
            await assert.rejects(a.createCommand({ ...book, kind: 'regenerate', scope: { level: 'book' }, layers: ['image'] }), (e) => e.code === 'bad_plan');
            await assert.rejects(b.createCommand({ ...book, kind: 'image_reference', scope: { level: 'book', image: {} }, layers: ['image'] }), (e) => e.code === 'bad_plan');
        } finally { a.stop(); b.stop(); }
    });

    it('claim on an image worker → task with 15 min timeout; a PNG is accepted, placed, NO scene_assets row', async () => {
        nextOf = {};
        await imageCmd();
        const task = await claimImage();
        assert.equal(task.kind, 'image_reference');
        assert.equal(task.timeout_ms, 15 * 60000);
        assert.ok(gen.defaults.timeoutFor('image_reference') >= 300000, 'IMAGE_REFERENCES §4.4: ≥ 5 min');
        assert.ok(gen.defaults.timeoutFor('iu_image') >= 300000, 'IMAGE_REFERENCES §4.4: ≥ 5 min');
        const r = await o.acceptResult(task.job_id, task.attempt, task.upload_token, streamOf(noisePng(64, 80, 7)));
        assert.equal(r.status, 200);
        assert.equal(r.stage_jobs_created, 0);
        assert.equal(placed.length, 1);
        assert.match(placed[0].finalPath, /refs\/images\/anna\/base\.m1\.png$/);
        assert.equal(Number((await ctx.q(`SELECT count(*) AS n FROM scene_assets`)).rows[0].n), 0);
        assert.equal((await ctx.q(`SELECT status FROM gen_jobs WHERE job_id = $1`, [task.job_id])).rows[0].status, 'done');
        await o.sweepOnce();
        assert.equal((await ctx.q(`SELECT status FROM gen_commands`)).rows[0].status, 'done');
    });

    it('series stage: after the acceptance of the 1st candidate the host plans the 2nd in the same command', async () => {
        const cmd = await imageCmd();
        const t1 = await claimImage();
        const r1 = await o.acceptResult(t1.job_id, t1.attempt, t1.upload_token, streamOf(noisePng(64, 80, 3)));
        assert.equal(r1.status, 200);
        assert.equal(r1.stage_jobs_created, 1);
        const after = planned.filter((p) => p.afterUnit);
        assert.deepEqual(after.map((p) => [p.kind, p.layer, p.afterRef, p.afterUnit]), [['image_reference', 'image', 'anna.base', 'm1']]);
        const linked = (await ctx.q(`SELECT j.unit_key, j.status FROM gen_jobs j JOIN gen_command_jobs l ON l.job_id = j.job_id
            WHERE l.command_id = $1 ORDER BY j.created_at`, [cmd.command_id])).rows;
        assert.deepEqual(linked.map((x) => [x.unit_key, x.status]), [['m1', 'done'], ['m2', 'queued']]);
        await o.sweepOnce();
        assert.equal((await ctx.q(`SELECT status FROM gen_commands`)).rows[0].status, 'active', 'the 2nd candidate keeps the command alive');
        const t2 = await claimImage();
        assert.equal(t2.unit_key, 'm2');
        const r2 = await o.acceptResult(t2.job_id, t2.attempt, t2.upload_token, streamOf(noisePng(64, 80, 4)));
        assert.equal(r2.stage_jobs_created, 0);
        await o.sweepOnce();
        assert.equal((await ctx.q(`SELECT status FROM gen_commands`)).rows[0].status, 'done');
    });

    it('series stage also runs on the FINAL failure of a candidate (not on a retry)', async () => {
        const cmd = await imageCmd();
        await ctx.q(`UPDATE gen_jobs SET max_attempts = 2`);
        const t1 = await claimImage();
        const f1 = await o.acceptError(t1.job_id, t1.attempt, t1.upload_token, { error_class: 'transient', reason: 'comfy down' });
        assert.equal(f1.job_status, 'queued');
        assert.equal(planned.filter((p) => p.afterUnit).length, 0, 'a retry is not the end of the candidate');
        await ctx.q(`UPDATE gen_jobs SET not_before = now() WHERE status = 'queued'`);
        const t1b = await claimImage();
        assert.equal(t1b.attempt, 2);
        const f2 = await o.acceptError(t1b.job_id, t1b.attempt, t1b.upload_token, { error_class: 'deterministic', reason: 'missing model' });
        assert.equal(f2.job_status, 'failed');
        const linked = (await ctx.q(`SELECT j.unit_key, j.status FROM gen_jobs j JOIN gen_command_jobs l ON l.job_id = j.job_id
            WHERE l.command_id = $1 ORDER BY j.created_at`, [cmd.command_id])).rows;
        assert.deepEqual(linked.map((x) => [x.unit_key, x.status]), [['m1', 'failed'], ['m2', 'queued']]);
    });

    it('a planner error in the series stage is logged and never rolls back the acceptance', async () => {
        const lines = [];
        const capture = (...a) => lines.push(a.join(' '));
        const failing = gen.createOrchestration({
            pool: ctx.pool, uploadSecret: SECRET, outputDir: ctx.outputDir,
            logger: { info: capture, log: capture, warn: capture, error: capture },
            ports: {
                ...base.ports,
                planUnits: async (b, scope, layer, planCtx) => {
                    if (planCtx && planCtx.afterUnit) throw new Error('host exploded');
                    return [unitOf('base', 'm1')];
                },
                artifactPath: (job) => path.join(ctx.outputDir, 'refs', `${job.unit_key}.png`),
            },
        });
        try {
            await failing.createCommand({ ...book, kind: 'image_reference', layers: ['image'], scope: { level: 'book', image: { look: 'base' } } });
            const w = await makeWorker(ctx, { workspaceId: book.workspaceId, type: 'image' });
            const t = (await failing.claim({ workerId: w, workerType: 'image', mode: 'private', workspaceId: book.workspaceId })).task;
            const r = await failing.acceptResult(t.job_id, t.attempt, t.upload_token, streamOf(noisePng(64, 80, 9)));
            assert.equal(r.status, 200);
            assert.equal((await ctx.q(`SELECT status FROM gen_jobs WHERE job_id = $1`, [t.job_id])).rows[0].status, 'done');
            assert.ok(lines.some((l) => /image_ref_stage_plan_failed/.test(l)), lines.join('\n'));
        } finally { failing.stop(); }
    });

    it('a blank or non-PNG result is invalid_result', async () => {
        nextOf = {};
        await imageCmd();
        await ctx.q(`UPDATE gen_jobs SET max_attempts = 3`);
        const t1 = await claimImage();
        const grey = makePng(64, 80, () => [128, 128, 128]);
        const r1 = await o.acceptResult(t1.job_id, t1.attempt, t1.upload_token, streamOf(grey));
        assert.equal(r1.status, 422);
        await ctx.q(`UPDATE gen_jobs SET not_before = now() WHERE status = 'queued'`);
        const t2 = await claimImage();
        const r2 = await o.acceptResult(t2.job_id, t2.attempt, t2.upload_token, streamOf(Buffer.from('RIFF....WAVE not a png')));
        assert.equal(r2.status, 422);
    });

    it('migration 007 is idempotent; the constraints accept image_reference only on gpu:image / layer image', async () => {
        await gen.migrate(ctx.pool);
        await gen.migrate(ctx.pool);
        const ids = gen.MIGRATIONS.map((m) => m.id);
        assert.equal(ids[ids.length - 1], '007-image-reference');
        const defs = (await ctx.q(`SELECT conname, pg_get_constraintdef(oid) AS d FROM pg_constraint
            WHERE conname IN ('gen_jobs_kind_check','gen_jobs_kind_executor_check','gen_jobs_layer_kind_check','gen_commands_kind_check')
              AND connamespace = (SELECT oid FROM pg_namespace WHERE nspname = current_schema())`)).rows;
        assert.equal(defs.length, 4);
        for (const d of defs) {
            assert.match(d.d, /image_reference/, d.conname);
            assert.match(d.d, /voice_reference/, `${d.conname} keeps voice_reference`);
        }
        await imageCmd();
        await assert.rejects(ctx.q(`UPDATE gen_jobs SET executor = 'gpu:audio' WHERE kind = 'image_reference'`), /gen_jobs_kind_executor_check/);
        await assert.rejects(ctx.q(`UPDATE gen_jobs SET layer = 'audio' WHERE kind = 'image_reference'`), /gen_jobs_layer_kind_check/);
    });

    it('util: kinds, executor, layer, NON_SCENE', () => {
        assert.ok(gen.KINDS.includes('image_reference'));
        const util = require('../../src/gen/util');
        assert.equal(util.EXECUTOR_OF_KIND.image_reference, 'gpu:image');
        assert.equal(util.LAYER_OF_KIND.image_reference, 'image');
        assert.ok(util.NON_SCENE_KINDS.includes('image_reference'));
        assert.deepEqual(util.REFERENCE_COMMAND_KINDS, { voice_reference: 'audio', image_reference: 'image' });
    });
});
