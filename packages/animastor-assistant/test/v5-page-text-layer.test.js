'use strict';
// 0.8.0 (VBOOK_FORMAT_V5 §6.5, page text by overlay): the assistant edits the text
// layer of a page (font, weight, italic, zone, align, color, effect) and its
// text_rendering; a text edit keeps the prompt, a style / zone edit rebuilds an
// auto (background) prompt, a person's prompt stays.
const { expect } = require('chai');
const pages = require('../../animastor-vbook-runtime/src/pages.cjs');
const { createChatEngine } = require('../src/index.cjs');

const cover = () => ({ ...pages.makePage({ kind: 'cover', text: 'Дорога\n\nИван Петров', audioText: 'Дорога.', style: 'soviet_book_page' }), page_id: 'pg-0000c0de' });
const book = (pg) => ({ format: 'vbook', version: 5, book: { title: 'Дорога', language: 'ru', cover: pg, structure: { parts: [] } }, chapters: [], heroes: [] });
const engine = createChatEngine({}, { validateBundleObject: () => ({ valid: true, errors: [] }), aiProfile: null, pages });
const bare = createChatEngine({}, { validateBundleObject: () => ({ valid: true, errors: [] }), aiProfile: null });
const apply = (b, patches, e = engine) => e.applyPatches(b, patches);

describe('V5 §6.5: the assistant edits the text layer of a page', () => {
    it('makePage gives pages their text layer (zone top for a cover)', () => {
        const pg = cover();
        expect(pg.page_id).to.equal('pg-0000c0de');
        expect(pg.text_layer.zone).to.equal('top');
    });
    it('text_layer/<field> fields merge into one layer; a page without text_layer gets the whole layer', () => {
        const pg = cover(); delete pg.text_layer;
        const r = apply(book(pg), [
            { op: 'replace', path: '/pages/pg-0000c0de/text_layer/font', value: 'playfair' },
            { op: 'replace', path: '/pages/pg-0000c0de/text_layer/color', value: '#AA2200' },
            { op: 'replace', path: '/pages/pg-0000c0de/text_layer/effect', value: 'plate' },
        ]);
        expect(r.errors).to.deep.equal([]);
        expect(r.result.book.cover.text_layer).to.deep.equal({ ...pages.defaultTextLayer('cover', 'soviet_book_page'), font: 'playfair', color: '#aa2200', effect: 'plate' });
    });
    it('a bad value or a field outside the list is refused with the allowed values', () => {
        let r = apply(book(cover()), [{ op: 'replace', path: '/pages/pg-0000c0de/text_layer/font', value: 'comic-sans' }]);
        expect(r.errors.join('\n')).to.match(/font: one of pt-serif/);
        r = apply(book(cover()), [{ op: 'replace', path: '/pages/pg-0000c0de/text_layer/size', value: 0.1 }]);
        expect(r.errors.join('\n')).to.match(/editable page fields are/);
        r = apply(book(cover()), [{ op: 'replace', path: '/pages/pg-0000c0de/text_rendering', value: 'model_strict' }]);
        expect(r.errors.join('\n')).to.match(/text_rendering is null or one of overlay, model/);
    });
    it('text_rendering: null / overlay / model', () => {
        const r = apply(book(cover()), [{ op: 'replace', path: '/pages/pg-0000c0de/text_rendering', value: 'model' }]);
        expect(r.errors).to.deep.equal([]);
        expect(r.result.book.cover.text_rendering).to.equal('model');
    });
    it('a text edit keeps the background prompt', () => {
        const pg = cover();
        const r = apply(book(pg), [{ op: 'replace', path: '/pages/pg-0000c0de/text', value: 'Путь' }]);
        expect(r.errors).to.deep.equal([]);
        expect(r.result.book.cover.image.prompt).to.equal(pg.image.prompt);
    });
    it('a zone edit rebuilds an auto prompt with the empty area of the new zone', () => {
        const r = apply(book(cover()), [{ op: 'replace', path: '/pages/pg-0000c0de/text_layer/zone', value: 'bottom' }]);
        expect(r.errors).to.deep.equal([]);
        expect(r.result.book.cover.text_layer.zone).to.equal('bottom');
        expect(r.result.book.cover.image.prompt).to.equal(pages.pageBackgroundPrompt('cover', 'soviet_book_page', 'bottom'));
    });
    it('a style edit rebuilds an auto prompt; a person\'s prompt stays', () => {
        let r = apply(book(cover()), [{ op: 'replace', path: '/pages/pg-0000c0de/style', value: 'typography_only' }]);
        expect(r.result.book.cover.image.prompt).to.equal(pages.pageBackgroundPrompt('cover', 'typography_only', 'top'));
        const own = cover(); own.image.prompt = 'a foggy road at dawn, empty sky';
        r = apply(book(own), [{ op: 'replace', path: '/pages/pg-0000c0de/text_layer/zone', value: 'bottom' }]);
        expect(r.result.book.cover.image.prompt).to.equal('a foggy road at dawn, empty sky');
    });
    it('text_layer = null resets to the defaults of the kind', () => {
        const pg = cover(); pg.text_layer = { ...pg.text_layer, font: 'ruslan', zone: 'center' };
        const r = apply(book(pg), [{ op: 'replace', path: '/pages/pg-0000c0de/text_layer', value: null }]);
        expect(r.errors).to.deep.equal([]);
        expect(r.result.book.cover.text_layer).to.deep.equal(pages.defaultTextLayer('cover', 'soviet_book_page'));
    });
    it('the rules tell the model the fields and that the prompt is a background', () => {
        const p = engine.buildChatSystemPrompt({ mode: 'edit', topic: 'book', lang: 'ru' });
        expect(p).to.include('text_layer/font');
        expect(p).to.include('BACKGROUND');
    });
    it('without the injected pages helpers a text layer edit is refused', () => {
        const r = apply(book(cover()), [{ op: 'replace', path: '/pages/pg-0000c0de/text_layer/font', value: 'lora' }], bare);
        expect(r.errors.join('\n')).to.match(/not available on this server/);
    });
});
