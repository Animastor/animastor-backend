// ======================================================
// VBook 5 step 4c — the ONE readiness function (решение 20)
// ======================================================
// ready ⇔ scene_assets ready (accepted by orchestration) + scene_hash equals
// the hash of the current content + the file on disk; placeholder is never
// ready. The discrepancies of the recon (F.1–F.3) are pinned here:
//   file present + scene_assets stale        → stale   (F.2: the player played it)
//   legacy silent file (+ marker / row)      → stale (legacy_placeholder; решение 23: no placeholder state)
//   scene_assets ready, file gone            → missing
//   scene_assets ready + file + current hash → ready (exact duration, version)

'use strict';

require('./vbook-test-bindings.cjs');
const { expect } = require('chai');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const config = require('../src/config/runtime-config');
const book = require('../src/book');
const lazyBook = require('../src/book/lazy-book');
const genTargets = require('../src/orchestration-v2/gen-targets');
const { createReadiness } = require('../src/services/readiness');
const { createV5Book } = require('./helpers/vbook-v5-fixture');
const { artifactNaming } = require('@animastor/generation');

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

/** Hash ports with the shape of orchestration-v2 ports: content → hash. */
function fakePorts() {
    const units = (entry) => (genTargets.isPageEntry(entry)
        ? [{ id: 'page', text: entry.page.text || '' }]
        : book.collectSceneUnits(entry.payload));
    return {
        audioPorts: {
            _sceneUnits: (loaded, entry) => [{ scene_hash: 'audio-v2:' + sha(JSON.stringify(units(entry).map((u) => u.text))).slice(0, 32) }],
        },
        imagePorts: {
            _sceneUnits: (loaded, entry) => {
                const parts = units(entry).map((u) => ({ unit_key: String(u.id), part_hash: 'iu-v2:' + sha(String(u.text || '')).slice(0, 32) }));
                const sceneHash = 'image-v2:' + sha(parts.map((p) => `${p.unit_key}:${p.part_hash}`).join('\n')).slice(0, 32);
                return parts.map((p) => ({ unit_key: p.unit_key, scene_hash: sceneHash, input: { part_hash: p.part_hash } }));
            },
        },
        videoPorts: { _planScene: async () => ({ groups: [{ scene_hash: 'video-v2:current' }] }) },
    };
}

describe('VBook 5 step 4c — readiness (one function for the whole system)', () => {
    let sandbox, out, prevBooks, bookId, loaded, dir, rows, readiness, ports;
    const segments = require('../src/audio/segments');
    const marker = require('../src/audio/placeholder-marker');

    const firstScene = () => genTargets.genEntries(book, book.loadBook(bookId)).find((e) => !genTargets.isPageEntry(e));
    const pages = () => genTargets.pageEntries(book, book.loadBook(bookId));
    const audioFile = (e) => path.join(dir, artifactNaming.sceneAudioName(bookId, e.chapter_id, e.scene_id));
    const accept = (e, layer, extra = {}) => rows.push({ chapter_id: e.chapter_id, scene_id: e.scene_id, asset_type: layer, status: 'ready', ...extra });
    const currentHash = async (e, layer) => (await (await readiness.forBook(bookId)).get(e.chapter_id, e.scene_id, layer)).current_hash;

    beforeEach(() => {
        sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'v5-ready-'));
        out = fs.mkdtempSync(path.join(os.tmpdir(), 'v5-ready-out-'));
        prevBooks = config.BOOKS_DIR;
        config.BOOKS_DIR = sandbox;
        bookId = createV5Book(lazyBook);
        loaded = book.loadBook(bookId);
        dir = path.join(out, loaded.manifest.build_id);
        fs.mkdirSync(dir, { recursive: true });
        rows = [];
        ports = fakePorts();
        readiness = createReadiness({
            book, ...ports,
            loadAssets: async (b, build) => {
                expect([b, build]).to.deep.equal([bookId, loaded.manifest.build_id]);
                return rows;
            },
            db: () => ({ query: async () => ({ rows: [] }) }),
            outputDir: out, artifactNaming, segments, marker,
            probe: async () => 9.999,
            pageHold: (p) => (p && p.hold_seconds) || 5,
            estimate: async () => 4.2,
        });
    });

    afterEach(() => {
        config.BOOKS_DIR = prevBooks;
        fs.rmSync(sandbox, { recursive: true, force: true });
        fs.rmSync(out, { recursive: true, force: true });
    });

    it('no row, no file → pending; a page without audio → none', async () => {
        const e = firstScene();
        expect((await (await readiness.forBook(bookId)).get(e.chapter_id, e.scene_id, 'audio')).state).to.equal('pending');
        const b = book.loadBook(bookId);
        b.book.structure.parts[0].epigraph_page.audio = null;          // «без озвучки»
        book.saveBookBundle(b, null);
        const silent = pages().find((p) => !p.page.audio);
        expect(silent, 'a page without audio').to.exist;
        const view = await readiness.forBook(bookId);
        expect((await view.get(silent.chapter_id, silent.scene_id, 'audio')).state).to.equal('none');
        expect((await view.get(silent.chapter_id, silent.scene_id, 'video')).state).to.equal('none');
    });

    it('F.2: file on disk + scene_assets stale → stale (not ready)', async () => {
        const e = firstScene();
        fs.writeFileSync(audioFile(e), 'mp3');
        rows.push({ chapter_id: e.chapter_id, scene_id: e.scene_id, asset_type: 'audio', status: 'stale', scene_hash: 'audio-v2:old' });
        const r = await (await readiness.forBook(bookId)).get(e.chapter_id, e.scene_id, 'audio');
        expect(r).to.include({ state: 'stale', reason: 'row_stale' });
    });

    it('file on disk that orchestration never accepted → stale', async () => {
        const e = firstScene();
        fs.writeFileSync(audioFile(e), 'mp3');
        expect((await (await readiness.forBook(bookId)).get(e.chapter_id, e.scene_id, 'audio')).state).to.equal('stale');
    });

    it('F.2 / F.3 + решение 23: a LEGACY silent file is never ready — by marker or by row; no placeholder state', async () => {
        const e = firstScene();
        fs.writeFileSync(audioFile(e), 'silence');
        require('./helpers/legacy-placeholder').writeLegacyPlaceholderMarker(audioFile(e), { duration_sec: 2 });
        accept(e, 'audio', { scene_hash: await currentHash(e, 'audio'), sha256: 'ab'.repeat(32) });
        expect(await (await readiness.forBook(bookId)).get(e.chapter_id, e.scene_id, 'audio')).to.include({ state: 'stale', reason: 'legacy_placeholder' });
        marker.clearPlaceholderMarker(audioFile(e));
        rows[0].status = 'placeholder';
        expect(await (await readiness.forBook(bookId)).get(e.chapter_id, e.scene_id, 'audio')).to.include({ state: 'stale', reason: 'legacy_placeholder' });
        fs.unlinkSync(audioFile(e));
        expect((await (await readiness.forBook(bookId)).get(e.chapter_id, e.scene_id, 'audio')).state).to.equal('pending');
        expect(require('../src/services/readiness').STATES).to.not.include('placeholder');
    });

    it('scene_assets ready, file gone → missing', async () => {
        const e = firstScene();
        accept(e, 'audio', { scene_hash: await currentHash(e, 'audio') });
        expect((await (await readiness.forBook(bookId)).get(e.chapter_id, e.scene_id, 'audio')).state).to.equal('missing');
    });

    it('ready + file + current hash → ready: exact duration from the row, version = sha256 prefix', async () => {
        const e = firstScene();
        fs.writeFileSync(audioFile(e), 'mp3');
        accept(e, 'audio', { scene_hash: await currentHash(e, 'audio'), sha256: 'cd'.repeat(32), duration_sec: 25.176 });
        const view = await readiness.forBook(bookId);
        const r = await view.get(e.chapter_id, e.scene_id, 'audio');
        expect(r).to.include({ state: 'ready', duration_sec: 25.176, version: 'cd'.repeat(8), file: audioFile(e) });
        expect(await view.duration(e.chapter_id, e.scene_id)).to.equal(25.176);
    });

    it('ready row without a duration → the file is probed', async () => {
        const e = firstScene();
        fs.writeFileSync(audioFile(e), 'mp3');
        accept(e, 'audio', { scene_hash: await currentHash(e, 'audio') });
        expect((await (await readiness.forBook(bookId)).get(e.chapter_id, e.scene_id, 'audio')).duration_sec).to.equal(9.999);
    });

    it('the text changed after acceptance → stale (hash differs), duration 0 for a scene', async () => {
        const e = firstScene();
        fs.writeFileSync(audioFile(e), 'mp3');
        accept(e, 'audio', { scene_hash: await currentHash(e, 'audio'), duration_sec: 3 });
        const b = book.loadBook(bookId);
        const sc = b.chapters.find((c) => c.chapter_id === e.chapter_id).scenes.find((s) => s.scene_id === e.scene_id);
        const u = book.collectSceneUnits(sc)[0];
        u.text = `${u.text} (правка)`;
        book.saveBookBundle(b, null);
        const view = await readiness.forBook(bookId);
        expect((await view.get(e.chapter_id, e.scene_id, 'audio'))).to.include({ state: 'stale', reason: 'hash_differs' });
        expect(await view.duration(e.chapter_id, e.scene_id)).to.equal(0);
        expect(await view.estimate(e.chapter_id, e.scene_id)).to.equal(4.2);
    });

    it('an uncomputable current hash (e.g. a voice without a reference) is not ready', async () => {
        const e = firstScene();
        fs.writeFileSync(audioFile(e), 'mp3');
        accept(e, 'audio', { scene_hash: 'audio-v2:x' });
        ports.audioPorts._sceneUnits = () => { throw new Error('voice_reference_required'); };
        expect(await (await readiness.forBook(bookId)).get(e.chapter_id, e.scene_id, 'audio')).to.include({ state: 'stale', reason: 'hash_unavailable' });
    });

    it('images: per-unit states and versions; regeneration changes the version', async () => {
        const e = firstScene();
        const units = ports.imagePorts._sceneUnits(loaded, e);
        const parts = {};
        for (const u of units) {
            fs.writeFileSync(path.join(dir, artifactNaming.sceneImageName(bookId, e.chapter_id, e.scene_id, u.unit_key)), 'png');
            parts[u.unit_key] = { part_hash: u.input.part_hash, sha256: '11'.repeat(32) };
        }
        accept(e, 'image', { scene_hash: units[0].scene_hash, sha256: 'ee'.repeat(32), metadata: { gen_parts: parts } });
        let r = await (await readiness.forBook(bookId)).get(e.chapter_id, e.scene_id, 'image');
        expect(r.state).to.equal('ready');
        expect(Object.values(r.units).map((u) => u.state)).to.deep.equal(units.map(() => 'ready'));
        const first = units[0].unit_key;
        expect(r.units[first].version).to.equal('11'.repeat(8));
        parts[first] = { ...parts[first], sha256: '22'.repeat(32) };
        rows[0].sha256 = 'ff'.repeat(32);
        r = await (await readiness.forBook(bookId)).get(e.chapter_id, e.scene_id, 'image');
        expect(r.units[first].version).to.equal('22'.repeat(8));
        expect(r.version).to.equal('ff'.repeat(8));
        fs.unlinkSync(path.join(dir, artifactNaming.sceneImageName(bookId, e.chapter_id, e.scene_id, first)));
        r = await (await readiness.forBook(bookId)).get(e.chapter_id, e.scene_id, 'image');
        expect(r.state).to.equal('missing');
        expect(r.units[first].state).to.equal('missing');
    });

    it('a page: picture ready by its exact file; not-ready audio → duration = hold', async () => {
        const p = pages()[0];
        const name = artifactNaming.sceneImageName(bookId, p.chapter_id, p.scene_id, genTargets.PAGE_IMAGE_UNIT);
        fs.writeFileSync(path.join(dir, name), 'png');
        const u = ports.imagePorts._sceneUnits(loaded, p)[0];
        accept(p, 'image', { scene_hash: u.scene_hash, sha256: 'aa'.repeat(32), metadata: { gen_parts: { page: { part_hash: u.input.part_hash, sha256: 'aa'.repeat(32) } } } });
        const view = await readiness.forBook(bookId);
        const r = await view.get(p.chapter_id, p.scene_id, 'image');
        expect(r).to.include({ state: 'ready', file: path.join(dir, name) });
        expect(await view.duration(p.chapter_id, p.scene_id)).to.equal(p.page.hold_seconds || 5);
    });

    it('video: ready only when the planner hash of the current content equals the row', async () => {
        const e = firstScene();
        fs.writeFileSync(path.join(dir, artifactNaming.sceneVideoName(bookId, e.chapter_id, e.scene_id)), 'mp4');
        accept(e, 'video', { scene_hash: 'video-v2:current', sha256: '33'.repeat(32) });
        expect((await (await readiness.forBook(bookId)).get(e.chapter_id, e.scene_id, 'video')).state).to.equal('ready');
        ports.videoPorts._planScene = async () => ({ skip: 'skipped_image_dirty' });
        expect(await (await readiness.forBook(bookId)).get(e.chapter_id, e.scene_id, 'video')).to.include({ state: 'stale', reason: 'skipped_image_dirty' });
    });

    it('PG unreadable → nothing is ready (never a false READY)', async () => {
        const e = firstScene();
        fs.writeFileSync(audioFile(e), 'mp3');
        const r = createReadiness({
            book, ...ports, loadAssets: async () => { throw new Error('down'); },
            outputDir: out, artifactNaming, segments, marker,
        });
        expect((await (await r.forBook(bookId)).get(e.chapter_id, e.scene_id, 'audio')).state).to.equal('stale');
    });
});
