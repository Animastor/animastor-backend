// ======================================================
// VBook 5 steps 4b + 4c — the player: playback queue, media, assets-state
// ======================================================
// VBOOK_FORMAT_V5 §5, §5.1, решения 20–22:
//   - the queue follows playback_order; every item carries state per layer
//     (the ONE readiness function), `playable`, `duration_sec`, versioned URLs;
//   - a scene plays ⇔ its audio is ready (stale / missing / legacy silence never);
//   - a page plays with its ready audio, else holds hold_seconds / 5 s when its
//     picture is ready, else it is not playable (it stays in the queue);
//   - решение 21 (поправка 10.12): `mode` ready | preview | none — what is not
//     generated is SHOWN in a draft mode (text estimate, page text); `playable`
//     does not change; решение 23: no `placeholder` state.
//   - the background is the cover picture (versioned);
//   - media are served by exact file names with ETag / Cache-Control.

'use strict';

require('./vbook-test-bindings.cjs');
const { expect } = require('chai');
const express = require('express');
const fs = require('fs');
const os = require('os');
const path = require('path');

const config = require('../src/config/runtime-config');
const book = require('../src/book');
const lazyBook = require('../src/book/lazy-book');
const utils = require('../src/helpers/utils.cjs');
const genTargets = require('../src/orchestration-v2/gen-targets');
const marker = require('../src/audio/placeholder-marker');
const textDuration = require('../src/services/text-duration');
const { artifactNaming } = require('@animastor/generation');
const { createPlayerModel, createPlayerRoutes } = require('@animastor/player');
const { createV5Book } = require('./helpers/vbook-v5-fixture');
const { makeReadiness } = require('./helpers/readiness-fixture');

const PNG = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000'
    + '1f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082', 'hex');
const MP3 = Buffer.from('fffb9064' + '00'.repeat(413), 'hex');

describe('VBook 5 steps 4b/4c — player queue and media (one readiness)', () => {
    let sandbox, out, prevBooks, server, base, bookId, loaded, buildDir, fx, iuRows;
    const scenes = () => genTargets.genEntries(book, loaded).filter((e) => !genTargets.isPageEntry(e));
    const pageOf = (id) => genTargets.pageEntries(book, loaded).find((e) => e.scene_id === id);
    const put = (name, buf) => fs.writeFileSync(path.join(buildDir, name), buf);

    const get = async (url, headers = {}) => {
        const r = await fetch(base + url, { headers });
        const type = r.headers.get('content-type') || '';
        const body = type.includes('json') ? await r.json() : Buffer.from(await r.arrayBuffer());
        return { status: r.status, type, body, headers: r.headers };
    };

    before(async () => {
        sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'v5-player-'));
        out = fs.mkdtempSync(path.join(os.tmpdir(), 'v5-player-out-'));
        prevBooks = config.BOOKS_DIR;
        config.BOOKS_DIR = sandbox;
        bookId = createV5Book(lazyBook);
        const b = book.loadBook(bookId);
        b.book.structure.parts[0].epigraph_page.hold_seconds = 8;
        b.book.structure.parts[0].epigraph_page.audio = null;            // a page without audio
        b.chapters[b.chapters.length - 1].scenes[1].audio.full_text = '';                     // a scene without text → mode none
        book.saveBookBundle(b, null);
        loaded = book.loadBook(bookId);
        buildDir = path.join(out, loaded.manifest.build_id);
        fs.mkdirSync(buildDir, { recursive: true });

        fx = makeReadiness({
            outputDir: out,
            pageHold: (p) => (p && p.hold_seconds) || 5,
            // the host estimate (services/text-duration) — the one the storyboard uses
            estimate: (b2, ch, sc) => textDuration.estimateDurationFromSceneText(b2, ch, sc),
        });
        const [ready, stale, placeholder] = scenes();
        // scene 1: ready audio (25.176 s exact) + ready pictures
        put(artifactNaming.sceneAudioName(bookId, ready.chapter_id, ready.scene_id), MP3);
        fx.accept(loaded, ready, 'audio', { sha256: 'aa'.repeat(32), duration_sec: 25.176 });
        for (const u of fx.hashes(loaded, ready).image) put(artifactNaming.sceneImageName(bookId, ready.chapter_id, ready.scene_id, u.unit_key), PNG);
        fx.accept(loaded, ready, 'image', { sha256: 'bb'.repeat(32), part_sha256: 'cc'.repeat(32) });
        // scene 2: the file of an older text (row stale)
        put(artifactNaming.sceneAudioName(bookId, stale.chapter_id, stale.scene_id), MP3);
        fx.rows.push({ chapter_id: stale.chapter_id, scene_id: stale.scene_id, asset_type: 'audio', status: 'stale', scene_hash: 'audio-v2:old' });
        // scene 3: a LEGACY silent placeholder (written before решение 23) — a file
        // with its sidecar marker and a 'placeholder' row: not accepted → stale
        const ph = path.join(buildDir, artifactNaming.sceneAudioName(bookId, placeholder.chapter_id, placeholder.scene_id));
        fs.writeFileSync(ph, MP3);
        fs.writeFileSync(marker.placeholderMarkerPath(ph), JSON.stringify({ kind: marker.MARKER_KIND, real: false }));
        fx.rows.push({ chapter_id: placeholder.chapter_id, scene_id: placeholder.scene_id, asset_type: 'audio', status: 'placeholder', path: ph });
        // cover: picture + audio ready; part title: audio ready; epigraph: picture only (no audio);
        // chapter 1 title: nothing
        const cover = pageOf(loaded.book.cover.page_id);
        const part = pageOf(loaded.book.structure.parts[0].title_page.page_id);
        const ep = pageOf(loaded.book.structure.parts[0].epigraph_page.page_id);
        for (const p of [cover, ep]) {
            put(artifactNaming.sceneImageName(bookId, '_pages', p.scene_id, 'page'), PNG);
            fx.accept(loaded, p, 'image', { sha256: 'dd'.repeat(32) });
        }
        for (const p of [cover, part]) {
            put(artifactNaming.sceneAudioName(bookId, '_pages', p.scene_id), MP3);
            fx.accept(loaded, p, 'audio', { sha256: 'ee'.repeat(32), duration_sec: 3.25 });
        }

        iuRows = [];
        const app = express();
        createPlayerRoutes(app, null, {
            utils: { ...utils, log: () => {} },
            iuRepo: { getImageUnitsForScene: async () => iuRows },
            playerModel: createPlayerModel({ bookModel: require('../src/book/book-model.cjs') }),
            image: {},
            outputRoot: out,
            playerPorts: { computeVideoStartMs: async () => {} },
            // the shape of book-redis.getBookWindowStatus (step 6 B: the contract sample had a made-up windows_done)
            getBookWindowStatus: async () => ({ total_scenes: 22, started_scenes: 22, ready_scenes: 0, next_idx: 22 }),
            readiness: fx.readiness,
            bookProjections: {
                findSceneRuntimeData: book.findSceneRuntimeData,
                collectSceneUnits: book.collectSceneUnits,
                collectPlaybackOrder: book.collectPlaybackOrder,
                findPage: book.findPage,
            },
            pageHoldSeconds: 5,
        });
        await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
        base = `http://127.0.0.1:${server.address().port}`;
    });

    after(async () => {
        await new Promise((resolve) => server.close(resolve));
        config.BOOKS_DIR = prevBooks;
        fs.rmSync(sandbox, { recursive: true, force: true });
        fs.rmSync(out, { recursive: true, force: true });
    });

    it('GET /playback-queue: every element of playback_order, labels, window status; no chunk ids', async () => {
        const r = await get(`/api/v1/book/${bookId}/playback-queue`);
        expect(r.status).to.equal(200);
        const q = r.body;
        expect(q.total).to.equal(22);
        expect(q.items.map((x) => x.label)).to.deep.equal(book.collectPlaybackOrder(loaded).map((x) => x.label));
        expect(q.items.map((x) => x.index)).to.deep.equal([...Array(22).keys()]);
        expect(q).to.include({ total_scenes: 22, started_scenes: 22, next_idx: 22, build_id: loaded.manifest.build_id });
        expect(q).to.not.have.property('windows_done');
        expect(q).to.not.have.any.keys('chunk_ids', 'cover_chunk_id', 'chunk_positions');
        for (const it of q.items) expect(it).to.not.have.property('chunk_id');
        if (process.env.V5_QUEUE_SAMPLE) fs.writeFileSync(process.env.V5_QUEUE_SAMPLE, JSON.stringify(q, null, 2));
    });

    it('scenes: ready audio plays (exact duration, versioned URLs); stale / legacy silence / not generated do not', async () => {
        const q = (await get(`/api/v1/book/${bookId}/playback-queue`)).body;
        const [ready, stale, placeholder, fresh] = scenes();
        const by = (e) => q.items.find((x) => x.kind === 'scene' && x.scene_id === e.scene_id);
        const r = by(ready);
        expect(r).to.include({ playable: true, duration_sec: 25.176 });
        expect(r.state).to.deep.equal({ audio: 'ready', image: 'ready', video: 'pending' });
        expect(r.audio.url).to.equal(`/api/v1/scene/${bookId}/${ready.chapter_id}/${ready.scene_id}/audio?v=${'aa'.repeat(8)}`);
        expect(r.storyboard).to.equal(`/api/v1/scene/${bookId}/${ready.chapter_id}/${ready.scene_id}/storyboard?v=${'aa'.repeat(8)}.${'bb'.repeat(8)}`);
        expect(r.video).to.equal(null);
        expect(by(stale)).to.include({ playable: false, duration_sec: null, audio: null });
        expect(by(stale).state.audio).to.equal('stale');
        expect(by(placeholder)).to.include({ playable: false, audio: null });
        expect(by(placeholder).state.audio, 'решение 23: no placeholder state — a legacy silent file is not accepted').to.equal('stale');
        expect(by(fresh)).to.include({ playable: false });
        expect(by(fresh).state.audio).to.equal('pending');
        expect(q.playable).to.equal(q.items.filter((x) => x.playable).length);
    });

    it('pages: audio → its length; no audio + picture → hold; nothing ready → skipped; background = cover picture', async () => {
        const q = (await get(`/api/v1/book/${bookId}/playback-queue`)).body;
        const byId = (id) => q.items.find((x) => x.page_id === id);
        const cover = byId(loaded.book.cover.page_id);
        expect(cover).to.include({ kind: 'page', page_kind: 'cover', label: 'Обложка', playable: true, duration_sec: 3.25 });
        expect(cover.image).to.equal(`/api/v1/scene/${bookId}/_pages/${cover.page_id}/image?v=${'dd'.repeat(8)}`);
        expect(cover.audio.url).to.equal(`/api/v1/scene/${bookId}/_pages/${cover.page_id}/audio?v=${'ee'.repeat(8)}`);
        const part = byId(loaded.book.structure.parts[0].title_page.page_id);
        expect(part).to.include({ image: null, playable: true, duration_sec: 3.25 });
        const ep = byId(loaded.book.structure.parts[0].epigraph_page.page_id);
        expect(ep).to.include({ has_audio: false, hold_seconds: 8, duration_sec: 8, playable: true, audio: null });
        expect(ep.state.audio).to.equal('none');
        const ch1 = byId(loaded.chapters[0].title_page.page_id);
        expect(ch1).to.include({ image: null, audio: null, playable: false, duration_sec: null, hold_seconds: 5 });
        expect(q.background).to.deep.equal({ image: cover.image });
    });

    it('mode (решение 21, поправка 10.12): ready = playable; preview for scenes with text and pages with text; none otherwise', async () => {
        const q = (await get(`/api/v1/book/${bookId}/playback-queue`)).body;
        const [ready, stale, placeholder, fresh] = scenes();
        const by = (e) => q.items.find((x) => x.kind === 'scene' && x.scene_id === e.scene_id);
        expect(by(ready)).to.include({ mode: 'ready', preview_duration_sec: null });
        for (const e of [stale, placeholder, fresh]) {
            const it = by(e);
            expect(it, e.scene_id).to.include({ mode: 'preview', playable: false, duration_sec: null, audio: null });
            expect(it.preview_duration_sec).to.equal(await textDuration.estimateDurationFromSceneText(bookId, e.chapter_id, e.scene_id));
            expect(it.preview_duration_sec).to.be.above(0);
            expect(it, 'scene text is not in the queue (subtitles come from /storyboard)').to.not.have.property('preview_text');
        }
        const silent = q.items.find((x) => x.kind === 'scene' && x.scene_id === loaded.chapters[loaded.chapters.length - 1].scenes[1].scene_id);
        expect(silent).to.include({ mode: 'none', playable: false, preview_duration_sec: null });

        const byId = (id) => q.items.find((x) => x.page_id === id);
        // ready pages stay ready
        expect(byId(loaded.book.cover.page_id)).to.include({ mode: 'ready', preview_text: null, preview_duration_sec: null });
        expect(byId(loaded.book.structure.parts[0].epigraph_page.page_id)).to.include({ mode: 'ready' });
        // a chapter title without audio / picture → preview: its text, max(reading estimate, hold)
        const ch1Page = loaded.chapters[0].title_page;
        const ch1 = byId(ch1Page.page_id);
        expect(ch1).to.include({ mode: 'preview', playable: false, duration_sec: null, preview_text: ch1Page.text.trim() });
        expect(ch1.preview_duration_sec).to.equal(Math.max(textDuration.estimateSpeechDurationSec(ch1Page.text), 5));

        // counters: playable and total unchanged; preview = items in preview
        expect(q.total).to.equal(q.items.length);
        expect(q.playable).to.equal(q.items.filter((x) => x.playable).length);
        expect(q.preview).to.equal(q.items.filter((x) => x.mode === 'preview').length);
        for (const it of q.items) {
            expect(['ready', 'preview', 'none']).to.include(it.mode);
            expect(it.mode === 'ready', `${it.label}: ready ⇔ playable`).to.equal(it.playable);
        }
    });

    it('a page with empty text and nothing ready → mode none; a long page text outlasts its hold', async () => {
        const b = book.loadBook(bookId);
        const ch2 = b.chapters[1].title_page;
        const ch3 = b.chapters[2].title_page;
        const keep = { t2: ch2.text, t3: ch3.text };
        ch2.text = '   ';
        ch3.text = Array.from({ length: 40 }, (_, i) => `слово${i}`).join(' ');
        book.saveBookBundle(b, null);
        try {
            const q = (await get(`/api/v1/book/${bookId}/playback-queue`)).body;
            const byId = (id) => q.items.find((x) => x.page_id === id);
            expect(byId(ch2.page_id)).to.include({ mode: 'none', preview_text: null, preview_duration_sec: null });
            expect(byId(ch3.page_id)).to.include({ mode: 'preview', preview_duration_sec: 12 });
        } finally {
            const r = book.loadBook(bookId);
            r.chapters[1].title_page.text = keep.t2;
            r.chapters[2].title_page.text = keep.t3;
            book.saveBookBundle(r, null);
            loaded = book.loadBook(bookId);
        }
    });

    it('preview length of a scene = the storyboard estimate (one number for the timer and the subtitles)', async () => {
        const q = (await get(`/api/v1/book/${bookId}/playback-queue`)).body;
        const fresh = scenes()[3];
        const it = q.items.find((x) => x.kind === 'scene' && x.scene_id === fresh.scene_id);
        const sb = (await get(it.storyboard)).body;
        expect(sb).to.include({ duration_source: 'estimate', duration_sec: it.preview_duration_sec });
        expect(sb.ius.length).to.be.above(0);
        expect(sb.ius.every((u) => typeof u.text === 'string' && u.duration_ms > 0)).to.equal(true);
    });

    it('HTTP: exact page / unit pictures with ETag and Cache-Control; 304 on a match; absent → 404', async () => {
        const cover = loaded.book.cover.page_id;
        const img = await get(`/api/v1/scene/${bookId}/_pages/${cover}/image?v=x`);
        expect(img.status).to.equal(200);
        expect(img.type).to.equal('image/png');
        expect(Buffer.compare(img.body, PNG)).to.equal(0);
        expect(img.headers.get('etag')).to.be.a('string');
        expect(img.headers.get('cache-control')).to.equal('public, max-age=0, must-revalidate');
        expect((await get(`/api/v1/scene/${bookId}/_pages/${cover}/image`, { 'if-none-match': img.headers.get('etag') })).status).to.equal(304);
        const part = loaded.book.structure.parts[0].title_page.page_id;
        expect((await get(`/api/v1/scene/${bookId}/_pages/${part}/image`)).status).to.equal(404);
        // an IU png of the page's prefix does not make the page picture (no prefix scan)
        put(`${bookId}__pages_${part}_iu-x.png`, PNG);
        expect((await get(`/api/v1/scene/${bookId}/_pages/${part}/image`)).status).to.equal(404);
        const [ready] = scenes();
        const unit = fx.hashes(loaded, ready).image[0].unit_key;
        const iu = await get(`/api/v1/iu-image/${bookId}/${ready.chapter_id}/${ready.scene_id}/${unit}`);
        expect(iu.status).to.equal(200);
        expect(iu.headers.get('etag')).to.be.a('string');
        const audio = await get(`/api/v1/scene/${bookId}/_pages/${cover}/audio`);
        expect(audio.status).to.equal(200);
        expect(Buffer.compare(audio.body, MP3)).to.equal(0);
    });

    it('storyboard: JSON units and text, PG timings only by unit_id, versioned unit pictures', async () => {
        const [ready] = scenes();
        const units = book.collectSceneUnits(ready.payload);
        iuRows = [
            { unit_id: String(units[0].id), text: 'СТАРЫЙ ТЕКСТ ИЗ PG', start_ms: 0, end_ms: 1000 },
            { unit_id: 'iu-ghost', text: 'нет в JSON', start_ms: 1000, end_ms: 2000 },
        ];
        const sb = (await get(`/api/v1/scene/${bookId}/${ready.chapter_id}/${ready.scene_id}/storyboard`)).body;
        expect(sb.ius.map((u) => u.unit_id)).to.deep.equal(units.map((u) => String(u.id)));
        expect(sb.ius.map((u) => u.text)).to.deep.equal(units.map((u) => u.text));
        expect(sb.ius[0]).to.include({ start_ms: 0, end_ms: 1000, duration_ms: 1000 });
        expect(sb).to.include({ duration_sec: 25.176, duration_source: 'audio' });
        expect(sb.ius[0].image).to.deep.equal({
            url: `/api/v1/iu-image/${bookId}/${ready.chapter_id}/${ready.scene_id}/${units[0].id}?v=${'cc'.repeat(8)}`, state: 'ready',
        });
        iuRows = [];
    });

    it('scene status from readiness; GET /chunk/:id and /chunks are gone', async () => {
        const [ready, stale] = scenes();
        const s1 = (await get(`/api/v1/scene/${bookId}/${ready.chapter_id}/${ready.scene_id}/status`)).body;
        expect(s1).to.include({ audio_ready: true, image_ready: true, video_ready: false });
        const s2 = (await get(`/api/v1/scene/${bookId}/${stale.chapter_id}/${stale.scene_id}/status`)).body;
        expect(s2).to.include({ audio_ready: false });
        expect(s2.state.audio).to.equal('stale');
        expect((await get(`/api/v1/book/${bookId}/chunks`)).status).to.equal(404);
        expect((await get(`/api/v1/chunk/${bookId}_x_y_0001`)).status).to.equal(404);
        expect((await get(`/api/v1/chunk/${bookId}_x_y_0001/audio`)).status).to.equal(404);
    });

    it('assets-state: counters from readiness (no placeholder state), scenes / pages apart', async () => {
        const a = (await get(`/api/v1/book/${bookId}/assets-state`)).body;
        expect(a).to.not.have.any.keys('cover_iu_total', 'cover_iu_ready', 'total_chunks', 'audio_ready_real');
        expect(a.total).to.equal(22);
        expect(a.scenes).to.include({ total: 12, audio_ready: 1, image_ready: 1 });
        expect(a.pages).to.deep.equal({ total: 10, audio_total: 9, audio_ready: 2, image_ready: 2 });
        expect(a, 'решение 23: audio_placeholder is gone').to.not.have.property('audio_placeholder');
        expect(a.states.audio).to.not.have.property('placeholder');
        expect(a.states.audio).to.include({ ready: 3, stale: 2, none: 2 });
        const c = (await get(`/api/v1/book/${bookId}/assets-state?scope=chapter&chapter_id=${loaded.chapters[2].chapter_id}`)).body;
        expect(c.pages.total, 'part title + epigraph + chapter title').to.equal(3);
    });
});
