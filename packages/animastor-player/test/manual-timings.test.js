// Manual unit timings (editor waveform) → the player, 0.5.2 (19.12.2026).
// Scene: «За пределами алгоритмов», Пролог, sc-42f603b3 — its image_units rows
// on prod have zero-width units 2 and 3, so it reads as 'proportional'.
//   а) one handle moved → PUT /timings writes EVERY unit → /storyboard = /timings,
//      'measured', no null, no zero-width or overlapping unit;
//   б) a boundary onto / past its neighbour → 400, nothing written;
//   в) the storyboard URL of /playback-queue changes after a manual PUT (?v= token).
const { expect } = require('chai');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');

const MODULE = require.resolve('../src/index.cjs');
const R = '/api/v1/scene/:bookId/:chapterId/:sceneId/';
const QUEUE = '/api/v1/book/:bookId/playback-queue';
const CH = 'ch-33f067bd';
const SC = 'sc-42f603b3';
const UNITS = [
    { id: 'iu-6f268429', text: 'Потом пришли нейроинтерфейсы.' },
    { id: 'iu-ab825212', text: 'Тонкая светящаяся полоска за ухом связывала мозг с глобальными сетями, и человек думал вместе с машиной: искал, считал, переводил, вспоминал.' },
    { id: 'iu-1921150a', text: 'По вечерам над огромными мегаполисами висело ровное голубоватое свечение.' },
    { id: 'iu-22a86878', text: 'Так светились миллионы интерфейсов, которые никто никогда не выключал.' },
];
const IDS = UNITS.map((u) => u.id);
const SCENE_SEC = 21.936;
const PROD_ROWS = [[0, 17904], [17904, 17904], [17904, 17904], [17904, 21936]];
// what the editor shows and sends (the proportional boundaries of /timings)
const SHOWN = [[0, 2032], [2032, 11914], [11914, 17030], [17030, 21936]];

/** In-memory image_units with the host's token function (same formula idea: rows → hash). */
function makeRepo() {
    const rows = new Map(IDS.map((id, i) => [id, { unit_id: id, scene_order: i, start_ms: PROD_ROWS[i][0], end_ms: PROD_ROWS[i][1] }]));
    const writes = [];
    return {
        rows, writes,
        async getImageUnitsForScene() { return [...rows.values()].map((r) => ({ ...r })); },
        async upsertIuTiming(b, bk, ch, sc, id, s, e) { writes.push([id, s, e]); rows.set(id, { ...(rows.get(id) || { unit_id: id }), start_ms: s, end_ms: e }); },
        async getSceneTimingTokens() {
            const sig = [...rows.values()].sort((a, b) => a.unit_id.localeCompare(b.unit_id)).map((r) => `${r.unit_id}:${r.start_ms}:${r.end_ms}`).join(',');
            return new Map([[`${CH}/${SC}`, crypto.createHash('md5').update(sig).digest('hex').slice(0, 12)]]);
        },
    };
}

function deps(tmpDir, repo, audioReady = true) {
    const view = {
        loaded: { manifest: { build_id: 'b1' } }, build_id: 'b1',
        get: async (ch, sc, layer) => (layer === 'audio' ? { state: audioReady ? 'ready' : 'pending', version: 'a1' } : { state: 'pending', version: null, units: {} }),
        item: async () => ({ audio: { state: audioReady ? 'ready' : 'pending', version: 'a1' }, image: { state: 'none', version: null }, video: { state: 'none', version: null } }),
        duration: async () => SCENE_SEC,
        estimate: async () => SCENE_SEC,
    };
    return {
        outputRoot: tmpDir, image: {},
        playerModel: { loadBook: () => view.loaded },
        playerPorts: { computeVideoStartMs: async () => false, computeWaveform: async () => [] },
        utils: { log: () => {} },
        getBookWindowStatus: async () => ({}),
        iuRepo: repo,
        readiness: { forBook: async () => view },
        bookProjections: {
            findSceneRuntimeData: () => ({ payload: { units: UNITS } }),
            collectSceneUnits: (p) => p.units,
            collectPlaybackOrder: () => [{ kind: 'scene', label: 'Пролог', chapter_id: CH, gen_chapter_id: CH, gen_scene_id: SC, scene_id: SC }],
            findPage: () => null,
        },
    };
}

function response() {
    const res = new EventEmitter();
    res.statusCode = 200;
    res.status = function (c) { this.statusCode = c; return this; };
    res.setHeader = () => res;
    res.json = function (o) { this.body = o; };
    return res;
}

describe('Manual unit timings → the player (sc-42f603b3, 0.5.2)', () => {
    const cached = require.cache[MODULE];
    let tmpDir; let repo; let routes;
    after(() => { if (cached) require.cache[MODULE] = cached; else delete require.cache[MODULE]; });
    afterEach(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    function mount(audioReady = true) {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'animastor-manual-'));
        repo = makeRepo();
        delete require.cache[MODULE];
        routes = [];
        const app = { get: (p, h) => routes.push({ m: 'get', p, h }), post: () => {}, put: (p, h) => routes.push({ m: 'put', p, h }), delete: () => {} };
        require(MODULE).createPlayerRoutes(app, {}, deps(tmpDir, repo, audioReady));
    }
    beforeEach(() => mount());

    async function call(m, p, body) {
        const res = response();
        await routes.find((r) => r.m === m && r.p === p).h({ params: { bookId: 'book', chapterId: CH, sceneId: SC }, query: { build_id: 'b1' }, headers: {}, body }, res);
        return res;
    }
    const send = (bounds) => call('put', `${R}timings`, { build_id: 'b1', units: IDS.map((id, i) => ({ unit_id: id, start_ms: bounds[i][0], end_ms: bounds[i][1] })) });
    const timings = async () => (await call('get', `${R}timings`)).body;
    const storyboard = async () => (await call('get', `${R}storyboard`)).body;
    const sbUrl = async () => (await call('get', QUEUE)).body.items[0].storyboard;
    const bounds = (list) => list.map((u) => [u.start_ms, u.end_ms]);

    it('а) proportional scene, one boundary moved: every unit written, /storyboard = /timings, measured, no null / zero / overlap', async () => {
        expect((await timings()).timing_mode).to.equal('proportional');
        expect(bounds((await timings()).units)).to.deep.equal(SHOWN);
        // the person drags the boundary between units 2 and 3 from 11914 to 12500
        const moved = SHOWN.map((b) => [...b]);
        moved[1][1] = 12500; moved[2][0] = 12500;
        const put = await send(moved);
        expect(put.statusCode, JSON.stringify(put.body)).to.equal(200);
        expect(repo.writes.map((w) => w[0])).to.deep.equal(IDS, 'all 4 units written, in book order');
        const t = await timings();
        const sb = await storyboard();
        expect(t.timing_mode).to.equal('measured');
        expect(sb.timing_mode).to.equal('measured');
        expect(bounds(t.units)).to.deep.equal(moved);
        expect(bounds(sb.ius)).to.deep.equal(moved);
        for (const [i, u] of sb.ius.entries()) {
            expect(u.start_ms).to.be.a('number');
            expect(u.end_ms - u.start_ms).to.be.at.least(200);
            if (i > 0) expect(u.start_ms).to.equal(sb.ius[i - 1].end_ms, 'gapless, no overlap');
            expect(u.duration_ms).to.equal(u.end_ms - u.start_ms);
        }
    });

    it('а) the units in another order in the body: the book order is kept', async () => {
        const body = { build_id: 'b1', units: [3, 1, 0, 2].map((i) => ({ unit_id: IDS[i], start_ms: SHOWN[i][0], end_ms: SHOWN[i][1] })) };
        const put = await call('put', `${R}timings`, body);
        expect(put.statusCode).to.equal(200);
        expect(put.body.units.map((u) => u.unit_id)).to.deep.equal(IDS);
        expect(bounds(put.body.units)).to.deep.equal(SHOWN);
    });

    it('б) a boundary dragged onto the neighbour (unit 3 left with 0 ms) → 400 invalid_timings, nothing written', async () => {
        const bad = SHOWN.map((b) => [...b]);
        bad[1][1] = 17030; bad[2][0] = 17030;              // unit 3: 17030–17030
        const put = await send(bad);
        expect(put.statusCode).to.equal(400);
        expect(put.body).to.include({ code: 'invalid_timings', unit_id: 'iu-1921150a', min_ms: 200 });
        expect(repo.writes).to.have.length(0);
        expect((await timings()).timing_mode).to.equal('proportional');
    });

    it('б) a boundary dragged past the neighbour → 400; shorter than 200 ms → 400; the order is never inverted', async () => {
        const past = SHOWN.map((b) => [...b]);
        past[1][1] = 18000; past[2][0] = 18000;            // past unit 3's end (17030)
        expect((await send(past)).statusCode).to.equal(400);
        const short = SHOWN.map((b) => [...b]);
        short[0][1] = 150; short[1][0] = 150;              // unit 1: 0–150
        const r = await send(short);
        expect(r.statusCode).to.equal(400);
        expect(r.body.unit_id).to.equal('iu-6f268429');
        expect(repo.writes).to.have.length(0);
    });

    it('б) not every unit in the body / a foreign or repeated unit → 400 units_mismatch; a body without units → 400', async () => {
        const three = await call('put', `${R}timings`, { build_id: 'b1', units: IDS.slice(0, 3).map((id, i) => ({ unit_id: id, start_ms: SHOWN[i][0], end_ms: SHOWN[i][1] })) });
        expect(three.statusCode).to.equal(400);
        expect(three.body).to.include({ code: 'units_mismatch' });
        expect(three.body.missing).to.deep.equal(['iu-22a86878']);
        const ghost = await call('put', `${R}timings`, { build_id: 'b1', units: [...IDS, 'ghost'].map((id) => ({ unit_id: id, start_ms: 0, end_ms: 1000 })) });
        expect(ghost.body).to.include({ code: 'units_mismatch' });
        expect(ghost.body.extra).to.deep.equal(['ghost']);
        const twice = await call('put', `${R}timings`, { build_id: 'b1', units: [IDS[0], IDS[0], IDS[1], IDS[2], IDS[3]].map((id) => ({ unit_id: id, start_ms: 0, end_ms: 1000 })) });
        expect(twice.body).to.include({ code: 'units_mismatch' });
        expect((await call('put', `${R}timings`, { build_id: 'b1' })).statusCode).to.equal(400);
        expect(repo.writes).to.have.length(0);
    });

    it('б) the last end past the audio is clamped to its end (not refused)', async () => {
        const over = SHOWN.map((b) => [...b]);
        over[3][1] = 25000;
        const put = await send(over);
        expect(put.statusCode).to.equal(200);
        expect(put.body.units[3].end_ms).to.equal(21936);
    });

    it('б) no ready audio → 409 audio_not_ready, the estimate is never stored', async () => {
        fs.rmSync(tmpDir, { recursive: true, force: true });
        mount(false);
        const put = await send(SHOWN);
        expect(put.statusCode).to.equal(409);
        expect(put.body.code).to.equal('audio_not_ready');
        expect(repo.writes).to.have.length(0);
    });

    it('в) /playback-queue: the storyboard URL changes after a manual PUT (and stays the same without one)', async () => {
        const before = await sbUrl();
        expect(before).to.match(/\/storyboard\?v=a1\.0\.t[0-9a-f]{12}$/);
        expect(await sbUrl()).to.equal(before, 'stable while nothing changes');
        const moved = SHOWN.map((b) => [...b]);
        moved[0][1] = 2500; moved[1][0] = 2500;
        expect((await send(moved)).statusCode).to.equal(200);
        const after1 = await sbUrl();
        expect(after1).to.not.equal(before);
        moved[0][1] = 2600; moved[1][0] = 2600;
        await send(moved);
        expect(await sbUrl()).to.not.equal(after1, 'every edit → a new version');
    });

    it('в) a host without getSceneTimingTokens: the storyboard version is as before (audio.image)', async () => {
        delete repo.getSceneTimingTokens;
        expect(await sbUrl()).to.match(/\/storyboard\?v=a1\.0$/);
    });
});
