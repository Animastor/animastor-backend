'use strict';
// 0.16.0 (VBOOK_FORMAT_V5 §6.5): PATCH page fields text_layer / text_rendering; the text never rebuilds the prompt.
const { expect } = require('chai');
const pages = require('@animastor/vbook-runtime/pages');
const { applyPageFields, PageFieldError } = require('../src/page-routes.cjs');

const page = () => pages.makePage({ kind: 'chapter_title', text: 'Глава 1', audioText: 'Глава первая.', style: 'soviet_book_page' });

describe('page fields: text_layer / text_rendering (0.16.0)', () => {
    it('text → the prompt kept', () => {
        const p = page(); const prompt = p.image.prompt;
        applyPageFields(p, { text: 'Глава 2' });
        expect(p.image.prompt).to.equal(prompt);
    });
    it('text_layer merges over the current layer; the zone rebuilds an auto prompt', () => {
        const p = page();
        applyPageFields(p, { text_layer: { font: 'lora' } });
        expect(p.text_layer).to.include({ font: 'lora', zone: 'center' });
        applyPageFields(p, { text_layer: { zone: 'top' } });
        expect(p.text_layer).to.include({ font: 'lora', zone: 'top' });
        expect(p.image.prompt).to.equal(pages.pageBackgroundPrompt('chapter_title', 'soviet_book_page', 'top'));
    });
    it('a person\'s prompt survives style and zone edits; text_layer null → defaults', () => {
        const p = page();
        applyPageFields(p, { 'image.prompt': 'my own background' });
        applyPageFields(p, { style: 'book_style', text_layer: { zone: 'bottom' } });
        expect(p.image.prompt).to.equal('my own background');
        applyPageFields(p, { text_layer: null });
        expect(p.text_layer).to.deep.equal(pages.defaultTextLayer('chapter_title', 'book_style'));
    });
    it('text_rendering null / overlay / model; bad values → PageFieldError with the field', () => {
        const p = page();
        applyPageFields(p, { text_rendering: 'model' });
        expect(p.text_rendering).to.equal('model');
        const err = (f) => { try { applyPageFields(page(), f); } catch (e) { return e; } return null; };
        expect(err({ text_rendering: 'model_strict' })).to.be.instanceOf(PageFieldError).and.include({ field: 'text_rendering' });
        expect(err({ text_layer: { font: 'comic' } })).to.include({ field: 'text_layer.font' });
        expect(err({ text_layer: { size: 0.5 } })).to.include({ field: 'text_layer.size' });
        expect(err({ text_layer: 'big' })).to.include({ field: 'text_layer' });
    });
});
