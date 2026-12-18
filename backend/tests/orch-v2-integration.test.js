// ======================================================
// Orchestration v2 (stage 1b) — backend integration with a fake worker over HTTP
// ======================================================
// Real: PG (animastor-test, books / workers / scene_assets / gen_*), the gen
// core, orchestration-v2 host + ports + routes (generate API v2), the book
// routes (layer-config, cancel-worker, cache) and the book-deletion service.
// Faked: the book on disk (vbook loadBook), layer-config, the worker (HTTP
// client). Without the ffmpeg binary the silence decoder uses the recorded
// decode of the fixtures and the merge stub copies the first part; with
// ffmpeg everything is real.

'use strict';

const { expect } = require('chai');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const http = require('http');
const express = require('express');
const { spawnSync } = require('child_process');

const { query, getPool } = require('../src/storage/postgres/database');
const { runMigrations } = require('../src/storage/postgres/schema');
const config = require('../src/config/runtime-config');
const gen = require('@animastor/orchestration').gen;
const { createOrchV2Host } = require('../src/orchestration-v2');
const { createV2Routes } = require('../src/orchestration-v2/routes');
const { createMockRedis } = require('./mocks/redis-mock');
const { commandBody, progressRows } = require('./helpers/v2-generate');
const { lockReference, toneWav, phraseWords } = require('./helpers/voice-reference-fixture');

const FIX = path.resolve(__dirname, '../../packages/animastor-orchestration/test/gen/fixtures');
const fixture = (n) => fs.readFileSync(path.join(FIX, n));
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const HAS_FFMPEG = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0;
const HUB_KEY = 'test-hub-key-orch-v2';
const SECRET = 'orch-v2-test-upload-secret-0123456789abcdef';
const stamp = `ov2${Date.now().toString(36)}`;

async function fixtureDecodePcm(filePath) {
    const h = sha(fs.readFileSync(filePath));
    for (const f of fs.readdirSync(FIX).filter((x) => x.endsWith('.mp3'))) {
        if (sha(fixture(f)) === h) { const p = fixture(f.replace(/\.mp3$/, '.s16le')); return new Int16Array(p.buffer, p.byteOffset, p.length / 2); }
    }
    throw Object.assign(new Error('no recorded decode'), { code: 'EDECODE' });
}

// VBook 4: a voice is the `voice` block of a hero (book.heroes[].voice).
const voiceOf = (b, id) => b.heroes.find((h) => h.id === id).voice;

function bookJson(bookId, buildId) {
    const long = (n) => `Сцена ${n}: достаточно длинный текст повествования, чтобы обойтись без режима добивки коротких фраз.`;
    return {
        manifest: { book_id: bookId, build_id: buildId },
        heroes: [{ schema: 'animastor.character/1', id: 'narrator', role: 'narrator', voice: { timbre: 'calm male narrator', manner: '' } }],
        chapters: [
            { chapter_id: 'ch-1', chapter_title: 'Первая', scenes: [
                { scene_id: 'sc-1', type: 'narration', audio: { full_text: long(1) } },
                { scene_id: 'sc-2', type: 'narration', audio: { full_text: long(2) } },
            ] },
            { chapter_id: 'ch-2', chapter_title: 'Вторая', scenes: [
                { scene_id: 'sc-3', type: 'narration', audio: { full_text: long(3) } },
            ] },
        ],
    };
}

describe('orchestration v2 — backend integration (fake worker over HTTP)', function () {
    this.timeout(60000);
    let server; let base; let app; let host; let routes; let redis;
    let userId; let workspaceId; let workerId; let bookId; let buildId;
    const books = new Map();
    const published = [];
    const fetchCalls = [];
    const origFetch = global.fetch;

    const vbook = {
        loadBook: (id) => books.get(id) || null,
        collectScenes: (b) => require('../src/book').collectScenes(b),
    };
    const layerCfg = { audio_enabled: true, image_enabled: true, video_enabled: true };
    const layerConfig = { get: async () => ({ ...layerCfg }), set: async (_b, v) => { for (const [k, x] of Object.entries(v)) if (x !== undefined) layerCfg[k] = x; return { ...layerCfg }; } };

    // the hero store of the editor model, over the in-memory book (pin route + auto pin)
    const heroStore = (id) => ({
        update: (heroId, mutate) => {
            const b = books.get(id);
            const i = b ? b.heroes.findIndex((x) => x.id === heroId) : -1;
            if (i < 0) return null;
            const draft = JSON.parse(JSON.stringify(b.heroes[i]));
            const next = mutate(draft) || draft;
            b.heroes[i] = next;
            return next;
        },
    });

    // core 2.1.1 race tests: runs once, right after the planner saw a LIVE auto voice job
    // (between the plan and the command's join) — the real host planner, wrapped
    let raceHook = null;
    function makeHost() {
        let hostRef = null;
        const raceVoiceRefs = new Proxy({}, {
            get(_t, k) {
                const real = hostRef.voiceRefs();
                if (k === 'autoState') {
                    return async (...a) => {
                        const r = await real.autoState(...a);
                        if (r && r.live && raceHook) { const f = raceHook; raceHook = null; await f(); }
                        return r;
                    };
                }
                const v = real[k];
                return typeof v === 'function' ? v.bind(real) : v;
            },
        });
        const audioDeps = { book: vbook, voiceRefs: raceVoiceRefs };
        if (!HAS_FFMPEG) {
            audioDeps.pipeline = { buildSceneAudio: async (paths, out) => { fs.copyFileSync(paths[0], out); return out; } };
            const realGen = require('../src/audio/generation');
            audioDeps.generation = { ...realGen, trimPaddedSceneAudio: async () => {} };
        }
        const h = createOrchV2Host({
            env: { ORCH_V2_ENABLED: '1', ORCH_V2_UPLOAD_SECRET: SECRET, ORCH_V2_PUBLIC_URL: base },
            hasFfmpeg: () => true,
            getPool, redis, layerConfig, book: vbook, outputDir: config.OUTPUT_DIR, heroStore,
            gpuDispatcher: require('../src/runtime/worker-lanes'),
            publishProgress: async (_r, b, payload) => { published.push({ book: b, ...payload }); },
            timers: false, log: () => {},
            portOverrides: {
                audioDeps,
                ports: HAS_FFMPEG ? {} : { validateResult: gen.defaults.createDefaultValidateResult({ decodePcm: fixtureDecodePcm }) },
            },
        });
        hostRef = h;
        return h;
    }

    function mountBookRoutes(a, r) {
        const deps = {
            utils: { log: () => {} }, orchV2: r, layerConfig, book: vbook, config,
            runtime: {}, state: {}, activeScenes: {}, iuRepo: {},
        };
        require('../src/routes/book/generation-routes.cjs')(a, redis, deps);
        require('../src/routes/book/cache-routes.cjs')(a, {
            redis, config, storage: { postgres: { query } }, path, fs,
            getAllChunks: async () => [], getChunk: async () => null, cleanBookRedisKeys: async () => {},
            purgeAssistantForBook: async () => {}, orchV2: r, log: () => {},
        });
    }

    async function wireApp() {
        app = express();
        app.use(express.json());
        app.use((req, _res, next) => { req.user = { user_id: userId }; next(); });
        routes = createV2Routes({
            host, config: { GPU_HUB_API_KEY: HUB_KEY, shareFeaturesEnabled: () => false },
            workerRepo: require('../src/storage/postgres/repositories/worker-repo'),
            bookRepo: require('../src/storage/postgres/repositories/book-repo'),
            layerConfig, redis, book: vbook, sessionControl: { cancelSessions: async () => {} }, log: () => {},
        });
        routes.mountInternal(app);
        routes.mountGenerateRoutes(app);
        mountBookRoutes(app, routes);
        require('../src/orchestration-v2/voice-routes').mountVoiceRoutes(app, {
            host,
            editorModel: {
                read: (id) => books.get(id) || null,
                commit: () => {},
                heroes: heroStore,
            },
            bookRepo: require('../src/storage/postgres/repositories/book-repo'), getPool, log: () => {},
        });
        server.removeAllListeners('request');
        server.on('request', app);
    }

    const api = async (method, url, body, headers = {}) => {
        const r = await origFetch(`${base}${url}`, {
            method, headers: { 'content-type': 'application/json', ...headers },
            body: body === undefined ? undefined : JSON.stringify(body),
        });
        let json = null; try { json = await r.json(); } catch (_) { /* empty */ }
        return { status: r.status, body: json };
    };
    const worker = {
        claim: () => api('POST', '/internal/gen/claim', { worker_id: workerId, worker_type: 'audio' }, { 'x-api-key': HUB_KEY }),
        beacon: (current) => api('POST', '/internal/gen/beacon', { worker_id: workerId, current_job_id: current || null }, { 'x-api-key': HUB_KEY }),
        put: async (task, buf = fixture('tone.mp3'), token = task.upload_token) => {
            const r = await origFetch(task.upload_url, { method: 'PUT', headers: { authorization: `Bearer ${token}`, 'content-type': 'audio/mpeg' }, body: buf });
            return { status: r.status, body: await r.json() };
        },
        error: (task, body) => origFetch(task.error_url, { method: 'POST', headers: { authorization: `Bearer ${task.upload_token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) })
            .then(async (r) => ({ status: r.status, body: await r.json() })),
    };
    const command = (body) => api('POST', `/api/v1/book/${bookId}/generate`, commandBody({ layers: ['audio'], all: true, ...body }));
    const progress = async () => progressRows((await api('GET', `/api/v1/book/${bookId}/generate/progress`)).body);
    const orch = () => host.orch();
    const count = async (sql, params) => Number((await query(sql, params)).rows[0].n);

    before(async () => {
        await runMigrations();
        await gen.migrate(getPool());
        const wf = require('animastor-comfyui-workflow-connector').workflowLoader;
        wf.configure({ workflowsDir: path.join(__dirname, '../ai/workflows'), connectorsDir: path.join(__dirname, '../ai/connectors') });
        wf.loadWorkflows();
        userId = (await query(`INSERT INTO users (username, password_hash) VALUES ($1, 'x') RETURNING user_id`, [`u-${stamp}`])).rows[0].user_id;
        workspaceId = (await query(`INSERT INTO workspaces (name, type, owner_user_id) VALUES ($1, 'personal', $2) RETURNING id`, [`w-${stamp}`, userId])).rows[0].id;
        workerId = (await query(`INSERT INTO workers (workspace_id, name, worker_type, mode, token_hash, created_by, last_seen)
                                 VALUES ($1, 'fake', 'audio', 'private', $2, $3, floor(extract(epoch from now()))::bigint) RETURNING worker_id`,
        [workspaceId, `th-${stamp}`, userId])).rows[0].worker_id;
        redis = createMockRedis();
        server = http.createServer();
        await new Promise((r) => server.listen(0, '127.0.0.1', r));
        base = `http://127.0.0.1:${server.address().port}`;
        global.fetch = async (url, opts) => { fetchCalls.push(String(url)); return origFetch(url, opts); };
    });

    beforeEach(async () => {
        bookId = `${stamp}-${crypto.randomBytes(3).toString('hex')}`;
        buildId = `bld-${bookId}`;
        books.set(bookId, bookJson(bookId, buildId));
        lockReference(books.get(bookId), config.OUTPUT_DIR);   // VOICE_REFERENCES: narrator reference locked
        await query(`INSERT INTO books (book_id, title, workspace_id, user_id, orchestration) VALUES ($1, 't', $2, $3, 'v2')`, [bookId, workspaceId, userId]);
        await query(`UPDATE workers SET last_seen = floor(extract(epoch from now()))::bigint, current_job_id = NULL WHERE worker_id = $1`, [workerId]);
        host = makeHost();
        await host.start();
        await wireApp();
        published.length = 0;
        fetchCalls.length = 0;
    });

    afterEach(async () => {
        await host.stop();
        await gen.purgeBook(getPool(), bookId);
        await query(`DELETE FROM scene_assets WHERE book_id = $1`, [bookId]);
        await query(`DELETE FROM books WHERE book_id = $1`, [bookId]);
        fs.rmSync(path.join(config.OUTPUT_DIR, buildId), { recursive: true, force: true });
    });

    after(async () => {
        global.fetch = origFetch;
        await new Promise((r) => server.close(r));
        await query(`DELETE FROM workers WHERE worker_id = $1`, [workerId]);
        await query(`DELETE FROM workspaces WHERE id = $1`, [workspaceId]);
        await query(`DELETE FROM users WHERE user_id = $1`, [userId]);
    });

    async function runScene(chapterId, sceneId, extra = {}) {
        return command({ scope: 'scene', chapter_id: chapterId, scene_id: sceneId, ...extra });
    }

    it('«аудио» сцены: claim → PUT → audio_merge → scene ready (sha256, job_id), sidecar снят, /generate/progress done', async () => {
        // a placeholder with its sidecar marker is on disk (import), as in production
        const { getOutputPath } = require('../src/audio/helpers');
        const sceneFile = getOutputPath(buildId, `${bookId}_ch-1_sc-1.mp3`);
        fs.mkdirSync(path.dirname(sceneFile), { recursive: true });
        fs.writeFileSync(sceneFile, fixture('silence.mp3'));
        const marker = require('../src/audio/placeholder-marker');
        require('./helpers/legacy-placeholder').writeLegacyPlaceholderMarker(sceneFile, { reason: 'test' });
        expect(marker.isPlaceholderAudioFile(sceneFile)).to.equal(true);

        const r = await runScene('ch-1', 'sc-1', { client_action_id: 'a-1' });
        expect(r.status).to.equal(200);
        expect(r.body.orchestration).to.equal('v2');
        expect(r.body.summary).to.deep.equal({ jobs_created: 1, joined: 0, skipped_ready: 0 });
        const t = (await worker.claim()).body.task;
        expect(t).to.include({ kind: 'audio_chunk', book_id: bookId, scene_id: 'sc-1', unit_key: '0001', attempt: 1 });
        expect(t.params).to.be.an('object');
        expect(t.upload_url).to.equal(`${base}/internal/gen/jobs/${t.job_id}/result?attempt=1`);
        let rows = await progress();
        expect(rows).to.have.length(1);
        expect(rows[0]).to.include({ command_id: r.body.command_id, layer: 'audio', status: 'active', total: 2, ready: 0 });

        const up = await worker.put(t);
        expect(up.status).to.equal(200);
        expect(up.body.stage_jobs_created).to.equal(1);
        expect((await orch().runLocalOnce()).status).to.equal(200);
        const asset = (await query(`SELECT * FROM scene_assets WHERE book_id = $1 AND scene_id = 'sc-1' AND asset_type = 'audio' AND build_id = $2`, [bookId, buildId])).rows[0];
        expect(asset.status).to.equal('ready');
        expect(asset.sha256).to.match(/^[0-9a-f]{64}$/);
        expect(asset.sha256).to.equal(sha(fs.readFileSync(sceneFile)));
        const merge = (await query(`SELECT job_id FROM gen_jobs WHERE book_id = $1 AND kind = 'audio_merge'`, [bookId])).rows[0];
        expect(asset.job_id).to.equal(merge.job_id);
        expect(marker.isPlaceholderAudioFile(sceneFile)).to.equal(false, 'sidecar marker removed');
        await orch().sweepOnce();
        rows = await progress();
        expect(rows[0]).to.include({ status: 'done', percent: 100 });
    });

    it('глава; двойной клик (тот же client_action) → одна команда и тот же summary; пересекающиеся → joined без дублей', async () => {
        const a = await command({ scope: 'chapter', chapter_id: 'ch-1', client_action_id: 'dbl' });
        const b = await command({ scope: 'chapter', chapter_id: 'ch-1', client_action_id: 'dbl' });
        expect(a.body.summary).to.deep.equal({ jobs_created: 2, joined: 0, skipped_ready: 0 });
        expect(b.body.command_id).to.equal(a.body.command_id);
        expect(b.body.existing).to.equal(true);
        expect(b.body.summary).to.deep.equal(a.body.summary);
        const whole = await command({ scope: 'book' });
        expect(whole.body.summary).to.deep.equal({ jobs_created: 1, joined: 2, skipped_ready: 0 });
        expect(await count(`SELECT count(*) AS n FROM gen_jobs WHERE book_id = $1`, [bookId])).to.equal(3);
        expect(await count(`SELECT count(*) AS n FROM gen_commands WHERE book_id = $1`, [bookId])).to.equal(2);
    });

    it('стоп книги посередине: оставшиеся cancelled, beacon отдаёт cancel, поздний PUT → 409, сцена не ready', async () => {
        await command({ scope: 'book' });
        const t1 = (await worker.claim()).body.task;
        const t2 = (await worker.claim()).body.task;
        expect((await worker.put(t1)).status).to.equal(200);
        const stop = await api('POST', `/api/v1/book/${bookId}/generate/stop`, {});
        expect(stop.status).to.equal(200);
        expect(await count(`SELECT count(*) AS n FROM gen_jobs WHERE book_id = $1 AND status IN ('queued','running')`, [bookId])).to.equal(0);
        const beacon = await worker.beacon(t2.job_id);
        expect(beacon.body.cancel).to.include(t2.job_id);
        expect((await worker.put(t2)).status).to.equal(409);
        expect(await count(`SELECT count(*) AS n FROM scene_assets WHERE book_id = $1 AND status = 'ready'`, [bookId])).to.equal(0);
        expect(fetchCalls.filter((u) => u.includes('/queue/clear'))).to.deep.equal([], 'hub untouched for a v2 book');
        await orch().sweepOnce();
        expect(await orch().runLocalOnce()).to.equal(null, 'no merge after stop');
    });

    it('стоп одной из двух команд с общим юнитом: юнит выполняется, B → done, A → cancelled', async () => {
        const a = await command({ scope: 'chapter', chapter_id: 'ch-1' });
        const b = await runScene('ch-1', 'sc-2');
        expect(b.body.summary).to.deep.equal({ jobs_created: 0, joined: 1, skipped_ready: 0 });
        const stop = await api('POST', `/api/v1/book/${bookId}/cancel-worker`, { task_id: a.body.command_id });
        expect(stop.body).to.include({ ok: true, jobs_cancelled: 1, kept_shared: 1 });
        const t = (await worker.claim()).body.task;
        expect(t.scene_id).to.equal('sc-2');
        expect((await worker.claim()).body.task).to.equal(null);
        expect((await worker.put(t)).body.stage_jobs_created).to.equal(1);
        await orch().runLocalOnce();
        await orch().sweepOnce();
        const st = Object.fromEntries((await query(`SELECT command_id, status FROM gen_commands WHERE book_id = $1`, [bookId])).rows.map((r) => [r.command_id, r.status]));
        expect(st[a.body.command_id]).to.equal('cancelled');
        expect(st[b.body.command_id]).to.equal('done');
    });

    it('рестарт backend посередине (новый экземпляр): дочитывает без потерь, новых job не создано', async () => {
        await command({ scope: 'book' });
        const t1 = (await worker.claim()).body.task;
        const before = await count(`SELECT count(*) AS n FROM gen_jobs WHERE book_id = $1`, [bookId]);
        await host.stop();
        host = makeHost();                                    // «restart»
        await host.start();
        await wireApp();
        await orch().sweepOnce();
        expect(await count(`SELECT count(*) AS n FROM gen_jobs WHERE book_id = $1`, [bookId])).to.equal(before);
        expect((await worker.put(t1)).status).to.equal(200, 'the in-flight upload of the previous process is accepted');
        for (;;) {
            const t = (await worker.claim()).body.task;
            if (!t) break;
            expect((await worker.put(t)).status).to.equal(200);
        }
        while (await orch().runLocalOnce()) { /* merges */ }
        await orch().sweepOnce();
        expect(await count(`SELECT count(*) AS n FROM gen_jobs WHERE book_id = $1 AND status = 'done'`, [bookId])).to.equal(6);
        expect(await count(`SELECT count(*) AS n FROM scene_assets WHERE book_id = $1 AND status = 'ready'`, [bookId])).to.equal(3);
        expect(await count(`SELECT count(*) AS n FROM gen_commands WHERE book_id = $1 AND status = 'done'`, [bookId])).to.equal(1);
    });

    it('воркер пропал (нет beacon 60 с) → повтор; тишина → один повтор, затем failed; сцена не ready', async () => {
        await runScene('ch-1', 'sc-1');
        const t1 = (await worker.claim()).body.task;
        await query(`UPDATE workers SET last_seen = floor(extract(epoch from now()))::bigint - 61 WHERE worker_id = $1`, [workerId]);
        expect((await orch().sweepOnce()).offline).to.equal(1);
        let j = (await query(`SELECT status, error_class FROM gen_jobs WHERE job_id = $1`, [t1.job_id])).rows[0];
        expect(j).to.deep.equal({ status: 'queued', error_class: 'worker_offline' });
        await query(`UPDATE gen_jobs SET not_before = now() WHERE job_id = $1`, [t1.job_id]);
        await worker.beacon(null);
        const t2 = (await worker.claim()).body.task;
        expect(t2.attempt).to.equal(2);
        let r = await worker.put(t2, fixture('silence.mp3'));
        expect(r.status).to.equal(422); expect(r.body.job_status).to.equal('queued');
        await query(`UPDATE gen_jobs SET not_before = now() WHERE job_id = $1`, [t1.job_id]);
        const t3 = (await worker.claim()).body.task;
        expect(t3.attempt).to.equal(3);
        r = await worker.put(t3, fixture('silence.mp3'));
        expect(r.status).to.equal(422); expect(r.body.job_status).to.equal('failed');
        j = (await query(`SELECT status, error_class FROM gen_jobs WHERE job_id = $1`, [t1.job_id])).rows[0];
        expect(j).to.deep.equal({ status: 'failed', error_class: 'invalid_result' });
        expect(await count(`SELECT count(*) AS n FROM scene_assets WHERE book_id = $1 AND status = 'ready'`, [bookId])).to.equal(0);
        await orch().sweepOnce();
        expect((await progress())[0].status).to.equal('failed');
    });

    it('internal routes: без ключа / токена → 401; video без готового аудио → 200, работ нет, skipped_needs_audio (этап 3)', async () => {
        expect((await api('POST', '/internal/gen/claim', { worker_id: workerId })).status).to.equal(401);
        expect((await api('POST', '/internal/gen/claim', { worker_id: workerId }, { 'x-api-key': 'wrong' })).status).to.equal(401);
        expect((await api('POST', '/internal/gen/beacon', { worker_id: workerId })).status).to.equal(401);
        await runScene('ch-1', 'sc-1');
        const t = (await worker.claim()).body.task;
        const noTok = await origFetch(t.upload_url, { method: 'PUT', body: fixture('tone.mp3') });
        expect(noTok.status).to.equal(401);
        expect((await worker.put(t, fixture('tone.mp3'), `${t.upload_token}x`)).status).to.equal(401);
        expect((await api('POST', `/internal/gen/jobs/${t.job_id}/error?attempt=1`, { error_class: 'transient' })).status).to.equal(401);
        for (const types of [['video'], ['video', 'video']]) {
            const r = await command({ layers: types, scope: 'book' });
            expect(r.status).to.equal(200);
            expect(r.body.summary.jobs_created).to.equal(0);
            // the scenes of this book have no IU pictures and (but sc-1, in work) no audio
            const skippedScenes = Object.entries(r.body.summary).filter(([k]) => k.startsWith('skipped_needs_')).flatMap(([, v]) => v);
            expect(skippedScenes.length, JSON.stringify(r.body.summary)).to.be.greaterThan(0);
            expect(await count(`SELECT count(*) AS n FROM gen_jobs WHERE book_id = $1 AND layer = 'video'`, [bookId])).to.equal(0);
        }
        expect((await command({ layers: ['bogus'], scope: 'book' })).status).to.equal(400);
        const e = await worker.error(t, { error_class: 'deterministic', reason: 'node_errors' });
        expect(e.body).to.include({ status: 200, job_status: 'failed' });
    });

    it('cancel-worker type=audio и PUT layer-config audio_enabled=false снимают слой (и audio_merge)', async () => {
        await command({ scope: 'book' });
        const t = (await worker.claim()).body.task;
        const r = await api('POST', `/api/v1/book/${bookId}/cancel-worker`, { type: 'audio' });
        expect(r.body).to.include({ ok: true, jobs_cancelled: 3 });
        expect((await worker.put(t)).status).to.equal(409);
        await command({ scope: 'scene', chapter_id: 'ch-2', scene_id: 'sc-3' });
        const t3 = (await worker.claim()).body.task;
        await worker.put(t3);                                           // → audio_merge queued
        expect(await count(`SELECT count(*) AS n FROM gen_jobs WHERE book_id = $1 AND kind = 'audio_merge' AND status = 'queued'`, [bookId])).to.equal(1);
        const put = await api('PUT', `/api/v1/book/${bookId}/layer-config`, { audio_enabled: false });
        expect(put.body.cancelled_stages).to.deep.equal(['audio']);
        expect(await count(`SELECT count(*) AS n FROM gen_jobs WHERE book_id = $1 AND status IN ('queued','running')`, [bookId])).to.equal(0);
        layerCfg.audio_enabled = true;
    });

    it('удаление v2-книги: gen_* этой книги пусто, .incoming её работ удалён, хаб не вызывается', async () => {
        await command({ scope: 'book' });
        const t = (await worker.claim()).body.task;
        const incoming = path.join(config.OUTPUT_DIR, buildId, '.incoming');
        fs.mkdirSync(incoming, { recursive: true });
        fs.writeFileSync(path.join(incoming, `${t.job_id}.1.dead.tmp`), 'x');
        fs.writeFileSync(path.join(incoming, `00000000-0000-4000-8000-000000000000.1.other.tmp`), 'y');
        const { createBookDeletion } = require('../src/services/book-deletion.cjs');
        const deletion = createBookDeletion({
            book: { resetBook: async () => {} }, redis, config, storage: { postgres: { query } },
            getAllChunks: async () => [], getChunk: async () => null, cleanBookRedisKeys: async () => {},
            log: () => {}, agentSessionControl: { cancelSessions: async () => {} }, purgeAssistantForBook: async () => {},
            purgeGenV2: (id) => routes.purgeBook(id, { getPool, outputDir: config.OUTPUT_DIR }),
        });
        fetchCalls.length = 0;
        await deletion.deleteBook(bookId);
        for (const tbl of ['gen_jobs', 'gen_commands']) {
            expect(await count(`SELECT count(*) AS n FROM ${tbl} WHERE book_id = $1`, [bookId])).to.equal(0);
        }
        expect(await count(`SELECT count(*) AS n FROM gen_command_jobs l LEFT JOIN gen_jobs j ON j.job_id = l.job_id WHERE j.job_id IS NULL`)).to.equal(0);
        expect(fs.existsSync(path.join(incoming, `${t.job_id}.1.dead.tmp`))).to.equal(false);
        expect(fs.existsSync(path.join(incoming, `00000000-0000-4000-8000-000000000000.1.other.tmp`))).to.equal(true, 'other books\' files stay');
        expect(fetchCalls.filter((u) => u.includes('/queue/clear'))).to.deep.equal([]);
    });

    it('from_current_scene → scope {level:scenes, scene_ids: current…end} в порядке книги; выдача в этом порядке; ошибки 400/404', async () => {
        const r = await command({ scope: 'from_current_scene', chapter_id: 'ch-1', scene_id: 'sc-2' });
        expect(r.status).to.equal(200);
        expect(r.body.summary).to.deep.equal({ jobs_created: 2, joined: 0, skipped_ready: 0 });
        expect(r.body.scope).to.deep.equal({ level: 'scenes', scene_ids: ['sc-2', 'sc-3'] });
        const stored = (await query(`SELECT scope FROM gen_commands WHERE command_id = $1`, [r.body.command_id])).rows[0].scope;
        expect(stored).to.deep.equal({ level: 'scenes', scene_ids: ['sc-2', 'sc-3'] });
        const order = [];
        for (let i = 0; i < 2; i += 1) order.push((await worker.claim()).body.task.scene_id);
        expect(order).to.deep.equal(['sc-2', 'sc-3']);
        expect((await worker.claim()).body.task).to.equal(null, 'sc-1 (before the current scene) is not in the command');
        // the same expansion as the legacy gen-scope.scopeBounds
        const all = vbook.collectScenes(books.get(bookId));
        const { startIndex, endIndex } = require('../src/services/gen-scope').scopeBounds({ scope: 'from_current_scene', chapter_id: 'ch-1', scene_id: 'sc-2' }, all);
        expect(all.slice(startIndex, endIndex).map((x) => x.scene_id)).to.deep.equal(stored.scene_ids);
        // the first scene of the book → the whole book
        const first = await command({ scope: 'from_current_scene', chapter_id: 'ch-1', scene_id: 'sc-1', all: false });
        expect(first.body.summary).to.deep.equal({ jobs_created: 1, joined: 2, skipped_ready: 0 });
        expect((await command({ scope: 'from_current_scene', chapter_id: 'ch-1', scene_id: 'nope' })).body.code).to.equal('scene_not_found');
        expect((await command({ scope: 'from_current_scene', chapter_id: 'ch-1', scene_id: 'nope' })).status).to.equal(404);
        expect((await command({ scope: 'from_current_scene' })).status).to.equal(400);
    });

    it('DELETE /book/:id/cache для v2-книги: хаб не вызывается, работа книги отменена (до стирания)', async () => {
        await command({ scope: 'book' });
        const t = (await worker.claim()).body.task;
        fetchCalls.length = 0;
        const r = await api('DELETE', `/api/v1/book/${bookId}/cache`);
        expect(r.status).to.equal(200);
        expect(r.body).to.include({ cleared: true, orchestration: 'v2', hub_skipped: true, commands_cancelled: 1, jobs_cancelled: 3 });
        expect(fetchCalls.filter((u) => u.includes('/queue/clear'))).to.deep.equal([], 'hub untouched for a v2 book');
        expect(await count(`SELECT count(*) AS n FROM gen_jobs WHERE book_id = $1 AND status IN ('queued','running')`, [bookId])).to.equal(0);
        expect((await worker.beacon(t.job_id)).body.cancel).to.include(t.job_id);
        expect((await worker.put(t)).status).to.equal(409, 'a late result cannot re-create the wiped asset');
        expect(await count(`SELECT count(*) AS n FROM scene_assets WHERE book_id = $1`, [bookId])).to.equal(0);
    });

    // VOICE_REFERENCES.md: a chunk is cloned from the narrator's LOCKED reference —
    // the task carries LoadAudio(vref_<sha>.wav) and the file as a job input (by link)
    it('аудио-чанк: workflow = buildSegmentWorkflow (клон с референса), референс приходит input_files по ссылке, sha256 сходится', async () => {
        const ref = lockReference(books.get(bookId), config.OUTPUT_DIR);
        const r = await runScene('ch-1', 'sc-1');
        expect(r.status).to.equal(200);
        const t = (await worker.claim()).body.task;
        const generation = require('../src/audio/generation');
        const s = require('../src/book').collectScenes(books.get(bookId)).find((x) => x.scene_id === 'sc-1');
        const seg = require('../src/audio/segments').buildSegments(s)[0];
        const built = generation.buildSegmentWorkflow(seg, s, books.get(bookId), host.voiceRefs());
        expect(JSON.stringify(t.params)).to.equal(JSON.stringify(built.workflow));
        expect(t.params['90'].inputs.audio).to.equal(ref.name);
        expect(Object.values(t.params).map((n) => n.class_type)).to.not.include('Qwen3TTSVoiceDesign');
        expect(t.input_files.map((f) => [f.name, f.sha256])).to.deep.equal([[ref.name, ref.sha256]]);
        const got = await origFetch(t.input_files[0].url, { headers: { authorization: `Bearer ${t.upload_token}` } });
        expect(got.status).to.equal(200);
        expect(crypto.createHash('sha256').update(Buffer.from(await got.arrayBuffer())).digest('hex')).to.equal(ref.sha256);
    });

    it('AUTO_VOICE_REFERENCE: 409 остаётся только для сломанного референса (В6), языка без фразы и пустого тембра; работ нет', async () => {
        const b = books.get(bookId);
        const ref = lockReference(b, config.OUTPUT_DIR);
        fs.appendFileSync(ref.path, Buffer.from([0, 0]));          // the file changed after locking
        const r1 = await runScene('ch-1', 'sc-1');
        expect(r1.status).to.equal(409);
        expect(r1.body).to.include({ code: 'voice_reference_required' });
        expect(r1.body.reasons).to.deep.equal({ narrator: 'sha_mismatch' });
        // the card: reference_broken → «Создать заново» unpins it and the series start over
        const card = (await api('GET', `/api/v1/book/${bookId}/heroes/narrator/voice/candidates`)).body;
        expect(card).to.include({ reference_status: 'sha_mismatch', reference_broken: true, reference_origin: null });
        const reset = await api('POST', `/api/v1/book/${bookId}/heroes/narrator/voice/auto-reset`, {});
        expect(reset.status).to.equal(200);
        expect(reset.body).to.include({ saved: true, unpinned: true });
        expect(voiceOf(b, 'narrator')).to.not.have.property('reference');
        // no reference any more: an auto reference needs the book language and a timbre
        const r2 = await runScene('ch-1', 'sc-1');
        expect(r2.status).to.equal(409);
        expect(r2.body.code).to.equal('voice_reference_language_unsupported');
        b.book = { language: 'ru' };
        voiceOf(b, 'narrator').timbre = ''; voiceOf(b, 'narrator').manner = '';
        const r3 = await runScene('ch-1', 'sc-1');
        expect(r3.status).to.equal(409);
        expect(r3.body.code).to.equal('voice_description_empty');
        expect(await count(`SELECT count(*) AS n FROM gen_jobs WHERE book_id = $1`, [bookId])).to.equal(0);
        expect(await count(`SELECT count(*) AS n FROM gen_commands WHERE book_id = $1`, [bookId])).to.equal(0);
    });

    it('AUTO_VOICE_REFERENCE: нет референса диктора → команда сама делает его (approved → закреплён «auto»), потом озвучивает; замена → «Перегенерировать N сцен»', async () => {
        const b = books.get(bookId);
        b.book = { language: 'ru' };
        delete voiceOf(b, 'narrator').reference;
        const phrase = require('../ai/voice-reference-phrases.json').ru.narrative.text;
        const r = await runScene('ch-1', 'sc-1', { client_action_id: 'auto-1' });
        expect(r.status, JSON.stringify(r.body)).to.equal(200);
        expect(r.body.summary).to.include({ jobs_created: 1, joined: 0 });
        // the panel: «готовим голоса: диктор»
        const agg = (await api('GET', `/api/v1/book/${bookId}/generate/progress`)).body;
        const cmd = agg.commands.find((c) => c.command_id === r.body.command_id);
        expect(cmd.voices_preparing).to.deep.equal([{ hero_id: 'narrator', name: null, status: 'queued' }]);
        expect(cmd.scenes.some((x) => x.chapter_id === '_voices')).to.equal(false);
        // a second click on the book joins the same auto job (one per voice)
        const r2 = await command({ scope: 'book', all: false, client_action_id: 'auto-2' });
        expect(r2.status).to.equal(200);
        expect(r2.body.summary).to.include({ jobs_created: 0, joined: 1 });
        expect(await count(`SELECT count(*) AS n FROM gen_jobs WHERE book_id = $1 AND kind = 'voice_reference'`, [bookId])).to.equal(1);

        const t = (await worker.claim()).body.task;
        expect(t).to.include({ kind: 'voice_reference', scene_id: 'narrator', unit_key: 'auto-1-1' });
        expect(t.params['71'].inputs).to.include({ text: phrase, voice_instruction: 'Calm male voice. Slow narration.', language: 'Russian' });
        const up = await worker.put(t, candidateWav({ asr_transcript: phrase, verification_model: 'faster-whisper-small', words: phraseWords(phrase, { start: 0.2, end: 8.6 }) }));
        expect(up.status).to.equal(200);
        expect(up.body.stage_jobs_created).to.equal(3);              // sc-1 for the 1st command, sc-1..sc-3 for the 2nd (sc-1 joined)
        // the narrator is designed from timbre + manner
        const timbreSha = crypto.createHash('sha256').update('Calm male voice. Slow narration.', 'utf8').digest('hex');
        expect(voiceOf(b, 'narrator').reference).to.include({ candidate_id: 'auto-1-1', origin: 'auto', verdict: 'approved', verification: 'passed', locked: true, source_timbre_sha256: timbreSha });
        const card = (await api('GET', `/api/v1/book/${bookId}/heroes/narrator/voice/candidates`)).body;
        expect(card).to.include({ reference_status: 'ok', reference_origin: 'auto', reference_verdict: 'approved', reference_broken: false });
        expect(card.candidates[0]).to.include({ candidate_id: 'auto-1-1', origin: 'auto', pinned: true, verdict: 'approved' });
        expect(card.candidates[0].auto).to.deep.equal({ series: 1, n: 1 });

        // the scene of the 1st command: chunk with the new reference → merge → ready
        const c1 = (await worker.claim()).body.task;
        expect(c1).to.include({ kind: 'audio_chunk', scene_id: 'sc-1' });
        expect((await worker.put(c1)).status).to.equal(200);
        expect((await orch().runLocalOnce()).status).to.equal(200);
        expect((await query(`SELECT status FROM scene_assets WHERE book_id = $1 AND scene_id = 'sc-1' AND asset_type = 'audio'`, [bookId])).rows[0].status).to.equal('ready');
        await orch().sweepOnce();
        expect((await query(`SELECT status FROM gen_commands WHERE command_id = $1`, [r.body.command_id])).rows[0].status).to.equal('done');

        // В9: another reference pinned by a person → sc-1 is voiced with the old one
        expect((await api('GET', `/api/v1/book/${bookId}/heroes/narrator/voice/affected`)).body.count).to.equal(0);
        lockReference(b, config.OUTPUT_DIR, 'narrator', { candidateId: 'cmanual', refText: phrase });
        const aff = (await api('GET', `/api/v1/book/${bookId}/heroes/narrator/voice/affected`)).body;
        expect(aff).to.include({ count: 1, hero_id: 'narrator' });
        expect(aff.scenes).to.deep.equal([{ chapter_id: 'ch-1', scene_id: 'sc-1', video_ready: false }]);
        expect(aff.layers).to.deep.equal(['audio']);
        await orch().cancel({ bookId });
    });

    it('§7.1 IMAGE_REFERENCES: тембр изменён после ручного закрепления → команда аудио не берёт старый референс, делает новый (auto) и озвучивает им; старый файл остаётся', async () => {
        const b = books.get(bookId);
        b.book = { language: 'ru' };
        const old = lockReference(b, config.OUTPUT_DIR, 'narrator', { candidateId: 'cmanual' });
        voiceOf(b, 'narrator').reference.source_timbre_sha256 = crypto.createHash('sha256').update('Calm male voice. Slow narration.', 'utf8').digest('hex');
        voiceOf(b, 'narrator').timbre = 'Husky male voice.';
        const phrase = require('../ai/voice-reference-phrases.json').ru.narrative.text;
        const r = await runScene('ch-1', 'sc-1', { client_action_id: 'stale-1' });
        expect(r.status, JSON.stringify(r.body)).to.equal(200);
        const t = (await worker.claim()).body.task;
        expect(t).to.include({ kind: 'voice_reference', scene_id: 'narrator', unit_key: 'auto-1-1' });
        expect(t.params['71'].inputs.voice_instruction).to.equal('Husky male voice. Slow narration.');
        expect((await worker.put(t, candidateWav({ asr_transcript: phrase, verification_model: 'faster-whisper-small', words: phraseWords(phrase, { start: 0.2, end: 8.6 }) }))).status).to.equal(200);
        expect(voiceOf(b, 'narrator').reference).to.include({ candidate_id: 'auto-1-1', origin: 'auto' });
        const c1 = (await worker.claim()).body.task;
        expect(c1).to.include({ kind: 'audio_chunk', scene_id: 'sc-1' });
        expect(JSON.stringify(c1)).to.not.include(old.name);
        expect(fs.existsSync(old.path)).to.equal(true);
        await orch().cancel({ bookId });
    });

    // reports/2026-12-19/voice-pin-not-applied.md (book za_predelami_algoritmov_1797619817093):
    // auto reference → «Открепить» → candidates → a person pins one of them → «Перегенерировать»
    // the voiced scene and voice a new one. Every chunk after the pin is cloned from the pinned
    // file (input_files sha256 + LoadAudio name), the scene made with the auto one is affected
    // (В9) and its regeneration has a new scene_hash. The same for a hero (dialogue line).
    for (const voice of ['narrator', 'anna']) {
        it(`ручное закрепление поверх auto (${voice}): перегенерация и новая сцена клонируются с закреплённого sha256, старое аудио — в «affected»`, async () => {
            const b = books.get(bookId);
            b.book = { language: 'ru' };
            const line = 'Привет, это я, и мой голос звучит ровно и спокойно весь вечер.';
            if (voice === 'anna') {
                b.heroes.push({ schema: 'animastor.character/1', id: 'anna', voice: { timbre: 'Warm female voice.', manner: '', timbre_source: 'user' } });
                for (const [i, s] of b.chapters[0].scenes.entries()) {
                    s.type = 'dialogue';
                    s.units = [{ id: `iu-${i + 1}`, type: 'dialogue', text: line, audio: { speaker: 'anna', text: line } }];
                }
            }
            const hero = `/api/v1/book/${bookId}/heroes/${voice}/voice`;
            // 1. the auto reference (pinned by the backend, origin auto) voices sc-1
            const auto = lockReference(b, config.OUTPUT_DIR, voice, { candidateId: 'auto-1-1' });
            voiceOf(b, voice).reference.origin = 'auto';
            // made from the voice's current description → fresh (not §7.1 stale)
            voiceOf(b, voice).reference.source_timbre_sha256 = require('@animastor/vbook-runtime/voice').voiceSourceSha256({ id: voice, ...voiceOf(b, voice) });
            const refsOf = (t) => t.input_files.filter((f) => f.name.startsWith('vref_')).map((f) => f.sha256);
            const voiceChunk = async (sceneId) => {
                const tasks = [];
                for (let t = (await worker.claim()).body.task; t; t = (await worker.claim()).body.task) {
                    expect(t).to.include({ kind: 'audio_chunk', scene_id: sceneId });
                    tasks.push(t);
                    expect((await worker.put(t)).status).to.equal(200);
                }
                while (await orch().runLocalOnce()) { /* merge */ }
                await orch().sweepOnce();
                return tasks;
            };
            expect((await runScene('ch-1', 'sc-1')).status).to.equal(200);
            const first = await voiceChunk('sc-1');
            expect(first.length).to.be.above(0);
            for (const t of first) expect(refsOf(t)).to.include(auto.sha256);
            const firstHash = (await query(`SELECT input->>'scene_hash' AS h FROM gen_jobs WHERE job_id = $1`, [first[0].job_id])).rows[0].h;

            // 2. the person unpins the auto one, makes a candidate and pins it
            expect((await api('DELETE', `${hero}/reference`)).status).to.equal(200);
            const design = await api('POST', `${hero}/candidates/design`, { count: 1, client_action: { kind: 'user_click', source: 'hero_card.voice_design', action_id: `pin-${voice}`, trusted: true } });
            expect(design.status, JSON.stringify(design.body)).to.equal(200);
            const ct = (await worker.claim()).body.task;
            expect(ct.kind).to.equal('voice_reference');
            const phrase = ct.params['71'].inputs.text;
            expect((await worker.put(ct, candidateWav({ asr_transcript: phrase, verification_model: 'faster-whisper-small', words: phraseWords(phrase, { start: 0.2, end: 8.6 }) }))).status).to.equal(200);
            const cand = (await api('GET', `${hero}/candidates`)).body.candidates.find((c) => c.candidate_id === ct.unit_key);
            expect(cand).to.include({ status: 'ready', verification: 'passed' });
            expect(cand.sha256).to.not.equal(auto.sha256);
            const pin = await api('POST', `${hero}/reference`, { name: `${ct.unit_key}.wav`, locked: true });
            expect(pin.status, JSON.stringify(pin.body)).to.equal(200);
            expect(voiceOf(b, voice).reference).to.include({ candidate_id: ct.unit_key, sha256: cand.sha256, locked: true });
            expect(voiceOf(b, voice).reference).to.not.have.property('origin');
            const aff = (await api('GET', `${hero}/affected`)).body;
            expect(aff).to.include({ count: 1, hero_id: voice });
            expect(aff.scenes.map((s) => s.scene_id)).to.deep.equal(['sc-1']);

            // 3. «Перегенерировать» sc-1: the pinned file, a new scene_hash
            expect((await runScene('ch-1', 'sc-1')).status).to.equal(200);
            const regen = await voiceChunk('sc-1');
            expect(regen.length).to.equal(first.length);
            const pinnedName = `vref_${cand.sha256.slice(0, 32)}.wav`;
            for (const t of regen) {
                expect(refsOf(t)).to.include(cand.sha256);
                expect(refsOf(t)).to.not.include(auto.sha256);
                expect(JSON.stringify(t.params)).to.include(pinnedName);
                expect(JSON.stringify(t.params)).to.not.include(auto.name);
            }
            const regenHash = (await query(`SELECT input->>'scene_hash' AS h FROM gen_jobs WHERE job_id = $1`, [regen[0].job_id])).rows[0].h;
            expect(regenHash).to.not.equal(firstHash);
            expect((await api('GET', `${hero}/affected`)).body.count).to.equal(0);

            // 4. a scene voiced for the first time after the pin
            expect((await runScene('ch-1', 'sc-2')).status).to.equal(200);
            for (const t of await voiceChunk('sc-2')) {
                expect(refsOf(t)).to.include(cand.sha256);
                expect(refsOf(t)).to.not.include(auto.sha256);
            }
            // 5. a late auto candidate never replaces the person's pin (pinAuto, AUTO_VOICE_REFERENCE.md)
            const late = host.voiceRefs().pinAuto(b, heroStore(bookId), voice, 'auto-1-1');
            expect(late).to.include({ pinned: false, reason: 'pinned_by_person' });
            expect(voiceOf(b, voice).reference.candidate_id).to.equal(ct.unit_key);
        });
    }

    it('AUTO_VOICE_REFERENCE: серия без годного кандидата → сцены пропущены с причиной (В2); 2 серии в сутки → 409 auto_exhausted (В8); «Создать заново» → новая серия; review закрепляется с вердиктом (В5)', async () => {
        const b = books.get(bookId);
        b.book = { language: 'ru' };
        delete voiceOf(b, 'narrator').reference;
        const phrase = require('../ai/voice-reference-phrases.json').ru.narrative.text;
        const bad = candidateWav({ asr_transcript: 'совсем другой текст', verification_model: 'faster-whisper-small' });
        const runSeries = async (key, outcomes) => {
            const r = await runScene('ch-1', 'sc-1', { client_action_id: key });
            expect(r.status, JSON.stringify(r.body)).to.equal(200);
            for (const o of outcomes) {
                const t = (await worker.claim()).body.task;
                expect(t.kind).to.equal('voice_reference');
                if (o === 'error') expect((await worker.error(t, { error_class: 'deterministic', reason: 'design failed' })).status).to.equal(200);
                else expect((await worker.put(t, o)).status).to.equal(200);
            }
            return r.body.command_id;
        };
        // series 1: two rejected candidates, made one after another (В4)
        const c1 = await runSeries('s-1', [bad, bad]);
        await orch().sweepOnce();
        const agg = (await api('GET', `/api/v1/book/${bookId}/generate/progress`)).body;
        expect(agg.commands.find((c) => c.command_id === c1).skipped).to.deep.equal({ skipped_voice_auto_failed: ['sc-1'] });
        expect(await count(`SELECT count(*) AS n FROM gen_jobs WHERE book_id = $1 AND kind = 'audio_chunk'`, [bookId])).to.equal(0);
        expect(voiceOf(b, 'narrator')).to.not.have.property('reference');
        // series 2: a failed job and a rejected one
        await runSeries('s-2', ['error', bad]);
        // the third click of the day: 409 auto_exhausted
        const r3 = await runScene('ch-1', 'sc-1', { client_action_id: 's-3' });
        expect(r3.status).to.equal(409);
        expect(r3.body).to.include({ code: 'auto_exhausted', series_per_day: 2 });
        expect(r3.body.character_ids).to.deep.equal(['narrator']);
        // a person acts: «Создать заново» → a new series (3)
        expect((await api('POST', `/api/v1/book/${bookId}/heroes/narrator/voice/auto-reset`, {})).body).to.include({ saved: true, unpinned: false });
        const review = candidateWav({ asr_transcript: phrase, verification_model: 'faster-whisper-small', words: phraseWords(phrase, { start: 1.2, end: 8.6 }) });
        const c4 = await runSeries('s-4', [review, bad]);
        expect((await query(`SELECT unit_key FROM gen_jobs WHERE book_id = $1 AND kind = 'voice_reference' ORDER BY created_at DESC LIMIT 1`, [bookId])).rows[0].unit_key).to.equal('auto-3-2');
        // review is pinned after the series, with its verdict (the card says «прослушайте»)
        expect(voiceOf(b, 'narrator').reference).to.include({ candidate_id: 'auto-3-1', origin: 'auto', verdict: 'review' });
        const t = (await worker.claim()).body.task;
        expect(t).to.include({ kind: 'audio_chunk', scene_id: 'sc-1' });
        expect((await query(`SELECT count(*)::int AS n FROM gen_command_jobs WHERE command_id = $1`, [c4])).rows[0].n).to.equal(3);
        await orch().cancel({ bookId });
    });

    it('AUTO_VOICE_REFERENCE (core 2.1.1): auto-задача ПРИНЯТА между планированием и присоединением → вторая команда сама планирует сцену голоса', async () => {
        const b = books.get(bookId);
        b.book = { language: 'ru' };
        delete voiceOf(b, 'narrator').reference;
        const phrase = require('../ai/voice-reference-phrases.json').ru.narrative.text;
        const r1 = await runScene('ch-1', 'sc-1', { client_action_id: 'race-a1' });
        expect(r1.status, JSON.stringify(r1.body)).to.equal(200);
        const t = (await worker.claim()).body.task;
        expect(t).to.include({ kind: 'voice_reference', unit_key: 'auto-1-1' });
        raceHook = async () => {
            const up = await worker.put(t, candidateWav({ asr_transcript: phrase, verification_model: 'faster-whisper-small', words: phraseWords(phrase, { start: 0.2, end: 8.6 }) }));
            expect(up.status).to.equal(200);
        };
        const r2 = await runScene('ch-1', 'sc-1', { client_action_id: 'race-a2' });
        expect(raceHook, 'the hook ran').to.equal(null);
        expect(r2.status, JSON.stringify(r2.body)).to.equal(200);
        expect(voiceOf(b, 'narrator').reference).to.include({ candidate_id: 'auto-1-1', origin: 'auto' });
        const chunksOf = async (id) => (await query(
            `SELECT j.scene_id FROM gen_command_jobs l JOIN gen_jobs j ON j.job_id = l.job_id
             WHERE l.command_id = $1 AND j.kind = 'audio_chunk'`, [id])).rows.map((x) => x.scene_id);
        expect(await chunksOf(r1.body.command_id)).to.deep.equal(['sc-1']);
        expect(await chunksOf(r2.body.command_id)).to.deep.equal(['sc-1']);   // without 2.1.1: [] and the command ends empty
        expect(await count(`SELECT count(*) AS n FROM gen_jobs WHERE book_id = $1 AND kind = 'voice_reference'`, [bookId])).to.equal(1);
        await orch().cancel({ bookId });
    });

    it('AUTO_VOICE_REFERENCE (core 2.1.1): auto-задача ОКОНЧАТЕЛЬНО ПРОВАЛИЛАСЬ между планированием и присоединением → skipped_voice_auto_failed', async () => {
        const b = books.get(bookId);
        b.book = { language: 'ru' };
        delete voiceOf(b, 'narrator').reference;
        const bad = candidateWav({ asr_transcript: 'совсем другой текст', verification_model: 'faster-whisper-small' });
        const r1 = await runScene('ch-1', 'sc-1', { client_action_id: 'race-f1' });
        const t1 = (await worker.claim()).body.task;
        expect((await worker.put(t1, bad)).status).to.equal(200);            // rejected → auto-1-2
        const t2 = (await worker.claim()).body.task;
        expect(t2).to.include({ kind: 'voice_reference', unit_key: 'auto-1-2' });
        raceHook = async () => {
            expect((await worker.error(t2, { error_class: 'deterministic', reason: 'design failed' })).status).to.equal(200);
        };
        const r2 = await runScene('ch-1', 'sc-1', { client_action_id: 'race-f2' });
        expect(raceHook, 'the hook ran').to.equal(null);
        expect(r2.status, JSON.stringify(r2.body)).to.equal(200);
        expect(r2.body.summary.skipped_voice_auto_failed).to.deep.equal(['sc-1']);
        await orch().sweepOnce();
        const agg = (await api('GET', `/api/v1/book/${bookId}/generate/progress`)).body;
        for (const id of [r1.body.command_id, r2.body.command_id]) {
            expect(agg.commands.find((c) => c.command_id === id).skipped, id).to.deep.equal({ skipped_voice_auto_failed: ['sc-1'] });
        }
        expect(await count(`SELECT count(*) AS n FROM gen_jobs WHERE book_id = $1 AND kind = 'audio_chunk'`, [bookId])).to.equal(0);
    });

    // ── VOICE_REFERENCES.md: candidates → worker → strict check → lock ──
    function candidateWav(meta) {
        const base = toneWav(9);
        const text = Buffer.concat([Buffer.from(JSON.stringify(meta), 'utf8'), Buffer.from([0])]);
        const t2 = text.length % 2 ? Buffer.concat([text, Buffer.from([0])]) : text;
        const icmt = Buffer.concat([Buffer.from('ICMT'), Buffer.from(Uint32Array.of(t2.length).buffer), t2]);
        const body = Buffer.concat([Buffer.from('INFO'), icmt]);
        const list = Buffer.concat([Buffer.from('LIST'), Buffer.from(Uint32Array.of(body.length).buffer), body]);
        const out = Buffer.concat([base, list]);
        out.writeUInt32LE(out.length - 8, 4);
        return out;
    }

    it('референсы голоса на герое: кандидаты по явной команде → воркер → строгая сверка → закрепление; «Очистить кэш» не трогает voices/', async () => {
        const b = books.get(bookId);
        b.book = { language: 'ru' };
        b.heroes.push({ schema: 'animastor.character/1', id: 'anna', voice: { timbre: 'Warm female voice.', manner: 'Teasing.', timbre_source: 'user' } });
        const phrase = require('../ai/voice-reference-phrases.json').ru.conversational.text;
        const anna = `/api/v1/book/${bookId}/heroes/anna/voice`;

        // the old routes are gone
        expect((await api('GET', `/api/v1/book/${bookId}/voices/references`)).status).to.equal(404);
        expect((await api('POST', `/api/v1/book/${bookId}/voices/anna/reference`, { candidate_id: 'x' })).status).to.equal(404);

        expect((await api('POST', `${anna}/candidates/design`, { count: 2 })).body.error).to.equal('no_user_action');
        expect((await api('POST', `/api/v1/book/${bookId}/heroes/narrator/voice/candidates/design`, { client_action: { action_id: 'x0' } })).body.error).to.equal('reference_locked');
        expect((await api('POST', `/api/v1/book/${bookId}/heroes/nobody/voice/candidates/design`, { client_action: { action_id: 'x1' } })).body.error).to.equal('hero_not_found');
        const c = await api('POST', `${anna}/candidates/design`, { count: 2, client_action: { kind: 'user_click', source: 'hero_card.voice_design', action_id: 'v1', trusted: true } });
        expect(c.status).to.equal(200);
        expect(c.body.summary.jobs_created).to.equal(2);

        let list = (await api('GET', `${anna}/candidates`)).body;
        expect(list.reference_status).to.equal('missing');
        expect(list.design_description).to.equal('Warm female voice.');      // a character: timbre only
        expect(list.pending).to.equal(true);
        expect(list.candidates.map((x) => x.status)).to.deep.equal(['pending', 'pending']);
        expect(list.phrase.text).to.equal(phrase);

        const t1 = (await worker.claim()).body.task;
        const t2 = (await worker.claim()).body.task;
        for (const t of [t1, t2]) {
            expect(t.kind).to.equal('voice_reference');
            expect(t.params['1009'].class_type).to.equal('SaveAudioAnimastorReference');
            expect(t.params['71'].inputs).to.include({ text: phrase, voice_instruction: 'Warm female voice.', language: 'Russian' });
        }
        expect(t1.params['71'].inputs.seed).to.not.equal(t2.params['71'].inputs.seed);
        // case / punctuation / ё differ → still equal after normalisation (CER 0);
        // a lost clause → CER above the threshold (policy 2) → failed
        const ok = phrase.toUpperCase().replace(/[.,]/g, '').replace(/е/g, 'ё');
        const bad = phrase.replace(', времени у нас достаточно', '');
        expect((await worker.put(t1, candidateWav({ asr_transcript: ok, verification_model: 'faster-whisper-small', words: phraseWords(ok, { start: 0.2, end: 8.6 }) }))).status).to.equal(200);
        expect((await worker.put(t2, candidateWav({ asr_transcript: bad, verification_model: 'faster-whisper-small' }))).status).to.equal(200);

        list = (await api('GET', `${anna}/candidates`)).body;
        const byJob = (t) => list.candidates.find((x) => x.candidate_id === t.unit_key);
        const good = byJob(t1); const failed = byJob(t2);
        expect(list.pending).to.equal(false);
        expect(good).to.include({ name: `${t1.unit_key}.wav`, status: 'ready', verification: 'passed', source: 'designed', duration_ms: 9000, file: `voices/anna/${t1.unit_key}.wav`, pinned: false });
        expect(failed.verification).to.equal('failed');
        expect(failed.verification_problems).to.include('transcript_mismatch');
        // stored canonical: LIST cut, sha256 = the stored bytes
        const stored = fs.readFileSync(path.join(config.OUTPUT_DIR, buildId, 'voices', 'anna', `${t1.unit_key}.wav`));
        const vr = require('../src/audio/voice-references');
        expect(vr.parseWavMeta(stored)).to.equal(null);
        expect(vr.sha256(stored)).to.equal(good.sha256);
        const audio = await origFetch(`${base}${anna}/file/${t1.unit_key}.wav`);
        expect(audio.status).to.equal(200);
        expect(audio.headers.get('content-type')).to.equal('audio/wav');
        expect((await api('GET', `${anna}/file/..%2F..%2Fx.wav`)).status).to.be.oneOf([400, 404]);
        expect((await api('GET', `${anna}/file/${t1.unit_key}.mp3`)).body.error).to.equal('invalid_name');

        expect(good).to.include({ transcript_cer: 0, transcript_cer_max: 0.05, transcript_cer_review_max: 0.08, comparison_policy_version: 3, overridable: false, verification_override: false });
        // policy 3 (VOICE_REFERENCES.md §5.6): the verdict and the edges, without the raw timestamps
        expect(good).to.include({ verdict: 'approved' });
        expect(good.verdict_warnings).to.deep.equal([]);
        expect(good.head_check).to.deep.equal({ status: 'ok', raw_sec: 0.2, excess_sec: 0, extra_words: [] });
        expect(good.tail_check).to.deep.equal({ status: 'ok', raw_sec: 0.4, excess_sec: 0, extra_words: [] });
        expect(good).to.not.have.property('words');
        expect(failed).to.include({ verdict: 'retry_needed' });
        expect(failed.transcript_cer).to.be.above(0.08);
        expect(failed).to.include({ asr_transcript: bad, overridable: true, verification_override: false });
        expect(failed.transcript_diff.filter((d) => d.op !== 'equal')).to.deep.equal([{ op: 'delete', text: 'времени у нас достаточно,' }]);

        // a failed candidate: 409 without the flag (the answer says it can be overridden) …
        const no = await api('POST', `${anna}/reference`, { name: `${t2.unit_key}.wav`, locked: true });
        expect(no.status).to.equal(409);
        expect(no.body).to.include({ error: 'candidate_not_verified', overridable: true });
        expect((await api('POST', `${anna}/reference`, { name: `${t2.unit_key}.wav`, locked: true, override: 'yes' })).body.error).to.equal('bad_request');
        expect(voiceOf(b, 'anna')).to.not.have.property('reference');
        // … pinned with an explicit override («Использовать всё равно»)
        const forced = await api('POST', `${anna}/reference`, { name: `${t2.unit_key}.wav`, locked: true, override: true });
        expect(forced.status).to.equal(200);
        expect(forced.body.verification_override).to.equal(true);
        expect(voiceOf(b, 'anna').reference).to.include({ candidate_id: t2.unit_key, verification: 'passed', locked: true });
        list = (await api('GET', `${anna}/candidates`)).body;
        expect(list.reference_status).to.equal('ok');
        expect(list.reference_verification_override).to.equal(true);
        expect(byJob(t2)).to.include({ pinned: true, verification_override: true });
        expect((await api('DELETE', `${anna}/reference`)).status).to.equal(200);
        expect((await api('POST', `${anna}/reference`, { name: `${t1.unit_key}.wav`, locked: false })).body.error).to.equal('locked_required');
        const lock = await api('POST', `${anna}/reference`, { name: `${t1.unit_key}.wav`, locked: true, override: true });
        expect(lock.status).to.equal(200);
        expect(lock.body.verification_override).to.equal(false);      // a passed candidate: the flag changes nothing
        const timbreSha = crypto.createHash('sha256').update('Warm female voice.', 'utf8').digest('hex');
        expect(voiceOf(b, 'anna').reference).to.include({ file: `voices/anna/${t1.unit_key}.wav`, ref_text: phrase, source: 'designed', sha256: good.sha256, verification: 'passed', locked: true, source_timbre_sha256: timbreSha });
        expect(voiceOf(b, 'anna').reference.seed).to.equal(t1.params['71'].inputs.seed);
        list = (await api('GET', `${anna}/candidates`)).body;
        expect(list.reference_status).to.equal('ok');
        expect(list.reference_outdated).to.equal(false);
        expect(list.reference_verification_override).to.equal(false);
        expect(byJob(t1).pinned).to.equal(true);
        // a new timbre → reference_outdated; nothing is regenerated by itself
        voiceOf(b, 'anna').timbre = 'Husky female voice.';
        expect((await api('GET', `${anna}/candidates`)).body).to.include({ reference_outdated: true, reference_status: 'stale', reference_freshness: 'stale', reference_warning: 'reference_passport_changed' });
        // the old candidate pinned again after the edit stays stale
        expect((await api('DELETE', `${anna}/reference`)).status).to.equal(200);
        expect((await api('POST', `${anna}/reference`, { name: `${t1.unit_key}.wav`, locked: true })).status).to.equal(200);
        expect((await api('GET', `${anna}/candidates`)).body.reference_freshness).to.equal('stale');
        voiceOf(b, 'anna').timbre = 'Warm female voice.';
        expect((await api('GET', `${anna}/candidates`)).body).to.include({ reference_status: 'ok', reference_freshness: 'fresh', reference_warning: null });
        expect(await count(`SELECT count(*) AS n FROM gen_jobs WHERE book_id = $1 AND kind = 'voice_reference' AND status = 'queued'`, [bookId])).to.equal(0);

        expect((await api('DELETE', `${anna}/candidates/${t1.unit_key}.wav`)).body.error).to.equal('candidate_locked');
        expect((await api('DELETE', `${anna}/candidates/${t2.unit_key}.wav`)).status).to.equal(200);

        // В3: cache clear keeps voices/
        fs.writeFileSync(path.join(config.OUTPUT_DIR, buildId, 'generated.mp3'), 'x');
        await api('DELETE', `/api/v1/book/${bookId}/cache`);
        expect(fs.existsSync(path.join(config.OUTPUT_DIR, buildId, 'voices', 'anna', `${t1.unit_key}.wav`))).to.equal(true);

        expect((await api('DELETE', `${anna}/reference`)).status).to.equal(200);
        expect(voiceOf(b, 'anna')).to.not.have.property('reference');
    });

    it('сбой кандидата (05.12.2026): retriable comfyui_restarted_prompt_lost → повтор по политике (кандидат «создаётся» + retry), исчерпано → failed с ошибкой; удалить и создать заново; «осиротевший» pending → job_missing', async () => {
        const b = books.get(bookId);
        b.book = { language: 'ru' };
        b.heroes.push({ schema: 'animastor.character/1', id: 'vera', voice: { timbre: 'Bright young voice.' } });
        const vera = `/api/v1/book/${bookId}/heroes/vera/voice`;
        const LOST = 'comfyui_restarted_prompt_lost: ComfyUI was unreachable and came back without the prompt (not in /queue, not in /history)';
        const c = await api('POST', `${vera}/candidates/design`, { count: 1, client_action: { action_id: 'vera-1' } });
        expect(c.status, JSON.stringify(c.body)).to.equal(200);
        const claimVera = async () => {
            const t = (await worker.claim()).body.task;
            expect(t, 'a voice_reference task').to.include({ kind: 'voice_reference' });
            return t;
        };
        let t = await claimVera();
        const candId = t.unit_key;
        // attempt 1 and 2: the worker reports the retriable error → requeued by the transient policy
        for (const attempt of [1, 2]) {
            expect(t.attempt).to.equal(attempt);
            const e = await worker.error(t, { error_class: 'transient', reason: LOST, worker_version: '3.0.1' });
            expect(e.status).to.equal(200);
            expect(e.body).to.include({ job_status: 'queued', retry: true });
            const list = (await api('GET', `${vera}/candidates`)).body;
            const cand = list.candidates.find((x) => x.candidate_id === candId);
            expect(list.pending).to.equal(true);
            expect(cand.status).to.equal('pending');
            expect(cand.retry).to.include({ attempt, max_attempts: 3, error_class: 'transient' });
            expect(cand.retry.error).to.match(/^comfyui_restarted_prompt_lost: /);
            expect(Date.parse(cand.retry.not_before)).to.be.greaterThan(Date.now() + 10_000);   // pause 30 s / 120 s
            await query(`UPDATE gen_jobs SET not_before = now() WHERE job_id = $1`, [t.job_id]);
            t = await claimVera();
            expect(t.unit_key).to.equal(candId);
        }
        // attempt 3 (the last one) → the job fails → the candidate leaves «создаётся…»
        expect(t.attempt).to.equal(3);
        const last = await worker.error(t, { error_class: 'transient', reason: LOST, worker_version: '3.0.1' });
        expect(last.body).to.include({ job_status: 'failed', retry: false });
        let list = (await api('GET', `${vera}/candidates`)).body;
        let cand = list.candidates.find((x) => x.candidate_id === candId);
        expect(list.pending).to.equal(false);
        expect(cand).to.include({ status: 'failed', error_class: 'transient' });
        expect(cand.error).to.match(/^comfyui_restarted_prompt_lost: /);
        expect(cand).to.not.have.property('retry');
        // the user repeats: delete the failed candidate, create a new one
        expect((await api('DELETE', `${vera}/candidates/${candId}.wav`)).status).to.equal(200);
        const again = await api('POST', `${vera}/candidates/design`, { count: 1, client_action: { action_id: 'vera-2' } });
        expect(again.status).to.equal(200);
        expect(again.body.summary.jobs_created).to.equal(1);
        const t2 = await claimVera();
        expect((await worker.put(t2, candidateWav({ asr_transcript: t2.params['71'].inputs.text, verification_model: 'faster-whisper-small', whisper_device: 'cpu', compute_type: 'int8', whisper_device_source: 'default' }))).status).to.equal(200);
        list = (await api('GET', `${vera}/candidates`)).body;
        expect(list.candidates.map((x) => x.status)).to.deep.equal(['ready']);
        // the device faster-whisper really ran on is kept in the candidate metadata
        const meta2 = JSON.parse(fs.readFileSync(path.join(config.OUTPUT_DIR, buildId, 'voices', 'vera', `${t2.unit_key}.json`), 'utf8'));
        expect(meta2).to.include({ whisper_device: 'cpu', whisper_compute_type: 'int8', whisper_device_source: 'default' });

        // a pending candidate without any job (older than 10 min) → failed job_missing
        const dir = path.join(config.OUTPUT_DIR, buildId, 'voices', 'vera');
        fs.writeFileSync(path.join(dir, 'corphan01.json'), JSON.stringify({
            candidate_id: 'corphan01', character_id: 'vera', book_id: bookId, source: 'designed', status: 'pending',
            created_at: new Date(Date.now() - 11 * 60 * 1000).toISOString(),
        }));
        fs.writeFileSync(path.join(dir, 'cfresh01.json'), JSON.stringify({
            candidate_id: 'cfresh01', character_id: 'vera', book_id: bookId, source: 'designed', status: 'pending',
            created_at: new Date().toISOString(),
        }));
        list = (await api('GET', `${vera}/candidates`)).body;
        expect(list.candidates.find((x) => x.candidate_id === 'corphan01')).to.include({ status: 'failed', error_class: 'job_missing' });
        expect(list.candidates.find((x) => x.candidate_id === 'cfresh01').status).to.equal('pending');
        fs.unlinkSync(path.join(dir, 'cfresh01.json'));
    });

    it('загрузка своего образца на герое: multipart (singleUpload), только по явной команде, текст из формы становится ref_text', async () => {
        const b = books.get(bookId);
        b.book = { language: 'ru' };
        b.heroes.push({ schema: 'animastor.character/1', id: 'boris', voice: { timbre: 'Low male voice.' } });
        const url = `${base}/api/v1/book/${bookId}/heroes/boris/voice/candidates/upload`;
        const form = (withAction) => {
            const fd = new FormData();
            fd.append('file', new Blob([toneWav(6)], { type: 'audio/wav' }), 'sample.wav');
            fd.append('ref_text', 'Я пришёл домой поздно.');
            if (withAction) fd.append('client_action', JSON.stringify({ kind: 'user_click', source: 'hero_card.voice_upload', action_id: 'u1', trusted: true }));
            return fd;
        };
        const noAction = await origFetch(url, { method: 'POST', body: form(false) });
        expect(noAction.status).to.equal(400);
        expect((await noAction.json()).error).to.equal('no_user_action');
        const r = await origFetch(url, { method: 'POST', body: form(true) });
        const body = await r.json();
        expect(r.status, JSON.stringify(body)).to.equal(200);
        expect(body.name).to.match(/^c[0-9a-z]+\.wav$/);
        const list = (await api('GET', `/api/v1/book/${bookId}/heroes/boris/voice/candidates`)).body;
        expect(list.candidates).to.have.length(1);
        expect(list.candidates[0]).to.include({ status: 'pending', source: 'uploaded' });
        const t = (await worker.claim()).body.task;
        expect(t.kind).to.equal('voice_reference');
        expect((await worker.put(t, candidateWav({ asr_transcript: 'я пришел домой поздно', verification_model: 'faster-whisper-small' }))).status).to.equal(200);
        const after = (await api('GET', `/api/v1/book/${bookId}/heroes/boris/voice/candidates`)).body.candidates[0];
        expect(after).to.include({ status: 'ready', ref_text: 'Я пришёл домой поздно.', ref_text_source: 'user' });
        // an uploaded reference is never stale, whatever the timbre becomes: only the warning (§7.1)
        const pin = await api('POST', `/api/v1/book/${bookId}/heroes/boris/voice/reference`, { name: after.name, locked: true });
        expect(pin.status, JSON.stringify(pin.body)).to.equal(200);
        expect(pin.body.reference.source).to.equal('uploaded');
        expect(pin.body.reference.source_timbre_sha256).to.equal(crypto.createHash('sha256').update('Low male voice.', 'utf8').digest('hex'));
        voiceOf(b, 'boris').timbre = 'Another timbre entirely.';
        expect((await api('GET', `/api/v1/book/${bookId}/heroes/boris/voice/candidates`)).body).to.include({ reference_outdated: false, reference_status: 'ok', reference_freshness: 'user_uploaded', reference_warning: 'reference_passport_changed' });
        // too large → 413 from the upload limit, nothing stored
        const big = new FormData();
        big.append('file', new Blob([Buffer.alloc(21 * 1024 * 1024)], { type: 'audio/wav' }), 'big.wav');
        big.append('client_action', JSON.stringify({ action_id: 'u2' }));
        const tooBig = await origFetch(url, { method: 'POST', body: big });
        expect(tooBig.status).to.equal(413);
    });

});
