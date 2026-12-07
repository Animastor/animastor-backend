// ======================================================
// VBook 5 step 4b — the player: playback queue, page media, assets-state
// ======================================================
// VBOOK_FORMAT_V5 §5, §5.1, §6.2: the queue follows playback_order; a page is
// one picture for its whole duration (its audio, else hold_seconds /
// PAGE_HOLD_SECONDS); no picture → image: null; the cover picture is the
// background before the start. Page media are served over HTTP from real
// files on disk (scene-keyed routes with chapter `_pages`).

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
const placeholderAudio = require('../src/services/placeholder-audio');
const { createPlayerModel, createPlayerRoutes } = require('@animastor/player');
const { createV5Book } = require('./helpers/vbook-v5-fixture');

const PNG = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000'
    + '1f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082', 'hex');
const MP3 = Buffer.from('fffb9064' + '00'.repeat(413), 'hex');

describe('VBook 5 step 4b — player queue and page media', () => {
    let sandbox, out, prevBooks, server, base, bookId, loaded, buildDir, durations;

    const get = async (url) => {
        const r = await fetch(base + url);
        const type = r.headers.get('content-type') || '';
        const body = type.includes('json') ? await r.json() : Buffer.from(await r.arrayBuffer());
        return { status: r.status, type, body };
    };

    before(async () => {
        sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'v5-player-'));
        out = fs.mkdtempSync(path.join(os.tmpdir(), 'v5-player-out-'));
        prevBooks = config.BOOKS_DIR;
        config.BOOKS_DIR = sandbox;
        bookId = createV5Book(lazyBook);
        loaded = book.loadBook(bookId);
        buildDir = path.join(out, loaded.manifest.build_id);
        fs.mkdirSync(buildDir, { recursive: true });

        // files: cover — picture + audio; part 1 title — audio only; chapter 1 title — picture only
        const cover = loaded.book.cover.page_id;
        const part = loaded.book.structure.parts[0].title_page.page_id;
        const ch1 = loaded.chapters[0].title_page.page_id;
        fs.writeFileSync(path.join(buildDir, `${bookId}__pages_${cover}_page.png`), PNG);
        fs.writeFileSync(path.join(buildDir, `${bookId}__pages_${cover}.mp3`), MP3);
        fs.writeFileSync(path.join(buildDir, `${bookId}__pages_${part}.mp3`), MP3);
        fs.writeFileSync(path.join(buildDir, `${bookId}__pages_${ch1}_page.png`), PNG);
        // hold_seconds of the epigraph page
        const b = book.loadBook(bookId);
        b.book.structure.parts[0].epigraph_page.hold_seconds = 8;
        book.saveBookBundle(b, null);
        loaded = book.loadBook(bookId);

        durations = [];
        const app = express();
        createPlayerRoutes(app, null, {
            utils: { ...utils, log: () => {} },
            iuRepo: { getImageUnitsForScene: async () => [] },
            sceneAssetsRepo: {},
            playerModel: createPlayerModel({ bookModel: require('../src/book/book-model.cjs') }),
            isBookRegistered: async () => true,
            image: { getSceneDuration: async (...a) => { durations.push(a); return 3.25; } },
            outputRoot: out,
            playerPorts: { computeVideoStartMs: async () => {} },
            getAllChunks: async () => [],
            getBookWindowStatus: async () => ({ total_scenes: 22, windows_done: true }),
            layerConfig: { get: async () => ({}) },
            computeIuReady: async () => 0,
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

    it('GET /playback-queue: 22 items in playback order with labels; window status kept', async () => {
        const r = await get(`/api/v1/book/${bookId}/playback-queue`);
        expect(r.status).to.equal(200);
        const q = r.body;
        expect(q.total).to.equal(22);
        expect(q.items.map((x) => x.label)).to.deep.equal(book.collectPlaybackOrder(loaded).map((x) => x.label));
        expect(q.items.map((x) => x.index)).to.deep.equal([...Array(22).keys()]);
        expect(q).to.include({ total_scenes: 22, windows_done: true, build_id: loaded.manifest.build_id });
        expect(q).to.not.have.any.keys('chunk_ids', 'cover_chunk_id', 'chunk_positions');
    });

    it('page items: picture or null, audio state, duration = audio length, else hold_seconds, else 5 s', async () => {
        durations.length = 0;
        const q = (await get(`/api/v1/book/${bookId}/playback-queue`)).body;
        const byId = (id) => q.items.find((x) => x.page_id === id);
        const cover = byId(loaded.book.cover.page_id);
        expect(cover).to.include({ kind: 'page', page_kind: 'cover', label: 'Обложка', chapter_id: null, gen_chapter_id: '_pages', duration_sec: 3.25 });
        expect(cover.image).to.equal(`/api/v1/scene/${bookId}/_pages/${cover.page_id}/image`);
        expect(cover.audio).to.deep.equal({ url: `/api/v1/scene/${bookId}/_pages/${cover.page_id}/audio`, ready: true });
        expect(cover.chunk_id).to.equal(`${bookId}__pages_${cover.page_id}_0001`);

        const part = byId(loaded.book.structure.parts[0].title_page.page_id);
        expect(part.image, 'no picture yet → null (curtains)').to.equal(null);
        expect(part.audio.ready).to.equal(true);
        expect(part.duration_sec).to.equal(3.25);

        const epigraph = byId(loaded.book.structure.parts[0].epigraph_page.page_id);
        expect(epigraph).to.include({ image: null, hold_seconds: 8, duration_sec: 8 });
        expect(epigraph.audio.ready).to.equal(false);

        const ch1 = byId(loaded.chapters[0].title_page.page_id);
        expect(ch1.image).to.be.a('string');
        expect(ch1).to.include({ hold_seconds: 5, duration_sec: 5 });

        // the audio length is asked only for pages that have audio on disk
        expect(durations.every((a) => a[2] === '_pages')).to.equal(true);
        expect(durations.map((a) => a[3]).sort()).to.deep.equal([cover.page_id, part.page_id].sort());
    });

    it('scene items: storyboard route, owner chapter, chunk id; background = cover picture', async () => {
        const q = (await get(`/api/v1/book/${bookId}/playback-queue`)).body;
        const sc = q.items.find((x) => x.kind === 'scene');
        const ch = loaded.chapters[0];
        expect(sc).to.include({ scene_id: ch.scenes[0].scene_id, chapter_id: ch.chapter_id, label: 'Сцена 1', duration_sec: null });
        expect(sc.storyboard).to.equal(`/api/v1/scene/${bookId}/${ch.chapter_id}/${ch.scenes[0].scene_id}/storyboard`);
        expect(q.background).to.deep.equal({ image: `/api/v1/scene/${bookId}/_pages/${loaded.book.cover.page_id}/image` });
    });

    it('HTTP: page media are served from the files (not 404); a missing picture is 404', async () => {
        const cover = loaded.book.cover.page_id;
        const img = await get(`/api/v1/scene/${bookId}/_pages/${cover}/image`);
        expect(img.status).to.equal(200);
        expect(img.type).to.equal('image/png');
        expect(Buffer.compare(img.body, PNG)).to.equal(0);
        const audio = await get(`/api/v1/scene/${bookId}/_pages/${cover}/audio`);
        expect(audio.status).to.equal(200);
        expect(audio.type).to.equal('audio/mpeg');
        expect(Buffer.compare(audio.body, MP3)).to.equal(0);
        const part = loaded.book.structure.parts[0].title_page.page_id;
        expect((await get(`/api/v1/scene/${bookId}/_pages/${part}/image`)).status).to.equal(404);
    });

    it('GET /chunks is gone; assets-state has scenes / pages apart and no cover_iu_*', async () => {
        expect((await get(`/api/v1/book/${bookId}/chunks`)).status).to.equal(404);
        const a = (await get(`/api/v1/book/${bookId}/assets-state`)).body;
        expect(a).to.not.have.any.keys('cover_iu_total', 'cover_iu_ready');
        expect(a.pages).to.deep.equal({ total: 10, audio_total: 10, audio_ready: 2, image_ready: 2 });
        expect(a.scenes).to.include({ total: 0 });
        const c = (await get(`/api/v1/book/${bookId}/assets-state?scope=chapter&chapter_id=${loaded.chapters[2].chapter_id}`)).body;
        expect(c.pages.total, 'part title + epigraph + chapter title').to.equal(3);
    });

    it('page duration without audio (placeholder estimate / getSceneDuration): hold_seconds, else 5 s', async () => {
        const ep = loaded.book.structure.parts[0].epigraph_page.page_id;
        const ch1 = loaded.chapters[0].title_page.page_id;
        expect(await placeholderAudio.estimateDurationFromSceneText(bookId, '_pages', ep)).to.equal(8);
        expect(await placeholderAudio.estimateDurationFromSceneText(bookId, '_pages', ch1)).to.equal(config.PAGE_HOLD_SECONDS);
        expect(await placeholderAudio.getSceneEstimatedDurationSec('b', bookId, '_pages', ep)).to.equal(8);
        const { getSceneDuration } = require('../src/image/iu-workflow');
        expect(await getSceneDuration(loaded.manifest.build_id, bookId, '_pages', ep)).to.equal(8);
    });
});
