// ======================================================
// VBook 5 step 4 — GET /book (playback_order, display_label), page routes
// ======================================================
// VBOOK_FORMAT_V5 §5, §4.1, §4.4, §10.3. Runs the editor routes over HTTP on
// the step-2 fixture book (12 scenes, 10 pages). PG legs are fakes that record
// what the routes ask for — no database is touched.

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
const { createEditorModel, createEditorRoutes } = require('@animastor/editor');
const { createV5Book } = require('./helpers/vbook-v5-fixture');

describe('VBook 5 step 4 — GET /book view and page routes', () => {
    let sandbox, prevBooks, server, base, bookId, bumps, reconciles, purged;

    const req = async (method, url, body) => {
        const r = await fetch(base + url, {
            method,
            headers: body ? { 'content-type': 'application/json' } : {},
            body: body ? JSON.stringify(body) : undefined,
        });
        let json = null;
        try { json = await r.json(); } catch (_) { /* empty */ }
        return { status: r.status, body: json };
    };
    const getBook = async () => (await req('GET', `/api/v1/book/${bookId}`)).body;

    before(async () => {
        sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'v5-view-'));
        prevBooks = config.BOOKS_DIR;
        config.BOOKS_DIR = sandbox;
        bookId = createV5Book(lazyBook);

        bumps = [];
        reconciles = [];
        purged = [];
        const storage = { bookSync: { reconcileFromDiff: async (_id, dirty) => { reconciles.push(dirty); } } };
        const sceneAssetsRepo = {
            bumpSceneVersions: async (_id, dirty) => { bumps.push(dirty); },
            setDirtyUnitIds: async () => {},
        };
        const bookModel = require('../src/book/book-model.cjs');
        const bookDiff = require('../src/services/book-diff.cjs')(null, config, { book, utils: { log: () => {}, collectScenes: book.collectScenes } });
        const app = express();
        app.use(express.json());
        createEditorRoutes(app, null, {
            book, bookDiff, storage, bookDeletion: {},
            editorModel: createEditorModel({ bookModel, persistBook: book.saveBookBundle }),
            editorPorts: {
                sceneAssetsRepo, auditCoverage: () => ({}), promptLimit: 1000,
                purge: { purgeScene: async (...a) => { purged.push(a); return { complete: true, failed_steps: [] }; } },
            },
            utils: { ...utils, log: () => {} },
        });
        await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
        base = `http://127.0.0.1:${server.address().port}`;
    });

    after(async () => {
        await new Promise((resolve) => server.close(resolve));
        config.BOOKS_DIR = prevBooks;
        fs.rmSync(sandbox, { recursive: true, force: true });
    });

    beforeEach(() => { bumps.length = 0; reconciles.length = 0; purged.length = 0; });

    describe('GET /book', () => {
        it('playback_order: 22 elements in the order of collectPlaybackOrder, each with a label', async () => {
            const b = await getBook();
            expect(b.playback_order).to.be.an('array').with.length(22);
            expect(b.playback_order.filter((e) => e.kind === 'page')).to.have.length(10);
            expect(b.playback_order.filter((e) => e.kind === 'scene')).to.have.length(12);
            expect(b.playback_order.every((e) => typeof e.label === 'string' && e.label)).to.equal(true);
            expect(b.playback_order.map((e) => e.label).slice(0, 10)).to.deep.equal([
                'Обложка',
                'Титул: Пролог',
                'Сцена 1', 'Сцена 2',
                'Титул: Предисловие',
                'Сцена 1', 'Сцена 2',
                // part words as in the book (решение 19: the label is not re-cased)
                'Титул: ЧАСТЬ ПЕРВАЯ',
                'Эпиграф: ЧАСТЬ ПЕРВАЯ',
                'Титул: Глава первая',
            ]);
            const loaded = book.loadBook(bookId);
            expect(b.playback_order).to.deep.equal(book.collectPlaybackOrder(loaded));
        });

        it('chapters and scenes carry display_label; the stored chapter.label is untouched', async () => {
            const b = await getBook();
            expect(b.chapters.map((c) => c.display_label)).to.deep.equal([
                'Пролог', 'Предисловие',
                // the part prefix only where number_text repeats («первая» ×2)
                'ЧАСТЬ ПЕРВАЯ · Глава первая — Утро', 'Глава вторая',
                'Часть вторая · Глава первая — Вечер', 'Эпилог',
            ]);
            expect(b.chapters[2].label).to.equal('Глава');
            expect(b.chapters[0].scenes.map((s) => s.display_label)).to.deep.equal(['Сцена 1', 'Сцена 2']);
            expect(b.book.cover.display_label).to.equal('Обложка');
            expect(b.chapters[2].title_page.display_label).to.equal('Титул: Глава первая');
        });

        it('the v4 fields are gone: scene_list, is_special, display_number, display_index', async () => {
            const b = await getBook();
            expect(b).to.not.have.property('scene_list');
            for (const ch of b.chapters) {
                expect(ch).to.not.have.any.keys('is_special', 'display_number', 'chapter_title', 'intro');
                for (const sc of ch.scenes) expect(sc).to.not.have.property('display_index');
            }
        });

        it('PUT of the GET body keeps the files free of the computed fields', async () => {
            const b = await getBook();
            const r = await req('PUT', `/api/v1/book/${bookId}`, b);
            expect(r.status, JSON.stringify(r.body)).to.equal(200);
            const onDisk = book.loadBook(bookId);
            expect(onDisk).to.not.have.property('playback_order');
            expect(onDisk.book.cover).to.not.have.property('display_label');
            expect(onDisk.chapters[2]).to.not.have.property('display_label');
            expect(onDisk.chapters[2].label).to.equal('Глава');
            expect(onDisk.chapters[2].scenes[0]).to.not.have.property('display_label');
        });

        it('GET /book/:id/cover is gone (the cover is book.cover)', async () => {
            const r = await req('GET', `/api/v1/book/${bookId}/cover`);
            expect(r.status).to.equal(404);
        });
    });

    describe('PATCH /book/:id/pages/:pageId', () => {
        const pageOf = (b) => b.chapters[3].title_page; // «Глава вторая»

        it('text → stored text, the prompt kept, nothing dirty (overlay: the text is laid over, §6.5); audio untouched', async () => {
            const before = pageOf(await getBook());
            const r = await req('PATCH', `/api/v1/book/${bookId}/pages/${before.page_id}`, { fields: { text: 'Глава вторая\nПолдень' } });
            expect(r.status, JSON.stringify(r.body)).to.equal(200);
            expect(r.body.page.text).to.equal('Глава вторая\nПолдень');
            expect(r.body.page.image.prompt).to.equal(before.image.prompt);
            expect(r.body.page.audio).to.deep.equal(before.audio);
            expect(bumps.flat(), 'no layer of the page is dirty').to.deep.equal([]);
            expect(pageOf(book.loadBook(bookId)).text).to.equal('Глава вторая\nПолдень');
        });

        it('text_layer: the font → nothing dirty; the zone → the background prompt of the zone, image dirty', async () => {
            const pages = require('@animastor/vbook-runtime/pages');
            const before = pageOf(await getBook());
            let r = await req('PATCH', `/api/v1/book/${bookId}/pages/${before.page_id}`, { fields: { text_layer: { font: 'playfair', color: '#AA2200' } } });
            expect(r.status, JSON.stringify(r.body)).to.equal(200);
            expect(r.body.page.text_layer).to.include({ font: 'playfair', color: '#aa2200', zone: 'center' });
            expect(r.body.page.image.prompt).to.equal(before.image.prompt);
            expect(bumps.flat()).to.deep.equal([]);
            r = await req('PATCH', `/api/v1/book/${bookId}/pages/${before.page_id}`, { fields: { text_layer: { zone: 'bottom' } } });
            expect(r.status, JSON.stringify(r.body)).to.equal(200);
            expect(r.body.page.text_layer).to.include({ font: 'playfair', zone: 'bottom' });
            if (pages.isAutoPagePrompt(before)) {
                expect(r.body.page.image.prompt).to.equal(pages.pageBackgroundPrompt(before.kind, before.style, 'bottom'));
            }
            expect(bumps.flat().map((d) => d.dirty_layers)).to.deep.equal([['image']]);
        });

        it('text_rendering model → image dirty; a bad text layer value → 400 with the field', async () => {
            const before = pageOf(await getBook());
            let r = await req('PATCH', `/api/v1/book/${bookId}/pages/${before.page_id}`, { fields: { text_rendering: 'model' } });
            expect(r.status, JSON.stringify(r.body)).to.equal(200);
            expect(r.body.page.text_rendering).to.equal('model');
            expect(bumps.flat().map((d) => d.dirty_layers)).to.deep.equal([['image']]);
            r = await req('PATCH', `/api/v1/book/${bookId}/pages/${before.page_id}`, { fields: { text_layer: { font: 'comic-sans' } } });
            expect(r.status).to.equal(400);
            expect(JSON.stringify(r.body)).to.match(/text_layer\.font/);
            r = await req('PATCH', `/api/v1/book/${bookId}/pages/${before.page_id}`, { fields: { text_rendering: 'model_strict' } });
            expect(r.status).to.equal(400);
        });

        it('audio.text as typed (no re-casing) → audio layer dirty', async () => {
            const p = pageOf(await getBook());
            const r = await req('PATCH', `/api/v1/book/${bookId}/pages/${p.page_id}`, { fields: { 'audio.text': 'ГЛАВА ВТОРАЯ. Полдень.' } });
            expect(r.status).to.equal(200);
            expect(r.body.page.audio).to.deep.equal({ voice: 'narrator', text: 'ГЛАВА ВТОРАЯ. Полдень.' });
            expect(bumps[0][0].dirty_layers).to.deep.equal(['audio']);
        });

        it('hold_seconds only → saved, nothing dirty', async () => {
            const p = pageOf(await getBook());
            const r = await req('PATCH', `/api/v1/book/${bookId}/pages/${p.page_id}`, { fields: { hold_seconds: 3 } });
            expect(r.status).to.equal(200);
            expect(r.body.page.hold_seconds).to.equal(3);
            expect(r.body.dirty_scenes).to.equal(0);
            expect(bumps).to.have.length(0);
        });

        it('audio: null removes the narration; audio.text brings it back', async () => {
            const p = pageOf(await getBook());
            let r = await req('PATCH', `/api/v1/book/${bookId}/pages/${p.page_id}`, { fields: { audio: null } });
            expect(r.status).to.equal(200);
            expect(r.body.page.audio).to.equal(null);
            r = await req('PATCH', `/api/v1/book/${bookId}/pages/${p.page_id}`, { fields: { 'audio.text': 'Глава вторая.' } });
            expect(r.body.page.audio).to.deep.equal({ voice: 'narrator', text: 'Глава вторая.' });
        });

        it('an explicit image.prompt wins over the template', async () => {
            const p = pageOf(await getBook());
            const r = await req('PATCH', `/api/v1/book/${bookId}/pages/${p.page_id}`, { fields: { style: 'book_style', 'image.prompt': 'свой промпт' } });
            expect(r.body.page.style).to.equal('book_style');
            expect(r.body.page.image.prompt).to.equal('свой промпт');
        });

        it('part and cover pages are found by id too', async () => {
            const b = await getBook();
            const part = b.book.structure.parts[0].title_page;
            const r = await req('PATCH', `/api/v1/book/${bookId}/pages/${part.page_id}`, { fields: { hold_seconds: 4 } });
            expect(r.status).to.equal(200);
            expect(book.loadBook(bookId).book.structure.parts[0].title_page.hold_seconds).to.equal(4);
        });

        it('400 on unknown / bad fields, 404 on an unknown page, nothing saved', async () => {
            const p = pageOf(await getBook());
            const snapshot = JSON.stringify(book.loadBook(bookId));
            const bad = [
                { kind: 'cover' }, { page_id: 'pg-00000000' }, { text: '' }, { hold_seconds: -1 },
                { audio: { text: 'x' } }, { 'audio.text': '   ' }, { 'image.prompt': 'x'.repeat(1001) },
            ];
            for (const fields of bad) {
                const r = await req('PATCH', `/api/v1/book/${bookId}/pages/${p.page_id}`, { fields });
                expect(r.status, JSON.stringify(fields)).to.equal(400);
            }
            expect((await req('PATCH', `/api/v1/book/${bookId}/pages/${p.page_id}`, {})).status).to.equal(400);
            expect((await req('PATCH', `/api/v1/book/${bookId}/pages/pg-ffffffff`, { fields: { hold_seconds: 2 } })).status).to.equal(404);
            expect(JSON.stringify(book.loadBook(bookId))).to.equal(snapshot);
            expect(bumps).to.have.length(0);
        });
    });

    describe('POST /book/:id/cover («Добавить обложку»)', () => {
        it('409 when the book has a cover', async () => {
            const r = await req('POST', `/api/v1/book/${bookId}/cover`, { title: 'X' });
            expect(r.status).to.equal(409);
            expect(r.body.error).to.equal('cover_exists');
        });

        it('builds the cover by the language template; it opens playback_order; audio + image dirty', async () => {
            const loaded = book.loadBook(bookId);
            loaded.book.cover = null;
            book.saveBookBundle(loaded, null);
            expect((await getBook()).playback_order[0].label).to.equal('Титул: Пролог');

            expect((await req('POST', `/api/v1/book/${bookId}/cover`, {})).status).to.equal(400);
            const r = await req('POST', `/api/v1/book/${bookId}/cover`, { title: 'ПОВЕСТЬ О ДОРОГЕ', author: 'ИВАН ПЕТРОВ' });
            expect(r.status, JSON.stringify(r.body)).to.equal(201);
            expect(r.body.page).to.include({ kind: 'cover', text: 'ПОВЕСТЬ О ДОРОГЕ\n\nИВАН ПЕТРОВ' });
            expect(r.body.page.audio).to.deep.equal({ voice: 'narrator', text: 'Иван Петров. «Повесть о дороге».' });
            expect(r.body.page.page_id).to.match(/^pg-[a-f0-9]{8}$/);

            const b = await getBook();
            expect(b.book.cover.page_id).to.equal(r.body.page.page_id);
            expect(b.playback_order[0]).to.include({ kind: 'page', page_kind: 'cover', page_id: r.body.page.page_id, label: 'Обложка' });
            expect(bumps).to.have.length(1);
            expect(bumps[0][0]).to.include({ chapter_id: '_pages', scene_id: r.body.page.page_id });
        });
    });

    describe('chapter title field', () => {
        it('PATCH scene with `title` (and the v4 name chapter_title) writes chapter.title', async () => {
            const b = await getBook();
            const ch = b.chapters[3];
            const sc = ch.scenes[0];
            let r = await req('PATCH', `/api/v1/book/${bookId}/scene/${ch.chapter_id}/${sc.scene_id}`, { fields: { scene_title: 'x' }, title: 'Полдень' });
            expect(r.status, JSON.stringify(r.body)).to.equal(200);
            expect(book.loadBook(bookId).chapters[3].title).to.equal('Полдень');
            r = await req('PATCH', `/api/v1/book/${bookId}/scene/${ch.chapter_id}/${sc.scene_id}`, { fields: { scene_title: 'y' }, chapter_title: 'Закат' });
            const saved = book.loadBook(bookId).chapters[3];
            expect(saved.title).to.equal('Закат');
            expect(saved).to.not.have.property('chapter_title');
        });
    });

    describe('DELETE /book/:id/cover', () => {
        it('removes book.cover, purges its files like a scene (_pages / page_id); 404 when there is none', async () => {
            const id = (await getBook()).book.cover.page_id;
            const r = await req('DELETE', `/api/v1/book/${bookId}/cover`);
            expect(r.status, JSON.stringify(r.body)).to.equal(200);
            expect(r.body).to.include({ saved: true, page_id: id });
            expect(r.body.cleanup).to.deep.equal({ complete: true, failed_steps: [] });
            expect(purged).to.deep.equal([[bookId, '_pages', id]]);
            const b = await getBook();
            expect(b.book.cover).to.equal(null);
            expect(b.playback_order[0].page_kind).to.not.equal('cover');
            expect((await req('DELETE', `/api/v1/book/${bookId}/cover`)).status).to.equal(404);
            // put a cover back for the other tests
            expect((await req('POST', `/api/v1/book/${bookId}/cover`, { title: 'Повесть' })).status).to.equal(201);
        });
    });

    describe('POST /book/:id/chapters/:chapterId/title-page/rebuild', () => {
        it('PATCH title alone keeps the old title page; rebuild makes it from the heading, keeps id / style / voice', async () => {
            let b = await getBook();
            const ch = b.chapters[2]; // «Глава первая. Утро»
            const old = ch.title_page;
            await req('PATCH', `/api/v1/book/${bookId}/scene/${ch.chapter_id}/${ch.scenes[0].scene_id}`, { fields: { scene_title: 'z' }, title: 'Рассвет' });
            b = await getBook();
            expect(b.chapters[2].title, 'the chapter title changed').to.equal('Рассвет');
            expect(b.chapters[2].title_page.text, 'not rebuilt silently').to.equal(old.text);
            // a manual style edit must survive the rebuild
            await req('PATCH', `/api/v1/book/${bookId}/pages/${old.page_id}`, { fields: { style: 'book_style', 'audio.voice': 'hero-anna' } });
            bumps.length = 0;

            const r = await req('POST', `/api/v1/book/${bookId}/chapters/${ch.chapter_id}/title-page/rebuild`);
            expect(r.status, JSON.stringify(r.body)).to.equal(200);
            expect(r.body.created).to.equal(false);
            const page = r.body.page;
            expect(page.page_id).to.equal(old.page_id);
            expect(page.text).to.include('Рассвет');
            expect(page.audio).to.deep.equal({ voice: 'hero-anna', text: 'Глава первая. Рассвет.' });
            expect(page.style).to.equal('book_style');
            // §6.5: the rebuilt prompt is the background of the style (the text is laid over)
            expect(page.image.prompt).to.equal(require('@animastor/vbook-runtime/pages').pageBackgroundPrompt('chapter_title', 'book_style', 'center'));
            expect(page.source_start).to.equal(old.source_start);
            expect(bumps[0][0]).to.include({ chapter_id: '_pages', scene_id: old.page_id });
            // overlay: a new heading is a new text over the same background — only the voice is dirty
            expect(bumps[0][0].dirty_layers).to.have.members(['audio']);
        });

        it('404 for an unknown chapter; a chapter without a title page gets a new one', async () => {
            expect((await req('POST', `/api/v1/book/${bookId}/chapters/ch-ffffffff/title-page/rebuild`)).status).to.equal(404);
            const b = book.loadBook(bookId);
            b.chapters[3].title_page = null;
            book.saveBookBundle(b, null);
            const r = await req('POST', `/api/v1/book/${bookId}/chapters/${b.chapters[3].chapter_id}/title-page/rebuild`);
            expect(r.status).to.equal(200);
            expect(r.body.created).to.equal(true);
            expect(r.body.page).to.include({ kind: 'chapter_title' });
            expect(r.body.page.page_id).to.match(/^pg-[a-f0-9]{8}$/);
        });
    });
});
