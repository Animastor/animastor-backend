// Regression test — the editor (GET /timings) and the player (GET /storyboard)
// read ONE set of unit timings (19.12.2026, «За пределами алгоритмов», Пролог,
// sc-42f603b3).
//
// Bug: the audio acceptance gave the whole first TTS chunk (units 1–3) to unit 1
// and zero width to units 2 and 3. /timings saw that not every unit is timed and
// fell back to the text proportions (the editor looked right); /storyboard took
// the PG rows anyway and returned start_ms = null for units 2 and 3 — the player
// read null as 0 and showed unit 3 from the very start.
const { expect } = require('chai');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');

const MODULE = require.resolve('../src/index.cjs');
const TIMINGS = '/api/v1/scene/:bookId/:chapterId/:sceneId/timings';
const STORYBOARD = '/api/v1/scene/:bookId/:chapterId/:sceneId/storyboard';

// The four units of sc-42f603b3 (texts verbatim, 29 / 141 / 73 / 70 characters).
const UNITS = [
    { id: 'iu-6f268429', text: 'Потом пришли нейроинтерфейсы.' },
    { id: 'iu-ab825212', text: 'Тонкая светящаяся полоска за ухом связывала мозг с глобальными сетями, и человек думал вместе с машиной: искал, считал, переводил, вспоминал.' },
    { id: 'iu-1921150a', text: 'По вечерам над огромными мегаполисами висело ровное голубоватое свечение.' },
    { id: 'iu-22a86878', text: 'Так светились миллионы интерфейсов, которые никто никогда не выключал.' },
];
const SCENE_SEC = 21.936;
// image_units of the scene on prod before the fix (SELECT, 18.12.2026 19:20:52 UTC).
const PROD_ROWS = [
    { unit_id: 'iu-6f268429', start_ms: 0, end_ms: 17904 },
    { unit_id: 'iu-ab825212', start_ms: 17904, end_ms: 17904 },
    { unit_id: 'iu-1921150a', start_ms: 17904, end_ms: 17904 },
    { unit_id: 'iu-22a86878', start_ms: 17904, end_ms: 21936 },
];
// image_units written by the fixed acceptance (chunk 0001 = 17.904 s split by characters
// 29 / 141 / 73, chunk 0002 = 4.032 s tail).
const FIXED_ROWS = [
    { unit_id: 'iu-6f268429', start_ms: 0, end_ms: 2137 },
    { unit_id: 'iu-ab825212', start_ms: 2137, end_ms: 12525 },
    { unit_id: 'iu-1921150a', start_ms: 12525, end_ms: 17904 },
    { unit_id: 'iu-22a86878', start_ms: 17904, end_ms: 21936 },
];

function deps(tmpDir, rows, audioReady = true) {
    return {
        outputRoot: tmpDir,
        image: {},
        playerModel: { loadBook: () => ({ manifest: { build_id: 'b1' } }) },
        playerPorts: { computeVideoStartMs: async () => false, computeWaveform: async () => [] },
        utils: { log: () => {} },
        getBookWindowStatus: async () => ({}),
        iuRepo: { getImageUnitsForScene: async () => rows.map((r) => ({ ...r })), upsertIuTiming: async () => {} },
        readiness: {
            forBook: async () => ({
                loaded: { manifest: { build_id: 'b1' } }, build_id: 'b1',
                get: async (ch, sc, layer) => (layer === 'audio'
                    ? { state: audioReady ? 'ready' : 'pending', version: 'a1' }
                    : { state: 'pending', version: null, units: {} }),
                item: async () => ({ audio: { state: 'ready' }, image: { state: 'pending' }, video: { state: 'pending' } }),
                duration: async () => SCENE_SEC,
                estimate: async () => SCENE_SEC,
            }),
        },
        bookProjections: {
            findSceneRuntimeData: () => ({ payload: { units: UNITS } }),
            collectSceneUnits: (p) => p.units, collectPlaybackOrder: () => [], findPage: () => null,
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

describe('Unit timings: one source for the editor and the player (sc-42f603b3)', () => {
    const cached = require.cache[MODULE];
    let tmpDir;
    after(() => { if (cached) require.cache[MODULE] = cached; else delete require.cache[MODULE]; });
    beforeEach(() => { tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'animastor-sb-timings-')); });
    afterEach(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    async function both(rows, audioReady) {
        delete require.cache[MODULE];
        const routes = [];
        const app = { get: (p, h) => routes.push({ p, h }), post: () => {}, put: () => {}, delete: () => {} };
        require(MODULE).createPlayerRoutes(app, {}, deps(tmpDir, rows, audioReady));
        const call = async (p) => {
            const res = response();
            await routes.find((r) => r.p === p).h({ params: { bookId: 'book', chapterId: 'ch-33f067bd', sceneId: 'sc-42f603b3' }, query: { build_id: 'b1' }, headers: {} }, res);
            expect(res.statusCode, JSON.stringify(res.body)).to.equal(200);
            return res.body;
        };
        return { timings: await call(TIMINGS), storyboard: await call(STORYBOARD) };
    }
    const bounds = (list) => list.map((u) => [u.unit_id, u.start_ms, u.end_ms]);

    it('prod rows with zero-width units 2 and 3: both answer the text proportions, no null', async () => {
        const { timings, storyboard } = await both(PROD_ROWS);
        expect(bounds(storyboard.ius)).to.deep.equal(bounds(timings.units));
        expect(timings.timing_mode).to.equal('proportional');
        expect(storyboard.timing_mode).to.equal('proportional');
        // 313 characters over 21.936 s: what the editor showed and the owner checked by ear
        expect(bounds(timings.units)).to.deep.equal([
            ['iu-6f268429', 0, 2032],
            ['iu-ab825212', 2032, 11914],
            ['iu-1921150a', 11914, 17030],
            ['iu-22a86878', 17030, 21936],
        ]);
        for (const u of storyboard.ius) {
            expect(u.start_ms).to.be.a('number');
            expect(u.duration_ms).to.equal(u.end_ms - u.start_ms);
        }
    });

    it('rows of the fixed acceptance (every unit timed): both answer them as measured', async () => {
        const { timings, storyboard } = await both(FIXED_ROWS);
        expect(timings.timing_mode).to.equal('measured');
        expect(storyboard.timing_mode).to.equal('measured');
        const want = FIXED_ROWS.map((r) => [r.unit_id, r.start_ms, r.end_ms]);
        expect(bounds(timings.units)).to.deep.equal(want);
        expect(bounds(storyboard.ius)).to.deep.equal(want);
    });

    it('no ready audio: both answer the same draft estimate', async () => {
        const { timings, storyboard } = await both(FIXED_ROWS, false);
        expect(timings.timing_mode).to.equal('proportional');
        expect(bounds(storyboard.ius)).to.deep.equal(bounds(timings.units));
        expect(storyboard.duration_source).to.equal('estimate');
    });
});
