// IMAGE_REFERENCES.md stage 2 (Р20–Р25): the look reference A, the auto series inside an image
// command, frames by references, the book profile. Part 1 — the service on a content folder;
// part 2 — the whole flow over HTTP with a fake image worker (PG of the test stack).
'use strict';

const { expect } = require('chai');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const http = require('http');
const express = require('express');
const sharp = require('sharp');

const ir = require('../src/image/image-references');
const port = require('@animastor/vbook-runtime/image-refs.cjs');
const runtime = require('@animastor/vbook-runtime');

const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const crc32 = (buf) => { let c = 0xffffffff; for (const b of buf) { c ^= b; for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1); } return (c ^ 0xffffffff) >>> 0; };
function chunk(type, data) {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
    return Buffer.concat([len, td, crc]);
}
let picNo = 1;
function picture(w, h, meta = null) {
    const raw = crypto.createHash('shake256', { outputLength: (w * 3 + 1) * h }).update(String(picNo += 1)).digest();
    for (let y = 0; y < h; y += 1) raw[y * (w * 3 + 1)] = 0;
    const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
    const text = meta ? [chunk('tEXt', Buffer.from(`animastor\0${JSON.stringify(meta)}`, 'latin1'))] : [];
    return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), ...text, chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
const check = (over) => ({ policy_version: 1, faces: [], face_count: 0, face_share: 0, luma: { mean: 120, std: 40 }, teeth: 0, bottom: null, identity: null, error: null, ...over });
const meta = (kind, c) => ({ schema: 'animastor.image_ref.v2', kind, node_version: '0.3.0', warnings: [], check: c });
const W = 256; const H = 340;
/** a portrait: the share of the face, the teeth */
const portraitPic = (share = 0.4, teeth = 0) => picture(96, 128, meta('portrait', check(share === null ? {} : { faces: [{ share, score: 0.9, box: [20, 20, 50, 60] }], face_count: 1, face_share: share, teeth })));
/** A: one small face, the feet, the likeness */
const outfitPic = (similarity = 0.8, feet = true) => picture(W, H, meta('full_body', check({
    faces: [{ share: 0.02, score: 0.9, box: [110, 20, 36, 44] }], face_count: 1, face_share: 0.02, teeth: 0,
    bottom: { step: 1, std: 2, clear: feet }, identity: { name: 'sface', similarity, error: null },
})));

const hero = (id, over = {}) => ({
    schema: 'animastor.character/1', id, name: id,
    passport: { appearance: `${id} appearance, a small mole on the left cheek`, clothes: 'grey shirt, black trousers, brown boots' },
    looks: [{ id: 'coat', label: 'coat', fields: { clothes: 'long dark coat, boots' } }, { id: 'beard', label: 'beard', fields: { appearance: `${id} with a beard` } }],
    ...over,
});
function provider() {
    const wf = require('animastor-comfyui-workflow-connector').workflowLoader;
    wf.configure({ workflowsDir: path.join(__dirname, '../ai/workflows'), connectorsDir: path.join(__dirname, '../ai/connectors') });
    wf.loadWorkflows();
    return require('@animastor/generation').comfyuiProvider;
}

describe('look reference A — the service (content folder, no PG)', () => {
    let dir; let svc; let book; let p;
    const B = 'bld-a';
    const none = { query: async () => ({ rows: [] }) };
    const h = () => book.heroes[0];
    before(() => { p = provider(); });
    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'iref2-'));
        svc = ir.createImageReferences({ outputDir: dir });
        book = { manifest: { book_id: 'a', build_id: B }, book: {}, heroes: [hero('yura')], chapters: [] };
    });
    afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
    /** plan + place one candidate */
    async function make(look, kind, n, pic, series = 1) {
        const info = svc.seriesInfo(book, 'yura', look, kind);
        const u = svc.planCandidateForTest ? null : (await svc.planUnits(book, 'a', { character_id: 'yura', look, kind, series }, p,
            n === 1 ? { db: none } : { afterRef: `yura.${look}`, afterUnit: `m-${kind === 'full_body' ? 'a' : ''}${series}-${n - 1}` }))[0];
        expect(info.episodic).to.equal(null);
        const f = svc.paths.candidateFile(B, 'yura', look, u.unit_key);
        fs.writeFileSync(f, pic);
        svc.onCandidatePlaced({ ...u, book_id: 'a', job_id: crypto.randomUUID() }, f);
        return { u, c: await svc.makeWaist(B, 'yura', look, u.unit_key) };
    }
    async function withPortrait() { await make('base', 'portrait', 1, portraitPic()); svc.pinCandidate(book, h(), 'base', 'm-1-1'); }

    it('needs a portrait: 409 image_reference_portrait_required; then img-qwen-edit-outfit from the portrait, 1024×1360, the exact prompt', async () => {
        const err = await svc.preflight(none, book, 'a', 'yura', 'coat', 'full_body').then(() => null, (e) => e);
        expect(err).to.include({ code: 'image_reference_portrait_required', status: 409 });
        await withPortrait();
        const [u] = await svc.planUnits(book, 'a', { character_id: 'yura', look: 'coat', kind: 'full_body' }, p, { db: none });
        expect(u).to.include({ scene_id: 'yura.coat', unit_key: 'm-a1-1', kind: 'image_reference' });
        const wf = JSON.parse(u.input.workflow_json);
        const ref = h().image_refs[0];
        expect(u.input.inputs).to.have.length(1);
        expect(u.input.inputs[0]).to.include({ name: `iref_${ref.sha256.slice(0, 32)}.png`, sha256: ref.sha256 });
        expect(wf['201'].inputs.image).to.equal(u.input.inputs[0].name);
        expect(wf['110'].inputs).to.include({ width: 1024, height: 1360 });
        expect(wf['120'].inputs).to.include({ steps: 20, cfg: 2 });
        expect(wf['109'].inputs.prompt).to.equal('other people, crowd');
        expect(wf['108'].inputs.prompt).to.equal('Picture 1 — yura: identity (face, hair) of this person; keep the same face, hair and neutral expression, closed mouth, no smile. '
            + 'Full-length studio photo of this one person from head to toe, standing upright, facing the camera, arms relaxed, the whole body inside the frame with space above the head and below the feet, both shoes fully visible. '
            + 'Outfit: long dark coat, boots. Plain neutral grey seamless background, soft even light, photorealistic.');
    });

    it('verdict of A: one face, feet inside, the likeness only orders; no likeness → review', () => {
        const v = (over) => ir.outfitCandidateVerdict(check({ faces: [{ share: 0.02 }], face_count: 1, face_share: 0.02, bottom: { clear: true }, identity: { similarity: 0.4 }, ...over }));
        expect(v({})).to.include({ verdict: 'approved', score: 40 });
        expect(v({ faces: [{ share: 0.02 }, { share: 0.02 }], face_count: 2 }).problems).to.deep.equal(['multiple_faces']);
        expect(v({ identity: { similarity: null } })).to.include({ verdict: 'review' });
        expect(v({ error: 'x' }).problems).to.deep.equal(['no_check']);
    });

    // owner 18.12.2026 (reports/2026-12-18/image-refs-feet.md): the soles at the bottom edge are no reason to throw A away
    it('verdict of A: feet_cut alone with a likeness → review + feet_near_edge, scored by the likeness; otherwise retry_needed', () => {
        const v = (over) => ir.outfitCandidateVerdict(check({ faces: [{ share: 0.02 }], face_count: 1, face_share: 0.02, bottom: { clear: false }, identity: { similarity: 0.4 }, ...over }));
        expect(v({})).to.deep.include({ verdict: 'review', problems: [], warnings: ['feet_near_edge'], score: 40 });
        expect(v({ identity: { similarity: null } }), 'no likeness').to.deep.include({ verdict: 'retry_needed', problems: ['feet_cut'], score: 0 });
        expect(v({ identity: null }), 'no SFace at all').to.deep.include({ verdict: 'retry_needed', problems: ['feet_cut'] });
        expect(v({ faces: [], face_count: 0, face_share: 0 }), 'no face').to.deep.include({ verdict: 'retry_needed', problems: ['no_face'] });
        expect(v({ faces: [{ share: 0.02 }, { share: 0.02 }], face_count: 2 }), 'two faces').to.deep.include({ verdict: 'retry_needed', problems: ['multiple_faces'] });
        expect(v({ luma: { mean: 1, std: 1 } }), 'blank').to.include({ verdict: 'retry_needed' });
        expect(v({ error: 'x' }).problems).to.deep.equal(['no_check']);
        expect(v({ bottom: null }), 'no strip measured (node 0.2.0) with a likeness: the same rule').to.include({ verdict: 'review' });
    });

    it('the two A of the prod book (node 0.3.1, soles 0 / 5 px above the edge) → review, the better likeness wins', () => {
        const fx = require('./fixtures/image-refs/a-feet-near-edge.json').candidates;
        const vs = fx.map((c) => ({ id: c.candidate_id, node: c.node_verdict, ...ir.outfitCandidateVerdict(c.check) }));
        for (const x of vs) {
            expect(x.node, 'the node (twin, a known tail) still says').to.equal('retry_needed');
            expect(x).to.deep.include({ verdict: 'review', problems: [], warnings: ['feet_near_edge'] });
        }
        expect(vs.map((x) => x.score)).to.deep.equal([83.47, 84.61]);
        expect(ir.verdictIsBetter(vs[1], vs[0])).to.equal(true);
        expect(ir.verdictIsBetter(vs[0], vs[1])).to.equal(false);
    });

    it('portraits: the verdict, then the larger face; teeth take no part in the choice', () => {
        const a = { verdict: 'approved', score: 50, teeth: 0.2 };
        const b = { verdict: 'approved', score: 35, teeth: 0.0 };
        expect(ir.verdictIsBetter(a, b)).to.equal(true);
        expect(ir.verdictIsBetter(b, a)).to.equal(false);
        expect(ir.verdictIsBetter({ ...b, score: 50 }, a), 'a tie keeps the first').to.equal(false);
        expect(ir.verdictIsBetter({ verdict: 'review', score: 90, teeth: 0 }, a)).to.equal(false);
    });

    it('A-waist: the rectangle of the recipe, 768×1024, recorded with A and pinned with it; a lost crop is made again byte for byte', async () => {
        expect(ir.waistRect([400, 100, 100, 120], 1024, 1360)).to.deep.equal({ left: 223, top: 46, width: 455, height: 606 });
        expect(ir.waistRect([10, 5, 100, 120], 1024, 1360)).to.include({ left: 0, top: 0 });
        expect(ir.waistRect(null, 10, 10)).to.equal(null);
        await withPortrait();
        const { c } = await make('base', 'full_body', 1, outfitPic());
        expect(c.waist.file).to.equal('refs/images/yura/base.m-a1-1.waist.png');
        const f = path.join(dir, B, c.waist.file);
        expect(await sharp(f).metadata()).to.include({ width: 768, height: 1024, format: 'png' });
        const r = svc.pinCandidate(book, h(), 'base', 'm-a1-1').reference;
        expect(r).to.deep.include({ kind: 'full_body', locked: true, waist: c.waist, portrait_sha256: h().image_refs[0].sha256 });
        expect(svc.classify(book, 'yura', 'base')).to.deep.equal({ kind: 'ok' });
        expect(svc.frameReference(book, 'yura', 'base', 'waist')).to.include({ sha256: c.waist.sha256 });
        fs.unlinkSync(f);
        expect(svc.classify(book, 'yura', 'base')).to.include({ kind: 'broken', step: 'full_body', status: 'missing' });
        expect(await svc.restoreWaist(book, 'yura', 'base')).to.equal(true);
        expect(svc.classify(book, 'yura', 'base')).to.deep.equal({ kind: 'ok' });
    });

    it('what is next for a look: portrait → A; clothes / appearance / portrait changed → made again; coat uses the base portrait', async () => {
        const step = (look) => { const c = svc.classify(book, 'yura', look); return [c.kind, c.step, c.look_id].filter(Boolean).join(':'); };
        expect([step('base'), step('coat'), step('beard')]).to.deep.equal(['auto:portrait:base', 'auto:portrait:base', 'auto:portrait:beard']);
        await withPortrait();
        expect([step('base'), step('coat'), step('beard')]).to.deep.equal(['auto:full_body:base', 'auto:full_body:coat', 'auto:portrait:beard']);
        await make('coat', 'full_body', 1, outfitPic());
        svc.pinCandidate(book, h(), 'coat', 'm-a1-1');
        expect([step('base'), step('coat')]).to.deep.equal(['auto:full_body:base', 'ok']);
        h().looks[0].fields.clothes = 'white coat';
        expect(svc.outfitReferenceOf(book, 'yura', 'coat')).to.deep.include({ state: 'outdated', reasons: ['outfit_changed'] });
        expect(step('coat')).to.equal('auto:full_body:coat');
        h().looks[0].fields.clothes = 'long dark coat, boots';
        expect(step('coat')).to.equal('ok');
        fs.appendFileSync(path.join(dir, B, h().image_refs[0].file), 'x');
        expect(step('coat'), 'a fresh A does not need the portrait file').to.equal('ok');
        expect(svc.classify(book, 'yura', 'base')).to.include({ kind: 'broken', step: 'portrait', status: 'mismatch' });
    });

    it('a pinned A cannot be deleted; the crop goes with its candidate; kinds do not mix in the lists', async () => {
        await withPortrait();
        await make('base', 'full_body', 1, outfitPic());
        await make('base', 'full_body', 2, outfitPic());
        svc.pinCandidate(book, h(), 'base', 'm-a1-1');
        expect(() => svc.deleteCandidate(book, 'yura', 'base', 'm-a1-1')).to.throw().with.property('code', 'reference_locked');
        svc.deleteCandidate(book, 'yura', 'base', 'm-a1-2');
        expect(fs.readdirSync(path.join(dir, B, 'refs/images/yura')).filter((n) => n.includes('m-a1-2'))).to.deep.equal([]);
        expect(svc.listCandidates(book, 'yura', 'base', 'full_body').map((c) => [c.candidate_id, c.pinned])).to.deep.equal([['m-a1-1', true]]);
        expect(svc.listCandidates(book, 'yura', 'base').map((c) => c.candidate_id)).to.deep.equal(['m-1-1']);
    });

    it('pinAuto: a usable reference of a person wins; a candidate of an older look is not pinned', async () => {
        const store = { update: (_id, f) => { book.heroes[0] = f(JSON.parse(JSON.stringify(h()))); return h(); } };
        await make('base', 'portrait', 1, portraitPic());
        await make('base', 'portrait', 2, portraitPic());
        svc.pinCandidate(book, h(), 'base', 'm-1-1');
        expect(svc.pinAuto(book, store, 'yura', 'base', 'm-1-2')).to.deep.equal({ pinned: false, reason: 'pinned_by_person' });
        port.setLookImageRef(h(), 'base', null);
        h().passport.appearance = 'another man';
        expect(svc.pinAuto(book, store, 'yura', 'base', 'm-1-2')).to.deep.equal({ pinned: false, reason: 'look_changed' });
    });
});

describe('frames by references — an image command over HTTP (orchestration v2, fake image worker)', function () {
    this.timeout(90000);
    const { query, getPool } = require('../src/storage/postgres/database');
    const { runMigrations } = require('../src/storage/postgres/schema');
    const config = require('../src/config/runtime-config');
    const gen = require('@animastor/orchestration').gen;
    const layerConfig = require('../src/services/layer-config');
    const { createOrchV2Host } = require('../src/orchestration-v2');
    const { createV2Routes } = require('../src/orchestration-v2/routes');
    const { registerParamGuards } = require('../src/middleware/input-guard');
    const { createHostReadiness } = require('../src/services/readiness-host');
    const { createMockRedis } = require('./mocks/redis-mock');

    const KEY = 'test-hub-key-image-refs-2';
    const stamp = `irf2${Date.now().toString(36)}`;
    const books = new Map();
    const fetch0 = global.fetch;
    const vbook = { ...runtime, loadBook: (id) => books.get(id) || null };
    const heroStore = (id) => ({
        update: (heroId, mutate) => {
            const b = books.get(id);
            const i = b.heroes.findIndex((x) => x.id === heroId);
            if (i < 0) return null;
            // a write gives a new book object, as the real store (reload from disk)
            const heroes = [...b.heroes]; heroes[i] = mutate(JSON.parse(JSON.stringify(b.heroes[i])));
            books.set(id, { ...b, heroes });
            return heroes[i];
        },
    });
    let server; let base; let host; let redis; let userId; let workspaceId; let workerId; let bookId; let buildId;

    const unit = (id, shot, state, prompt = 'a quiet room') => ({ id, text: 't', ...(state ? { state } : {}), image: { shot, prompt } });
    const newBook = () => ({
        manifest: { book_id: bookId, build_id: buildId }, book: { language: 'en' }, bible: {}, locations: {},
        heroes: [hero('yura'), hero('svetlana')],
        chapters: [{ chapter_id: 'ch-1', scenes: [
            { scene_id: 'sc-1', participants: ['yura', 'svetlana'], units: [unit('iu-a', 'close', { yura: 'calm' }), unit('iu-b', 'wide', { yura: 'calm', svetlana: 'sad' }), unit('iu-c', 'environment', null)] },
            { scene_id: 'sc-2', participants: ['yura'], looks: { yura: 'coat' }, units: [unit('iu-d', 'medium', { yura: 'calm' })] },
            { scene_id: 'sc-3', participants: [], units: [unit('iu-e', 'wide', null)] },
        ] }],
    });
    const api = async (method, url, body, headers = {}) => {
        const r = await fetch0(`${base}${url}`, { method, headers: { 'content-type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
        const buf = Buffer.from(await r.arrayBuffer());
        let json = null; try { json = JSON.parse(buf.toString('utf8')); } catch (_) { /* binary */ }
        return { status: r.status, body: json, buf };
    };
    // IMAGE_REFERENCES §8.1: the fake node has Edit-2511 — it reports the profile as worker 3.1.0 does
    const EDIT = ['image/qwen-image', 'image/qwen-image-edit'];
    const claim = async (profiles = EDIT) => (await api('POST', '/internal/gen/claim', { worker_id: workerId, worker_type: 'image', ...(profiles ? { profiles } : {}) }, { 'x-api-key': KEY })).body.task;
    const imagePath = () => require('../src/image/image-path').hostImagePath();
    const reportEdit = async () => {
        await query(`UPDATE workers SET capabilities = '{"profiles":["image/qwen-image","image/qwen-image-edit"],"profiles_seen":["image/qwen-image","image/qwen-image-edit"]}'::jsonb WHERE worker_id = $1`, [workerId]);
        imagePath().clear();
    };
    const put = async (task, buf) => {
        const r = await fetch0(task.upload_url, { method: 'PUT', headers: { authorization: `Bearer ${task.upload_token}`, 'content-type': 'image/png' }, body: buf });
        const b = await r.json();
        expect(r.status, JSON.stringify(b)).to.equal(200);
        return b;
    };
    /** the picture a good node would return for a task */
    const good = (t) => (t.kind !== 'image_reference' ? picture(96, 128) : t.unit_key.includes('-a') ? outfitPic() : portraitPic());
    /** run the fake worker dry; returns [`scene/unit`, …] in the order of the claims */
    async function work(draw = good, max = 60, profiles = EDIT) {
        const seen = [];
        for (let i = 0; i < max; i += 1) {
            const t = await claim(profiles);
            if (!t) return seen;
            seen.push(`${t.scene_id}/${t.unit_key}`);
            for (const f of t.input_files || []) {
                const r = await fetch0(f.url, { headers: { authorization: `Bearer ${t.upload_token}` } });
                expect(sha(Buffer.from(await r.arrayBuffer())), `input ${f.name}`).to.equal(f.sha256);
            }
            await put(t, draw(t));
        }
        throw new Error(`worker did not run dry: ${seen.join(' ')}`);
    }
    const command = (over = {}) => host.orch().createCommand({
        bookId, userId, workspaceId, layers: ['image'], scope: { level: 'book' }, clientActionId: crypto.randomUUID(), ...over,
    });
    const refused = (over) => command(over).then(() => null, (e) => e);
    const parts = async (sc) => ((await query(`SELECT metadata->'gen_parts' AS p FROM scene_assets WHERE book_id = $1 AND scene_id = $2 AND asset_type = 'image'`, [bookId, sc])).rows[0] || {}).p || {};
    const skips = async (id) => (await query('SELECT scene_id, reason FROM gen_command_skips WHERE command_id = $1 ORDER BY scene_id', [id])).rows.map((r) => `${r.scene_id}:${r.reason}`);
    const yura = () => books.get(bookId).heroes[0];
    const H = (id = 'yura') => `/api/v1/book/${bookId}/heroes/${id}`;

    before(async () => {
        await runMigrations();
        await gen.migrate(getPool());
        provider();
        userId = (await query(`INSERT INTO users (username, password_hash) VALUES ($1, 'x') RETURNING user_id`, [`u-${stamp}`])).rows[0].user_id;
        workspaceId = (await query(`INSERT INTO workspaces (name, type, owner_user_id) VALUES ($1, 'personal', $2) RETURNING id`, [`w-${stamp}`, userId])).rows[0].id;
        workerId = (await query(`INSERT INTO workers (workspace_id, name, worker_type, mode, token_hash, created_by, last_seen)
                                 VALUES ($1, 'fake-image', 'image', 'private', $2, $3, floor(extract(epoch from now()))::bigint) RETURNING worker_id`, [workspaceId, `th-${stamp}`, userId])).rows[0].worker_id;
        redis = createMockRedis();
        server = http.createServer();
        await new Promise((r) => server.listen(0, '127.0.0.1', r));
        base = `http://127.0.0.1:${server.address().port}`;
    });
    beforeEach(async () => {
        bookId = `${stamp}-${crypto.randomBytes(3).toString('hex')}`;
        buildId = `bld-${bookId}`;
        books.set(bookId, newBook());
        await query(`INSERT INTO books (book_id, title, workspace_id, user_id, orchestration) VALUES ($1, 't', $2, $3, 'v2')`, [bookId, workspaceId, userId]);
        await query(`UPDATE workers SET last_seen = floor(extract(epoch from now()))::bigint, current_job_id = NULL WHERE worker_id = $1`, [workerId]);
        host = createOrchV2Host({
            env: { ORCH_V2_ENABLED: '1', ORCH_V2_UPLOAD_SECRET: 'image-refs-2-upload-secret-0123456789abcdef', ORCH_V2_PUBLIC_URL: base },
            hasFfmpeg: () => true, getPool, redis, layerConfig, book: vbook, outputDir: config.OUTPUT_DIR, heroStore,
            gpuDispatcher: require('../src/runtime/worker-lanes'), timers: false, listen: false, log: () => {},
        });
        await host.start();
        const app = express();
        registerParamGuards(app);
        app.use(express.json());
        app.use((req, _res, next) => { req.user = { userId, username: 'u', role: 'user' }; next(); });
        const routes = createV2Routes({
            host, config: { GPU_HUB_API_KEY: KEY, shareFeaturesEnabled: () => false },
            workerRepo: require('../src/storage/postgres/repositories/worker-repo'), bookRepo: require('../src/storage/postgres/repositories/book-repo'),
            layerConfig, redis, book: vbook, sessionControl: { cancelSessions: async () => {} }, log: () => {},
        });
        routes.mountInternal(app);
        require('../src/orchestration-v2/image-ref-routes').mountImageRefRoutes(app, {
            host, editorModel: { read: (id) => books.get(id) || null, heroes: heroStore }, bookRepo: require('../src/storage/postgres/repositories/book-repo'), getPool, log: () => {},
        });
        require('../src/routes/book/generation-routes.cjs')(app, redis, { layerConfig, utils: { log: () => {} }, agentSessionControl: { cancelSessions: async () => {} }, orchV2: routes, imagePath: (id) => imagePath().imagePath(id) });
        // GET /book/:id/image-states over the same readiness as the host (§8.1: state no_reference)
        require('../src/routes/book/image-states-routes.cjs')(app, { readiness: createHostReadiness({ book: vbook, voiceRefs: host.voiceRefs(), imageRefs: host.imageRefs(), getPool, outputDir: config.OUTPUT_DIR }) });
        server.removeAllListeners('request');
        server.on('request', app);
        await reportEdit();
    });
    afterEach(async () => {
        await host.stop();
        await gen.purgeBook(getPool(), bookId);
        await query('DELETE FROM books WHERE book_id = $1', [bookId]);
        fs.rmSync(path.join(config.OUTPUT_DIR, buildId), { recursive: true, force: true });
    });
    after(async () => {
        if (server) await new Promise((r) => server.close(r));
        await query('DELETE FROM workers WHERE worker_id = $1', [workerId]);
        await query('DELETE FROM workspaces WHERE id = $1', [workspaceId]);
        await query('DELETE FROM users WHERE user_id = $1', [userId]);
    });

    it('portraits (two each) → A (two each) → the frames that waited; frames without heroes go at once; metadata, readiness', async () => {
        const c = await command();
        const seen = await work();
        const at = (x) => { const i = seen.indexOf(x); expect(i, `${x} in ${seen.join(' ')}`).to.be.at.least(0); return i; };
        const count = (re) => seen.filter((x) => re.test(x)).length;
        expect(count(/auto-\d/), 'portraits').to.equal(4);
        expect(count(/auto-a/), 'A: yura.base, yura.coat, svetlana.base').to.equal(6);
        expect(at('yura.base/auto-1-2')).to.be.below(at('yura.base/auto-a1-1'));
        expect(at('yura.base/auto-a1-2')).to.be.below(at('sc-1/iu-a'));
        expect(Math.max(at('yura.base/auto-a1-2'), at('svetlana.base/auto-a1-2'))).to.be.below(at('sc-1/iu-b'));
        expect(at('yura.coat/auto-a1-2')).to.be.below(at('sc-2/iu-d'));
        expect(count(/iu-/)).to.equal(5);
        expect(new Set(seen).size).to.equal(seen.length);
        // pinned by code
        expect(yura().image_refs[0]).to.include({ origin: 'auto', auto_verdict: 'approved', kind: 'portrait' });
        expect(Object.keys(yura().outfit_refs).sort()).to.deep.equal(['base', 'coat']);
        expect(yura().outfit_refs.base.origin).to.equal('auto');
        // what a frame was made with
        const p = await parts('sc-1');
        expect(p['iu-b']).to.deep.include({ image_profile: 'reference', mode: 'quality', model: 'qwen-image-edit-2511-Q4_K_M', seed_n: 0, refs_truncated: [] });
        expect(p['iu-b'].refs.map((r) => [r.hero, r.variant, r.sha256])).to.deep.equal([
            ['yura', 'full', yura().outfit_refs.base.sha256], ['svetlana', 'full', books.get(bookId).heroes[1].outfit_refs.base.sha256]]);
        expect(p['iu-a'].refs[0]).to.include({ variant: 'waist', sha256: yura().outfit_refs.base.waist.sha256 });
        expect((await parts('sc-3'))['iu-e'].refs).to.deep.equal([]);
        await host.orch().sweepOnce();
        expect((await host.commandRow(c.command_id)).status).to.equal('done');
        expect(await skips(c.command_id)).to.deep.equal([]);
        const view = await createHostReadiness({ book: vbook, voiceRefs: host.voiceRefs(), imageRefs: host.imageRefs(), getPool, outputDir: config.OUTPUT_DIR }).forBook(bookId);
        for (const s of ['sc-1', 'sc-2', 'sc-3']) expect((await view.get('ch-1', s, 'image')).state, s).to.equal('ready');
        // «missing» again: nothing to do; «all»: the same content, the next seed
        expect((await command()).summary.jobs_created).to.equal(0);
        const before = (await parts('sc-2'))['iu-d'];
        await command({ force: true, scope: { level: 'scene', chapter_id: 'ch-1', scene_id: 'sc-2' } });
        expect(await work()).to.deep.equal(['sc-2/iu-d']);
        const after = (await parts('sc-2'))['iu-d'];
        expect(after).to.include({ seed_n: 1, part_hash: before.part_hash });
        expect(after.seed).to.not.equal(before.seed);
    });

    it('the best of two is pinned: the larger face of portraits (not the teeth), the likeness of A; the other stays a candidate', async () => {
        await command({ scope: { level: 'scene', chapter_id: 'ch-1', scene_id: 'sc-2' } });
        await work((t) => {
            if (t.unit_key === 'auto-1-1') return portraitPic(0.35, 0);
            if (t.unit_key === 'auto-1-2') return portraitPic(0.5, 0.3);
            if (t.unit_key === 'auto-a1-1') return outfitPic(0.82);
            if (t.unit_key === 'auto-a1-2') return outfitPic(0.6);
            return picture(96, 128);
        });
        expect(yura().image_refs[0].file).to.match(/base\.auto-1-2\.png$/);
        expect(yura().outfit_refs.coat.file).to.match(/coat\.auto-a1-1\.png$/);
        const l = (await api('GET', `${H()}/looks/coat/image-refs`)).body;
        expect(l.portrait).to.include({ look: 'base', reference_origin: 'auto', reference_freshness: 'fresh' });
        expect(l.outfit.candidates.map((c) => [c.candidate_id, c.pinned, c.check.similarity, c.check.feet_in_frame])).to.deep.equal([['auto-a1-1', true, 0.82, true], ['auto-a1-2', false, 0.6, true]]);
        expect(l).to.include({ check_marks: true });
        expect(l.marks[0]).to.include({ side: 'left', side_clear: false });
        expect((await api('GET', `${H()}/looks/coat/outfit?variant=waist`)).buf.equals(
            fs.readFileSync(path.join(config.OUTPUT_DIR, buildId, yura().outfit_refs.coat.waist.file)))).to.equal(true);
        // a person takes the other one: the frame is out of date, nothing is started
        expect((await api('POST', `${H()}/image-refs/reference`, { look: 'coat', candidate_id: 'auto-a1-2' })).body).to.include({ saved: true, kind: 'full_body' });
        expect(yura().outfit_refs.coat).to.not.have.property('origin');
        const a = (await api('GET', `${H()}/image-refs/affected`)).body;
        expect(a).to.include({ frames: 1, affected_count: 1 });
        expect(a.scenes[0]).to.deep.include({ scene_id: 'sc-2', unit_ids: ['iu-d'] });
        expect(await work()).to.deep.equal([]);
        await command({ scope: { level: 'scene', chapter_id: 'ch-1', scene_id: 'sc-2' } });
        expect(await work(), 'only the frame, no new reference').to.deep.equal(['sc-2/iu-d']);
    });

    // Р4 изменено 18.12.2026: no 409, no skip — a hero without a reference is drawn by text
    // owner 18.12.2026: A with the soles at the bottom edge (feet_cut, a likeness) is a review — pinned, the card asks
    it('A with the soles at the edge: both review (feet_near_edge), the better likeness is pinned by code, the frame goes by the reference; the card: check_feet', async () => {
        const scope = { level: 'scene', chapter_id: 'ch-1', scene_id: 'sc-2' };
        const c = await command({ scope });
        const seen = await work((t) => {
            if (t.unit_key === 'auto-a1-1') return outfitPic(0.8347, false);
            if (t.unit_key === 'auto-a1-2') return outfitPic(0.8461, false);
            return t.kind === 'image_reference' ? portraitPic() : picture(96, 128);
        });
        expect(seen).to.include.members(['yura.coat/auto-a1-1', 'yura.coat/auto-a1-2', 'sc-2/iu-d']);
        expect(yura().outfit_refs.coat).to.include({ origin: 'auto', auto_verdict: 'review' });
        expect(yura().outfit_refs.coat.file).to.match(/coat\.auto-a1-2\.png$/);
        const p = (await parts('sc-2'))['iu-d'];
        expect(p).to.not.have.property('text_heroes');
        expect(p.refs.map((r) => [r.hero, r.look])).to.deep.equal([['yura', 'coat']]);
        const l = (await api('GET', `${H()}/looks/coat/image-refs`)).body;
        expect(l.outfit.check_feet).to.equal(true);
        expect(l.outfit.reference_auto_verdict).to.equal('review');
        expect(l.outfit.candidates.map((x) => [x.candidate_id, x.verdict, x.warnings, x.check_feet, x.pinned, x.check.feet_in_frame])).to.deep.equal([
            ['auto-a1-1', 'review', ['feet_near_edge'], true, false, false],
            ['auto-a1-2', 'review', ['feet_near_edge'], true, true, false]]);
        expect(l.portrait).to.not.have.property('check_feet');
        const prog = (await host.progress().aggregate(bookId)).commands.find((x) => x.command_id === c.command_id);
        expect(prog.image_refs_text).to.deep.equal([]);
    });

    it('A: feet_cut without a likeness stays retry_needed — nothing pinned, the hero by text (auto_failed); the card: no check_feet', async () => {
        const scope = { level: 'scene', chapter_id: 'ch-1', scene_id: 'sc-2' };
        await command({ scope });
        await work((t) => {
            if (/^auto-a1-/.test(t.unit_key)) return outfitPic(null, false);
            return t.kind === 'image_reference' ? portraitPic() : picture(96, 128);
        });
        expect(yura().outfit_refs || {}).to.not.have.property('coat');
        expect((await parts('sc-2'))['iu-d'].text_heroes).to.deep.equal([{ hero: 'yura', look: 'coat', reason: 'auto_failed' }]);
        const l = (await api('GET', `${H()}/looks/coat/image-refs`)).body;
        expect(l.outfit.check_feet).to.equal(false);
        expect(l.outfit.candidates.map((x) => [x.verdict, x.problems, x.check_feet])).to.deep.equal([['retry_needed', ['feet_cut'], false], ['retry_needed', ['feet_cut'], false]]);
    });

    it('a failed series: the frame is drawn with those heroes by text (Edit-2511, no skip, no 409); 2 series a day, then by text at once; «Создать заново» opens it again', async () => {
        const bad = (t) => (t.kind === 'image_reference' ? portraitPic(null) : picture(96, 128));
        const scope = { level: 'scene', chapter_id: 'ch-1', scene_id: 'sc-1' };
        const c = await command({ scope });
        const seen = await work(bad);
        expect(seen.filter((x) => /iu-/.test(x)).sort(), 'iu-c has no unit.state: the heroes of the scene').to.deep.equal(['sc-1/iu-a', 'sc-1/iu-b', 'sc-1/iu-c']);
        expect(await skips(c.command_id)).to.deep.equal([]);
        const p = await parts('sc-1');
        expect(p['iu-b']).to.include({ image_profile: 'reference', model: 'qwen-image-edit-2511-Q4_K_M' });
        expect(p['iu-b'].refs).to.deep.equal([]);
        expect(p['iu-b'].text_heroes.map((x) => `${x.hero}.${x.look}:${x.reason}`).sort()).to.deep.equal(['svetlana.base:auto_failed', 'yura.base:auto_failed']);
        // the reason is in the progress of the command, by hero
        const prog = (await host.progress().aggregate(bookId)).commands.find((x) => x.command_id === c.command_id);
        expect(prog.image_refs_text.map((x) => `${x.hero_id}:${x.reason}`).sort()).to.deep.equal(['svetlana:auto_failed', 'yura:auto_failed']);
        expect(prog.image_path).to.equal(null);
        await host.orch().sweepOnce();
        expect((await host.commandRow(c.command_id)).status).to.equal('done');
        const view = await createHostReadiness({ book: vbook, voiceRefs: host.voiceRefs(), imageRefs: host.imageRefs(), getPool, outputDir: config.OUTPUT_DIR }).forBook(bookId);
        expect((await view.get('ch-1', 'sc-1', 'image')).state, 'drawn with what could be had').to.equal('ready');
        // the second series of the day fails too: the frames by text stay, they are not drawn again
        await command({ scope });
        const s2 = await work(bad);
        expect(s2.filter((x) => /yura/.test(x))).to.deep.equal(['yura.base/auto-2-1', 'yura.base/auto-2-2']);
        expect(s2.filter((x) => /iu-/.test(x))).to.deep.equal([]);
        // the limit is spent: no 409, no GPU work
        const c3 = await command({ scope });
        expect(c3.summary.jobs_created).to.equal(0);
        expect(await work()).to.deep.equal([]);
        expect(await refused({ scope: { level: 'scene', chapter_id: 'ch-1', scene_id: 'sc-3' } }), 'a scene without heroes').to.equal(null);
        // «Создать заново» opens it again: the frames get the references
        for (const id of ['yura', 'svetlana']) expect((await api('POST', `${H(id)}/image-refs/auto-reset`, { look: 'base' })).status).to.equal(200);
        await command({ scope });
        expect((await work()).filter((x) => /sc-1\/iu-/.test(x)).sort()).to.deep.equal(['sc-1/iu-a', 'sc-1/iu-b', 'sc-1/iu-c']);
        expect((await parts('sc-1'))['iu-b']).to.not.have.property('text_heroes');
    });

    it('clothes_empty: no portrait / A series for that hero, it is drawn by text at once; the other hero gets its reference', async () => {
        const b = books.get(bookId);
        books.set(bookId, { ...b, heroes: [b.heroes[0], { ...b.heroes[1], passport: { ...b.heroes[1].passport, clothes: '' } }] });
        const c = await command({ scope: { level: 'unit', chapter_id: 'ch-1', scene_id: 'sc-1', unit_id: 'iu-b' } });
        const seen = await work();
        expect(seen.some((x) => /svetlana/.test(x)), 'no series for svetlana').to.equal(false);
        expect(seen).to.include.members(['yura.base/auto-a1-2', 'sc-1/iu-b']);
        const p = (await parts('sc-1'))['iu-b'];
        expect(p.refs.map((r) => r.hero)).to.deep.equal(['yura']);
        expect(p.text_heroes).to.deep.equal([{ hero: 'svetlana', look: 'base', reason: 'clothes_empty' }]);
        const prog = (await host.progress().aggregate(bookId)).commands.find((x) => x.command_id === c.command_id);
        expect(prog.image_refs_text).to.deep.equal([{ hero_id: 'svetlana', look: 'base', name: 'svetlana', reason: 'clothes_empty' }]);
    });

    it('the second candidate fails for good → the first one is pinned, the chain goes on', async () => {
        await command({ scope: { level: 'scene', chapter_id: 'ch-1', scene_id: 'sc-2' } });
        await put(await claim(), portraitPic());
        const t = await claim();
        expect(t.unit_key).to.equal('auto-1-2');
        await fetch0(`${base}/internal/gen/jobs/${t.job_id}/error?attempt=${t.attempt}`, { method: 'POST', headers: { authorization: `Bearer ${t.upload_token}`, 'content-type': 'application/json' }, body: JSON.stringify({ error: 'boom', error_class: 'deterministic' }) });
        expect(yura().image_refs[0].file).to.match(/base\.auto-1-1\.png$/);
        expect(await work()).to.deep.equal(['yura.coat/auto-a1-1', 'yura.coat/auto-a1-2', 'sc-2/iu-d']);
    });

    it('a broken pinned reference → no 409: the frame is drawn with the hero by text (reference_broken); auto-reset unpins it', async () => {
        const scope = { level: 'scene', chapter_id: 'ch-1', scene_id: 'sc-2' };
        await command({ scope });
        await work();
        fs.appendFileSync(path.join(config.OUTPUT_DIR, buildId, yura().outfit_refs.coat.file), 'x');
        expect(await refused({ scope })).to.equal(null);
        expect(await work()).to.deep.equal(['sc-2/iu-d']);
        expect((await parts('sc-2'))['iu-d'].text_heroes).to.deep.equal([{ hero: 'yura', look: 'coat', reason: 'reference_broken' }]);
        expect((await api('POST', `${H()}/image-refs/auto-reset`, { look: 'coat', kind: 'full_body' })).body).to.include({ unpinned: true });
        expect(await refused({ scope })).to.equal(null);
        expect(await work()).to.deep.equal(['yura.coat/auto-a2-1', 'yura.coat/auto-a2-2', 'sc-2/iu-d']);
    });

    it('two commands share one portrait job; a stopped command does not unpin', async () => {
        const a = await command({ scope: { level: 'scene', chapter_id: 'ch-1', scene_id: 'sc-2' } });
        const b = await command({ scope: { level: 'unit', chapter_id: 'ch-1', scene_id: 'sc-1', unit_id: 'iu-a' } });
        expect(b.summary.jobs_created).to.equal(0);
        const seen = await work();
        expect(seen.filter((x) => /auto-1-/.test(x))).to.deep.equal(['yura.base/auto-1-1', 'yura.base/auto-1-2']);
        expect(seen).to.include.members(['sc-2/iu-d', 'sc-1/iu-a']);
        expect(seen.some((x) => /svetlana/.test(x)), 'iu-a has no svetlana').to.equal(false);
        await host.orch().sweepOnce();
        for (const c of [a, b]) expect((await host.commandRow(c.command_id)).status).to.equal('done');
    });

    it('the manual series of A over HTTP: always two, nothing pinned by itself', async () => {
        const post = (look) => api('POST', `${H()}/image-refs/candidates`, { look, kind: 'full_body', client_action: { action_id: crypto.randomUUID() } });
        expect((await post('coat')).body).to.include({ error: 'image_reference_portrait_required' });
        await command({ scope: { level: 'scene', chapter_id: 'ch-1', scene_id: 'sc-2' } });
        await work();
        const auto = yura().outfit_refs.coat.sha256;
        const r = await post('coat');           // the pinned one is of code: a new series is allowed at once
        expect(r.status, JSON.stringify(r.body)).to.equal(200);
        expect(await work()).to.deep.equal(['yura.coat/m-a2-1', 'yura.coat/m-a2-2']);
        expect(yura().outfit_refs.coat.sha256).to.equal(auto);
        expect((await api('POST', `${H()}/image-refs/reference`, { look: 'coat', candidate_id: 'm-a2-2' })).status).to.equal(200);
        expect((await post('coat')).body).to.include({ error: 'reference_locked' });
        expect((await api('GET', `${H()}/image-refs/file/coat.m-a2-2.waist.png`)).status).to.equal(200);
        expect((await api('GET', `${H()}/image-refs/candidates?look=coat&kind=x`)).status).to.equal(400);
    });

    // Р1 изменено 18.12.2026: image_profile is accepted and ignored, GET gives the actual path
    it('layer-config over HTTP: image_profile accepted and ignored, the actual path and its reason; the mode: 400 / 409 busy / affected_count', async () => {
        const url = `/api/v1/book/${bookId}/layer-config`;
        const aff = (q) => api('GET', `/api/v1/book/${bookId}/image-profile/affected${q}`);
        expect((await api('GET', url)).body).to.include({ image_profile: 'reference', image_path_reason: null, image_reference_mode: 'quality' });
        for (const v of ['passport', 'magic']) {
            const r = await api('PUT', url, { image_profile: v });
            expect(r.status, v).to.equal(200);
            expect(r.body, v).to.include({ image_profile: 'reference', image_path_reason: null, affected_count: 0 });
        }
        expect((await api('GET', url)).body).to.include({ image_profile: 'reference' });
        expect((await api('PUT', url, { image_reference_mode: 'fast' })).body).to.include({ error: 'invalid_image_profile', field: 'image_reference_mode' });
        await command();
        const busy = await api('PUT', url, { image_reference_mode: 'draft' });
        expect(busy.status).to.equal(409);
        expect(busy.body.error).to.equal('image_profile_busy');
        expect((await api('PUT', url, { chunk_size: 2 })).status, 'another field is not blocked').to.equal(200);
        expect((await api('PUT', url, { image_profile: 'passport' })).status, 'not a switch: not blocked').to.equal(200);
        await work();
        await host.orch().sweepOnce();
        expect((await aff('')).body).to.include({ affected_count: 0 });
        expect((await aff('?image_profile=passport&image_reference_mode=quality')).body, 'a «switch» of the profile changes nothing').to.include({ affected_count: 0, frames: 0, image_profile: 'reference' });
        expect((await aff('?image_reference_mode=draft')).body).to.include({ affected_count: 5, frames: 5 });
        const w = await api('PUT', url, { image_reference_mode: 'draft' });
        expect(w.status).to.equal(200);
        expect(w.body).to.include({ image_profile: 'reference', image_reference_mode: 'draft', affected_count: 5 });
        expect(await claim()).to.equal(null);
        await command({ scope: { level: 'scene', chapter_id: 'ch-1', scene_id: 'sc-3' } });
        const t = await claim();
        expect(t.params['120'].inputs).to.include({ steps: 4, cfg: 1 });
        expect(t.params['120'].inputs.seed).to.be.above(0);
    });

    // §8.1 (owner 18.12.2026): by text only when NO registered worker of the book's lane ever reported Edit-2511
    it('no worker for references: the frames by text (2512, no references), state no_reference + reason, missing spends no GPU; a worker reports the profile → the frames get references', async () => {
        await query(`UPDATE workers SET capabilities = NULL WHERE worker_id = $1`, [workerId]);
        imagePath().clear();
        const url = `/api/v1/book/${bookId}/layer-config`;
        expect((await api('GET', url)).body).to.include({ image_profile: 'passport', image_path_reason: 'no_reference_worker' });
        expect((await api('POST', `${H()}/image-refs/candidates`, { look: 'base', client_action: { action_id: crypto.randomUUID() } })).body)
            .to.include({ error: 'no_reference_worker' });
        const c = await command();
        const t = await claim(null);                     // an old worker: no profiles
        expect(t.kind).to.equal('iu_image');
        expect(t.params['10'].inputs.unet_name).to.equal('qwen-image-2512-Q4_K_M.gguf');
        expect(t).to.not.have.property('input_files');
        await put(t, picture(96, 128));
        expect(await work(good, 60, null)).to.have.length(4);
        expect((await parts('sc-1'))['iu-a']).to.include({ image_profile: 'passport', image_path: 'text', reason: 'no_reference_worker' });
        const prog = (await host.progress().aggregate(bookId)).commands.find((x) => x.command_id === c.command_id);
        expect(prog.image_path).to.deep.equal({ image_profile: 'passport', reason: 'no_reference_worker' });
        expect(await query(`SELECT capabilities FROM workers WHERE worker_id = $1`, [workerId]).then((r) => r.rows[0].capabilities), 'no list → nothing recorded').to.equal(null);
        const states = async () => Object.fromEntries((await api('GET', `/api/v1/book/${bookId}/image-states`)).body.items.flatMap((i) => Object.entries(i.units).map(([k, v]) => [k, v])));
        expect(await states()).to.deep.include({ 'iu-a': { state: 'no_reference', version: (await states())['iu-a'].version, reason: 'no_reference_worker' } });
        await host.orch().sweepOnce();
        expect((await command()).summary.jobs_created, 'missing without a node for references: no GPU').to.equal(0);
        // the worker reports Edit-2511 once (claim with profiles) — it is waited for even offline
        expect(await claim(EDIT)).to.equal(null);
        expect((await query(`SELECT capabilities FROM workers WHERE worker_id = $1`, [workerId])).rows[0].capabilities.profiles_seen).to.deep.equal(EDIT);
        await query(`UPDATE workers SET last_seen = 0, status = 'offline' WHERE worker_id = $1`, [workerId]);
        imagePath().clear();
        expect((await api('GET', url)).body).to.include({ image_profile: 'reference', image_path_reason: null });
        expect((await states())['iu-a']).to.include({ state: 'no_reference', reason: 'no_reference_worker' });
        await command();
        expect(await claim(null), 'a job by references is not for a node without the profile').to.equal(null);
        const seen = await work();
        expect(seen.filter((x) => /iu-/.test(x)).sort(), 'missing redraws the frames without a reference').to.deep.equal(['sc-1/iu-a', 'sc-1/iu-b', 'sc-1/iu-c', 'sc-2/iu-d', 'sc-3/iu-e']);
        expect((await parts('sc-1'))['iu-a']).to.include({ image_profile: 'reference' }).and.not.have.property('image_path');
        expect((await states())['iu-a'].state).to.equal('ready');
    });

    // §8.1 (owner 18.12.2026, before the release): a frame drawn by references is not redrawn by text when the node is gone
    it('the node for references is revoked: frames drawn by references stay ready, missing redraws nothing by text (not even after an edit); a new frame goes by text', async () => {
        await command();
        await work();
        await host.orch().sweepOnce();
        const before = await parts('sc-1');
        await query('UPDATE workers SET revoked_at = 1 WHERE worker_id = $1', [workerId]);
        imagePath().clear();
        try {
            expect((await api('GET', `/api/v1/book/${bookId}/layer-config`)).body).to.include({ image_profile: 'passport', image_path_reason: 'no_reference_worker' });
            const states = async () => Object.fromEntries((await api('GET', `/api/v1/book/${bookId}/image-states`)).body.items.flatMap((i) => Object.entries(i.units).map(([k, v]) => [k, v.state])));
            expect(await states()).to.deep.equal({ 'iu-a': 'ready', 'iu-b': 'ready', 'iu-c': 'ready', 'iu-d': 'ready', 'iu-e': 'ready' });
            const view = await createHostReadiness({ book: vbook, voiceRefs: host.voiceRefs(), imageRefs: host.imageRefs(), getPool, outputDir: config.OUTPUT_DIR }).forBook(bookId);
            for (const sc of ['sc-1', 'sc-2', 'sc-3']) expect((await view.get('ch-1', sc, 'image')).state, sc).to.equal('ready');
            expect((await command()).summary.jobs_created, 'missing: nothing by text').to.equal(0);
            // an edit of the frame: stale, and still not redrawn by text
            const b = JSON.parse(JSON.stringify(books.get(bookId)));
            b.chapters[0].scenes[2].units[0].image.prompt = 'a quiet room at night';
            books.set(bookId, b);
            expect((await states())['iu-e']).to.equal('stale');
            expect((await command({ scope: { level: 'scene', chapter_id: 'ch-1', scene_id: 'sc-3' } })).summary.jobs_created).to.equal(0);
            expect(await parts('sc-1')).to.deep.equal(before);
        } finally {
            await query('UPDATE workers SET revoked_at = NULL WHERE worker_id = $1', [workerId]);
            imagePath().clear();
        }
    });

    it('image + video in one command: the video of a scene waits for the references, a video-only command is told what is missing', async () => {
        const v = await command({ layers: ['video'], scope: { level: 'scene', chapter_id: 'ch-1', scene_id: 'sc-2' } });
        expect((await skips(v.command_id))[0]).to.match(/skipped_needs_/);
        // the planner itself: with the image layer in the command the scene waits
        const planner = require('../src/orchestration-v2/video-ports').createVideoPorts({ log: () => {}, deps: { book: vbook, imagePorts: require('../src/orchestration-v2/image-ports').createImagePorts({ log: () => {}, deps: { book: vbook, imageRefs: host.imageRefs(), imageProfile: (id) => imagePath().imagePath(id) } }) } });
        await command({ scope: { level: 'scene', chapter_id: 'ch-1', scene_id: 'sc-2' } });
        await query(`INSERT INTO gen_jobs (book_id, chapter_id, scene_id, unit_key, kind, layer, executor, status, build_id, input, workspace_id, user_id, command_id, lane)
                     SELECT book_id, 'ch-1', 'sc-2', '1', 'audio_chunk', 'audio', 'gpu:audio', 'queued', build_id, '{}'::jsonb, workspace_id, user_id, command_id, lane FROM gen_jobs WHERE book_id = $1 LIMIT 1`, [bookId]);
        const entry = runtime.collectScenes(books.get(bookId)).find((s) => s.scene_id === 'sc-2');
        const plan = (layers) => planner._planScene(getPool(), bookId, books.get(bookId), entry, buildId, { layers });
        expect(await plan(['image', 'video'])).to.include({ wait: true });
        expect(await plan(['video'])).to.include({ skip: 'skipped_needs_image' });
    });
});
