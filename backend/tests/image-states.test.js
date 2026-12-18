// GET /book/:bookId/image-states (routes/book/image-states-routes.cjs) over the
// host's real readiness: the planning ports of orchestration v2, scene_assets in
// the test PG, files on disk. Plus image/preview: the preview of a replaced frame.
'use strict';

const { expect } = require('chai');
const crypto = require('crypto');
const express = require('express');
const fs = require('fs');
const path = require('path');
const sharp = require('sharp');

const { query, getPool } = require('../src/storage/postgres/database');
const { runMigrations } = require('../src/storage/postgres/schema');
const config = require('../src/config/runtime-config');
const bookModule = require('../src/book');
const { artifactNaming } = require('@animastor/generation');
const { createHostReadiness } = require('../src/services/readiness-host');
const { noStoreForPolling } = require('../src/middleware/no-store');
const mountImageStates = require('../src/routes/book/image-states-routes.cjs');
const { getOrCreatePreview } = require('../src/image/preview');

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const hero = (id, appearance) => ({ schema: 'animastor.character/1', id, name: id, role: 'main', passport: { appearance, clothes: 'a grey coat' } });
// the heroes of a frame are the keys of unit.state (image/prompt-builder resolveFrameParticipants)
const unit = (id, heroes) => ({ id, type: 'perception', text: `text of ${id}`, state: Object.fromEntries(heroes.map((h) => [h, 'calm'])), image: { prompt: `a frame of ${id}`, shot: 'medium' } });

function makeBook(bookId, buildId) {
    return {
        manifest: { book_id: bookId, build_id: buildId },
        book: { title: 'T', author: 'A', cover: { page_id: 'pg-cover', kind: 'cover', text: 'Title', audio: null, style: 's', image: { prompt: 'a book cover' }, hold_seconds: null } },
        heroes: [hero('anna', 'a tall woman, red hair'), hero('boris', 'an old man, white beard')],
        chapters: [{ chapter_id: 'ch-1', chapter_title: 'One', scenes: [
            { scene_id: 'sc-1', type: 'narration', participants: ['anna', 'boris'], units: [unit('iu-0a0a0a0a', ['anna']), unit('iu-0b0b0b0b', ['boris'])] },
            { scene_id: 'sc-2', type: 'narration', participants: ['boris'], units: [unit('iu-0c0c0c0c', ['boris'])] },
        ] }],
    };
}

describe('GET /book/:bookId/image-states', function () {
    this.timeout(30000);
    let bookId; let buildId; let book; let server; let base; let layers; let host;
    const facade = { ...bookModule, loadBook: (id) => (id === bookId ? structuredClone(book) : null) };
    const dir = () => path.join(config.OUTPUT_DIR, buildId);
    const file = (ch, sc, id) => path.join(dir(), artifactNaming.sceneImageName(bookId, ch, sc, id));
    const get = async (id = bookId) => {
        const r = await fetch(`${base}/api/v1/book/${id}/image-states`);
        return { status: r.status, headers: r.headers, body: await r.json() };
    };
    const states = async () => Object.fromEntries((await get()).body.items.flatMap((i) => Object.entries(i.units).map(([id, u]) => [id, u.state])));
    const versions = async () => Object.fromEntries((await get()).body.items.flatMap((i) => Object.entries(i.units).map(([id, u]) => [id, u.version])));

    /** Accept the current content of every element, as the acceptance transaction records it. */
    async function acceptAll() {
        const view = await host.forBook(bookId);
        for (const entry of view.entries) {
            const { chapter_id: ch, scene_id: sc } = entry;
            const image = await view.get(ch, sc, 'image');
            // part hashes of the current content: the planning port the host itself uses
            const units = require('../src/orchestration-v2/image-ports').createImagePorts({ log: () => {}, deps: { book: facade } })
                ._sceneUnits(view.loaded, entry, buildId);
            const parts = {};
            for (const u of units) {
                const body = `picture of ${sc} ${u.unit_key}`;
                fs.writeFileSync(file(ch, sc, u.unit_key), body);
                parts[u.unit_key] = { part_hash: u.input.part_hash, sha256: sha(body) };
            }
            await query(`INSERT INTO scene_assets (book_id, chapter_id, scene_id, asset_type, build_id, scene_hash, status, metadata)
                         VALUES ($1, $2, $3, 'image', $4, $5, 'ready', $6)`,
            [bookId, ch, sc, buildId, image.current_hash, JSON.stringify({ gen_parts: parts })]);
        }
    }

    before(async () => {
        await runMigrations();
        const wf = require('animastor-comfyui-workflow-connector').workflowLoader;
        wf.configure({ workflowsDir: path.join(__dirname, '../ai/workflows'), connectorsDir: path.join(__dirname, '../ai/connectors') });
        wf.loadWorkflows();
        // the frames are drawn by the passport plan; the path is pinned so that workers left in the test DB do not matter
        host = createHostReadiness({ book: facade, voiceRefs: () => null, getPool, outputDir: () => config.OUTPUT_DIR,
            imageProfile: async () => ({ image_profile: 'passport', image_reference_mode: 'quality', reason: 'no_reference_worker' }) });
        // what the route asks the readiness for
        const spied = { forBook: async (id) => {
            const view = await host.forBook(id);
            return view && { ...view, get: (ch, sc, layer) => { layers.push(layer); return view.get(ch, sc, layer); } };
        } };
        const app = express();
        app.use('/api/v1', noStoreForPolling);
        mountImageStates(app, { readiness: spied });
        await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
        base = `http://127.0.0.1:${server.address().port}`;
    });
    beforeEach(() => {
        bookId = `imst-${crypto.randomBytes(4).toString('hex')}`;
        buildId = `bld-${bookId}`;
        book = makeBook(bookId, buildId);
        layers = [];
        fs.mkdirSync(dir(), { recursive: true });
    });
    afterEach(async () => {
        await query('DELETE FROM scene_assets WHERE book_id = $1', [bookId]);
        fs.rmSync(dir(), { recursive: true, force: true });
    });
    after(() => new Promise((r) => server.close(r)));

    it('nothing generated → pending without a version; the shape, the order, no-store; 404 for an unknown book', async () => {
        const r = await get();
        expect(r.status).to.equal(200);
        expect(r.headers.get('cache-control')).to.equal('no-store');
        expect(r.headers.get('etag')).to.equal(null);
        const pending = { state: 'pending', version: null };
        expect(r.body).to.deep.equal({ book_id: bookId, build_id: buildId, items: [
            { gen_chapter_id: '_pages', gen_scene_id: 'pg-cover', units: { page: pending } },
            { gen_chapter_id: 'ch-1', gen_scene_id: 'sc-1', units: { 'iu-0a0a0a0a': pending, 'iu-0b0b0b0b': pending } },
            { gen_chapter_id: 'ch-1', gen_scene_id: 'sc-2', units: { 'iu-0c0c0c0c': pending } },
        ] });
        expect((await get('nobody')).status).to.equal(404);
    });

    it('accepted → ready with the sha256 prefix; only the image layer is asked for; no files or paths in the answer', async () => {
        await acceptAll();
        layers = [];
        const r = await get();
        expect(new Set(layers)).to.deep.equal(new Set(['image']));
        expect(r.body.items[1].units['iu-0a0a0a0a']).to.deep.equal({ state: 'ready', version: sha('picture of sc-1 iu-0a0a0a0a').slice(0, 16) });
        // §6.5: an overlay page — the version of its composite (background version + text layer)
        const composite = require('../src/image/page-composite');
        expect(r.body.items[0].units.page).to.deep.equal({ state: 'ready', version: composite.compositeVersion(sha('picture of pg-cover page').slice(0, 16), book.book.cover) });
        expect(JSON.stringify(r.body)).to.not.match(/\.png|"file|"path/);
    });

    it('another appearance → stale only where the hero is, the version stays; the old text back → ready', async () => {
        await acceptAll();
        const before = await versions();
        const old = book.heroes[0].passport.appearance;
        book.heroes[0].passport.appearance = 'a tall woman, black hair';
        expect(await states()).to.deep.equal({ page: 'ready', 'iu-0a0a0a0a': 'stale', 'iu-0b0b0b0b': 'ready', 'iu-0c0c0c0c': 'ready' });
        expect(await versions()).to.deep.equal(before);
        book.heroes[0].passport.appearance = old;
        expect(new Set(Object.values(await states()))).to.deep.equal(new Set(['ready']));
    });

    it('the file is gone: current content → missing, old content → pending; no version either way', async () => {
        await acceptAll();
        fs.unlinkSync(file('ch-1', 'sc-1', 'iu-0a0a0a0a'));
        expect((await get()).body.items[1].units['iu-0a0a0a0a']).to.deep.equal({ state: 'missing', version: null });
        book.heroes[0].passport.appearance = 'somebody else';
        expect((await get()).body.items[1].units['iu-0a0a0a0a']).to.deep.equal({ state: 'pending', version: null });
    });

    it('an overlay page: its text keeps it ready with a new version; its zone or text_rendering model makes it stale', async () => {
        await acceptAll();
        const v0 = (await get()).body.items[0].units.page.version;
        book.book.cover.text = 'Another title';
        const p1 = (await get()).body.items[0].units.page;
        expect(p1.state).to.equal('ready');
        expect(p1.version).to.not.equal(v0);
        book.book.cover.text_layer = { ...(book.book.cover.text_layer || {}), zone: 'bottom' };
        expect((await states()).page).to.equal('stale');
        book.book.cover.text_layer = { ...book.book.cover.text_layer, zone: 'top' };
        book.book.cover.text_rendering = 'model';
        expect((await states()).page).to.equal('stale');
    });

    it('a page in model mode: its text makes it stale; a file nobody accepted is stale with a version of its own', async () => {
        book.book.cover.text_rendering = 'model';
        await acceptAll();
        book.book.cover.text = 'Another title';
        expect((await states()).page).to.equal('stale');
        await query('DELETE FROM scene_assets WHERE book_id = $1', [bookId]);
        const page = (await get()).body.items[0].units.page;
        expect(page.state).to.equal('stale');
        expect(page.version).to.match(/^[0-9a-f]+$/);
    });

    it('scene_assets unreadable → 503, not a book of stale pictures', async () => {
        await acceptAll();
        const repo = require('../src/storage/postgres/repositories/scene-assets-repo');
        const { listLayerAssetsOfBuild } = repo;
        repo.listLayerAssetsOfBuild = async () => { throw new Error('PG is down'); };
        try {
            expect(await get()).to.deep.include({ status: 503, body: { error: 'image_states_unavailable', code: 'image_states_unavailable' } });
        } finally { repo.listLayerAssetsOfBuild = listLayerAssetsOfBuild; }
    });

    it('for the player `version` of a stale unit is still null', async () => {
        await acceptAll();
        book.heroes[0].passport.appearance = 'somebody else';
        const image = await (await host.forBook(bookId)).get('ch-1', 'sc-1', 'image');
        expect(image.units['iu-0a0a0a0a']).to.include({ state: 'stale', version: null });
        expect(image.units['iu-0b0b0b0b'].version).to.equal(image.units['iu-0b0b0b0b'].file_version);
    });

    // IMAGE_REFERENCES §8.1 (owner 18.12.2026): drawn by text for want of a node → no_reference + reason, not stale
    it('a frame drawn by text for want of a node → no_reference + reason while its text is the same; another text → stale', async () => {
        await acceptAll();
        await query(`UPDATE scene_assets SET metadata = jsonb_set(metadata, '{gen_parts,iu-0a0a0a0a}',
                        metadata->'gen_parts'->'iu-0a0a0a0a' || '{"image_profile":"passport","image_path":"text","reason":"no_reference_worker"}'::jsonb)
                     WHERE book_id = $1 AND scene_id = 'sc-1'`, [bookId]);
        const r = (await get()).body.items[1].units;
        expect(r['iu-0a0a0a0a']).to.deep.equal({ state: 'no_reference', version: sha('picture of sc-1 iu-0a0a0a0a').slice(0, 16), reason: 'no_reference_worker' });
        expect(r['iu-0b0b0b0b'], 'an old passport frame is an ordinary one').to.deep.equal({ state: 'ready', version: sha('picture of sc-1 iu-0b0b0b0b').slice(0, 16) });
        expect((await (await host.forBook(bookId)).get('ch-1', 'sc-1', 'image')).state, 'the player: ready').to.equal('ready');
        book.heroes[0].passport.appearance = 'somebody else';
        expect((await states())['iu-0a0a0a0a']).to.equal('stale');
    });

    it('a node for references appeared: the frame by text stays no_reference (missing will redraw it), an old passport frame is stale', async () => {
        await acceptAll();
        await query(`UPDATE scene_assets SET metadata = jsonb_set(metadata, '{gen_parts,iu-0c0c0c0c}',
                        metadata->'gen_parts'->'iu-0c0c0c0c' || '{"image_profile":"passport","image_path":"text","reason":"no_reference_worker"}'::jsonb)
                     WHERE book_id = $1 AND scene_id = 'sc-2'`, [bookId]);
        const refs = createHostReadiness({ book: facade, voiceRefs: () => null, getPool, outputDir: () => config.OUTPUT_DIR,
            imageRefs: { frameReference: () => ({ reason: 'missing' }), lookInfo: () => ({}) },
            imageProfile: async () => ({ image_profile: 'reference', image_reference_mode: 'quality', reason: null }) });
        const view = await refs.forBook(bookId);
        const sc2 = await view.get('ch-1', 'sc-2', 'image');
        expect(sc2.units['iu-0c0c0c0c']).to.include({ state: 'ready', no_reference: 'no_reference_worker' });
        expect((await view.get('ch-1', 'sc-1', 'image')).units['iu-0a0a0a0a'].state).to.equal('stale');
    });
});

describe('image/preview — the preview of a replaced frame', () => {
    const bookId = `prev-${crypto.randomBytes(4).toString('hex')}`;
    const buildId = `bld-${bookId}`;
    const dir = path.join(config.OUTPUT_DIR, buildId);
    const source = path.join(dir, artifactNaming.sceneImageName(bookId, 'ch-1', 'sc-1', 'iu-0a0a0a0a'));
    const preview = () => getOrCreatePreview(bookId, 'ch-1', 'sc-1', 'iu-0a0a0a0a', buildId);
    const frame = async (background, mtime) => {
        const next = `${source}.next`;
        await sharp({ create: { width: 480, height: 640, channels: 3, background } }).png().toFile(next);
        fs.utimesSync(next, mtime, mtime);
        fs.renameSync(next, source);
    };
    const red = async (p) => (await sharp(fs.readFileSync(p)).stats()).channels[0].mean;

    before(() => fs.mkdirSync(dir, { recursive: true }));
    after(() => fs.rmSync(dir, { recursive: true, force: true }));

    it('is built once, and again for a new frame — also when the old preview landed after the drop', async () => {
        const t = Math.floor(Date.now() / 1000) - 100;
        await frame('#000000', t);
        const first = await preview();
        expect(first.created).to.equal(true);
        expect((await preview()).created).to.equal(false);
        // the frame is replaced, the preview of the old one is still there
        await frame('#ff0000', t + 10);
        const second = await preview();
        expect(second).to.deep.equal({ path: first.path, created: true });
        expect(await red(second.path)).to.be.above(250);
        expect((await preview()).created).to.equal(false);
        expect(fs.readdirSync(dir).filter((f) => f.endsWith('.tmp'))).to.deep.equal([]);
    });
});
