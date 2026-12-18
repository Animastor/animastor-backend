// ======================================================
// VBook 5 step 4 — assistant: position captions and computed fields
// ======================================================
// VBOOK_FORMAT_V5 §5: the assistant names the position with the server
// labels (chapter display label, «Сцена N», page captions); a position may be
// a page (_pages / page_id). playback_order and display_label are computed —
// an edit patch cannot write them.

'use strict';

require('./vbook-test-bindings.cjs');
const { expect } = require('chai');
const fs = require('fs');
const os = require('os');
const path = require('path');

const config = require('../src/config/runtime-config');
const book = require('../src/book');
const lazyBook = require('../src/book/lazy-book');
const createChatEngine = require('@animastor/assistant').createChatEngine || require('@animastor/assistant/src/chat-engine.cjs');
const { createV5Book } = require('./helpers/vbook-v5-fixture');

describe('VBook 5 step 4 — assistant position and computed fields', () => {
    let sandbox, prevBooks, loaded, engine;
    before(() => {
        sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'v5-assistant-'));
        prevBooks = config.BOOKS_DIR;
        config.BOOKS_DIR = sandbox;
        loaded = book.loadBook(createV5Book(lazyBook));
        engine = createChatEngine(config, {
            validateBundleObject: () => ({ ok: true, errors: [] }),
            chapterLabels: require('@animastor/vbook-runtime/labels').chapterLabels,
            collectPlaybackOrder: book.collectPlaybackOrder,
            pagePrompt: require('@animastor/vbook-runtime/pages').pagePrompt,
        });
    });
    after(() => {
        config.BOOKS_DIR = prevBooks;
        fs.rmSync(sandbox, { recursive: true, force: true });
    });

    const position = (chapterId, sceneId) => {
        const prompt = engine.buildChatSystemPrompt({ mode: 'conversation', topic: 'book', lang: 'ru', bookData: loaded, chapterId, sceneId });
        const m = prompt.match(/Current position: ([^\n]*)/);
        return m ? m[1] : null;
    };

    it('a scene: chapter display label / «Сцена N» (— scene_title)', () => {
        const ch = loaded.chapters[2];
        const t = (sc) => (sc.scene_title ? ` — ${sc.scene_title}` : '');
        expect(position(ch.chapter_id, ch.scenes[1].scene_id)).to.equal(`ЧАСТЬ ПЕРВАЯ · Глава первая — Утро / Сцена 2${t(ch.scenes[1])}`);
        expect(position(null, ch.scenes[0].scene_id)).to.equal(`ЧАСТЬ ПЕРВАЯ · Глава первая — Утро / Сцена 1${t(ch.scenes[0])}`);
    });

    it('a page: its owner chapter and its caption; the cover has no chapter', () => {
        const ch = loaded.chapters[3];
        expect(position('_pages', ch.title_page.page_id)).to.equal('Глава вторая / Титул: Глава вторая');
        expect(position('_pages', loaded.book.cover.page_id)).to.equal('Book / Обложка');
    });

    it('patches to playback_order / display_label are refused', () => {
        for (const p of ['/playback_order/0/label', '/chapters/0/display_label', '/book/cover/display_label']) {
            const r = engine.normalizeHeroPatches(loaded, [{ op: 'replace', path: p, value: 'x' }]);
            expect(r.errors, p).to.have.length(1);
            expect(r.errors[0]).to.match(/computed by the server/);
        }
    });

    describe('page patches /pages/<page_id>/<field> (§8)', () => {
        const apply = (patches) => engine.applyPatches(loaded, patches);

        it('a chapter title page: text → stored text, the prompt kept (§6.5: the text is laid over)', () => {
            const ch = 3;
            const id = loaded.chapters[ch].title_page.page_id;
            const r = apply([{ op: 'replace', path: `/pages/${id}/text`, value: 'Глава вторая\nПолдень' }]);
            expect(r.errors).to.deep.equal([]);
            const pg = r.result.chapters[ch].title_page;
            expect(pg.text).to.equal('Глава вторая\nПолдень');
            expect(pg.image.prompt).to.equal(loaded.chapters[ch].title_page.image.prompt);
            expect(loaded.chapters[ch].title_page.text, 'the input book is not mutated').to.not.equal(pg.text);
        });

        it('cover audio/text, part epigraph hold_seconds; an explicit prompt wins', () => {
            const cover = loaded.book.cover.page_id;
            const ep = loaded.book.structure.parts[0].epigraph_page.page_id;
            const r = apply([
                { op: 'replace', path: `/pages/${cover}/audio/text`, value: 'Иван Петров. Повесть.' },
                { op: 'replace', path: `/pages/${ep}/hold_seconds`, value: 7 },
                { op: 'replace', path: `/pages/${ep}/style`, value: 'book_style' },
                { op: 'replace', path: `/pages/${ep}/image/prompt`, value: 'свой' },
            ]);
            expect(r.errors).to.deep.equal([]);
            expect(r.result.book.cover.audio).to.deep.equal({ voice: loaded.book.cover.audio.voice, text: 'Иван Петров. Повесть.' });
            const page = r.result.book.structure.parts[0].epigraph_page;
            expect(page).to.include({ hold_seconds: 7, style: 'book_style' });
            expect(page.image.prompt).to.equal('свой');
        });

        it('audio null, then audio/text brings the narrator back', () => {
            const id = loaded.chapters[0].title_page.page_id;
            let r = apply([{ op: 'replace', path: `/pages/${id}/audio`, value: null }]);
            expect(r.errors).to.deep.equal([]);
            expect(r.result.chapters[0].title_page.audio).to.equal(null);
            r = engine.applyPatches(r.result, [{ op: 'replace', path: `/pages/${id}/audio/text`, value: 'Пролог.' }]);
            expect(r.errors).to.deep.equal([]);
            expect(r.result.chapters[0].title_page.audio).to.deep.equal({ voice: 'narrator', text: 'Пролог.' });
        });

        it('refused: unknown page, bad id, non-editable field, remove, audio object', () => {
            const id = loaded.chapters[0].title_page.page_id;
            for (const p of [
                { op: 'replace', path: '/pages/pg-ffffffff/text', value: 'x' },
                { op: 'replace', path: '/pages/0/text', value: 'x' },
                { op: 'replace', path: `/pages/${id}/kind`, value: 'cover' },
                { op: 'replace', path: `/pages/${id}/page_id`, value: 'pg-00000000' },
                { op: 'remove', path: `/pages/${id}/text` },
                { op: 'replace', path: `/pages/${id}/audio`, value: { text: 'x' } },
                { op: 'remove', path: `/pages/${id}` },
            ]) {
                const r = apply([p]);
                expect(r.errors, p.path).to.have.length(1);
            }
        });
    });
});
