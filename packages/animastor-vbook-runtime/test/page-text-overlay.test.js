// VBook 5 §6.5 (18.12.2026): page text by overlay — text layer, background prompt, modes.
'use strict';

const { expect } = require('chai');
const pages = require('../src/pages.cjs');
const { validateBundleObject } = require('../src/bundle-validator.cjs');
const fs = require('fs');
const path = require('path');
const Ajv2020 = require('ajv/dist/2020');

const page = (o = {}) => ({ ...pages.makePage({ kind: 'chapter_title', text: 'Глава первая\nЗемля', audioText: 'Глава первая\nЗемля' }), ...o });

describe('page text by overlay (§6.5)', () => {
    describe('defaults of the text layer', () => {
        it('cover: top, bold, pt-serif for soviet_book_page', () => {
            expect(pages.defaultTextLayer('cover', 'soviet_book_page')).to.deep.equal({
                font: 'pt-serif', weight: 'bold', italic: false, size: 'auto', zone: 'top', align: 'center', color: 'auto', effect: 'auto',
            });
        });
        it('epigraph: Cormorant Garamond Italic, right (owner 18.12)', () => {
            expect(pages.defaultTextLayer('epigraph', 'soviet_book_page')).to.include({ font: 'cormorant-garamond', italic: true, align: 'right', weight: 'regular' });
        });
        it('chapter and part titles: center; typography_only → pt-sans', () => {
            expect(pages.defaultTextLayer('chapter_title', 'soviet_book_page').zone).to.equal('center');
            expect(pages.defaultTextLayer('part_title', 'typography_only').font).to.equal('pt-sans');
        });
        it('makePage stores the text layer and text_rendering null', () => {
            const p = pages.makePage({ kind: 'epigraph', text: 'Не всё то золото', audioText: 'x' });
            expect(p.text_layer).to.deep.equal(pages.defaultTextLayer('epigraph', 'soviet_book_page'));
            expect(p.text_rendering).to.equal(null);
        });
    });

    describe('normalizeTextLayer / textLayerFieldError', () => {
        it('valid own values over the defaults, invalid ones fall back, colour lower-cased', () => {
            const l = pages.normalizeTextLayer({ font: 'lora', size: 0.5, color: '#AABBCC', zone: 'side', italic: true }, 'chapter_title', 'soviet_book_page');
            expect(l).to.include({ font: 'lora', size: 'auto', color: '#aabbcc', zone: 'center', italic: true });
        });
        it('errors name the allowed values', () => {
            expect(pages.textLayerFieldError('font', 'comic')).to.match(/font: one of pt-serif/);
            expect(pages.textLayerFieldError('size', 0.3)).to.match(/size/);
            expect(pages.textLayerFieldError('size', 0.08)).to.equal(null);
            expect(pages.textLayerFieldError('color', 'red')).to.match(/#rrggbb/);
            expect(pages.textLayerFieldError('italic', 'yes')).to.match(/true or false/);
            expect(pages.textLayerFieldError('shadow', 1)).to.match(/unknown text_layer field/);
        });
    });

    describe('background prompt', () => {
        it('no «typography», the empty area of the zone and «no text, no letters» in the positive prompt', () => {
            for (const kind of pages.PAGE_KINDS) for (const zone of pages.TEXT_ZONES) for (const style of ['soviet_book_page', 'typography_only', 'book_style']) {
                const p = pages.pageBackgroundPrompt(kind, style, zone);
                expect(p, `${kind}/${zone}/${style}`).to.not.match(/typograph/i);
                expect(p).to.include('no text, no letters').and.to.match(/image quality:/);
                expect(p).to.match(/^[\x00-\x7F]*$/);
            }
            expect(pages.pageBackgroundPrompt('cover', 'soviet_book_page', 'bottom')).to.include('empty area for title in the lower third');
        });
        it('stripPageTextBlock cuts the trailing text block only', () => {
            expect(pages.stripPageTextBlock('a, b. text on the page: "Глава\nЗемля"')).to.equal('a, b');
            expect(pages.stripPageTextBlock('a sign "Аптека", b')).to.equal('a sign "Аптека", b');
        });
    });

    describe('pagePromptFor', () => {
        it('overlay: an auto prompt (v5 typography, old text) → the background; the text never enters', () => {
            const legacy = page({ image: { prompt: pages.pagePrompt('chapter_title', 'Глава первая\nЗемля', 'soviet_book_page') } });
            const a = pages.pagePromptFor(legacy, 'overlay');
            expect(a).to.equal(pages.pageBackgroundPrompt('chapter_title', 'soviet_book_page', 'center'));
            expect(pages.pagePromptFor({ ...legacy, text: 'Другой текст' }, 'overlay')).to.equal(a);
        });
        it('overlay: a person\'s prompt keeps its words, loses the text block, gains the empty-area clause', () => {
            const p = page({ image: { prompt: 'old map of Moscow, sepia. text on the page: "Глава"' } });
            expect(pages.pagePromptFor(p, 'overlay')).to.equal('old map of Moscow, sepia, empty area for title in the center, no text, no letters');
            const q = page({ image: { prompt: 'old map, no text' } });
            expect(pages.pagePromptFor(q, 'overlay')).to.equal('old map, no text');
        });
        it('overlay: the zone changes the background prompt', () => {
            const p = page();
            expect(pages.pagePromptFor({ ...p, text_layer: { ...p.text_layer, zone: 'top' } }, 'overlay')).to.include('the upper third');
        });
        it('model: auto → the v5 typography prompt with the current text (unchanged since v5); own → current text block', () => {
            const p = page();
            expect(pages.pagePromptFor(p, 'model')).to.equal(pages.pagePrompt('chapter_title', 'Глава первая\nЗемля', 'soviet_book_page'));
            const own = page({ image: { prompt: 'parchment, image quality: high. text on the page: "старое"' } });
            expect(pages.pagePromptFor(own, 'model')).to.equal('parchment, image quality: high. text on the page: "Глава первая\nЗемля"');
        });
        it('isAutoPagePrompt / rebuiltPagePrompt', () => {
            const p = page();
            expect(pages.isAutoPagePrompt(p)).to.equal(true);
            expect(pages.rebuiltPagePrompt(p, { ...p, style: 'typography_only' })).to.equal(pages.pageBackgroundPrompt('chapter_title', 'typography_only', 'center'));
            const own = page({ image: { prompt: 'my own picture' } });
            expect(pages.isAutoPagePrompt(own)).to.equal(false);
            expect(pages.rebuiltPagePrompt(own, { ...own, style: 'x' })).to.equal(null);
        });
        it('pageTextMode: the page\'s choice, else the profile; model_strict reads as overlay', () => {
            expect(pages.pageTextMode({ text_rendering: 'model' }, 'overlay')).to.equal('model');
            expect(pages.pageTextMode({ text_rendering: null }, 'model')).to.equal('model');
            expect(pages.pageTextMode({}, 'model_strict')).to.equal('overlay');
            expect(pages.pageTextMode({}, undefined)).to.equal('overlay');
        });
    });

    describe('validator and schema', () => {
        const bookWith = (p) => ({ manifest: { vbook_version: 5 }, book: { book_id: 'b1', title: 'T', cover: p, structure: { chapters_order: [] } }, chapters: [] });
        it('a page with a valid text layer has no errors or warnings', () => {
            const r = validateBundleObject(bookWith(page({ kind: 'cover' })));
            const own = [...r.errors, ...(r.warnings || [])].filter((m) => /text_layer|text_rendering/.test(m));
            expect(own).to.deep.equal([]);
        });
        it('bad values are errors; an unknown font and an unknown field are warnings', () => {
            const r = validateBundleObject(bookWith(page({ text_rendering: 'ocr', text_layer: { zone: 'side', font: 'comic', glow: 1 } })));
            expect(r.errors.join('\n')).to.match(/text_rendering must be null/).and.to.match(/text_layer\.zone/);
            expect(r.warnings.join('\n')).to.match(/font "comic"/).and.to.match(/unknown text_layer field "glow"/);
        });
        it('the JSON schema accepts the made page and rejects a bad zone', () => {
            const schema = JSON.parse(fs.readFileSync(path.join(__dirname, '../schemas/vbook-page-5.schema.json'), 'utf8'));
            const v = new Ajv2020({ strict: false }).compile(schema);
            expect(v(page())).to.equal(true);
            expect(v(page({ text_layer: { zone: 'side' } }))).to.equal(false);
        });
    });

    describe('prompt-lang lint', () => {
        it('background prompts of every kind are English: the lint reports nothing', () => {
            const lint = require('../src/prompt-lang-lint.cjs');
            const book = { book: { cover: pages.buildCoverPage('Мастер и Маргарита', 'Михаил Булгаков', 'ru'), structure: { parts: [{ title_page: pages.makePage({ kind: 'part_title', text: 'Часть первая', audioText: 'x' }), epigraph_page: pages.makePage({ kind: 'epigraph', text: 'Эпиграф', audioText: 'x' }) }] } }, chapters: [{ title_page: page() }] };
            const fields = lint.collectPromptFields(book).filter((f) => f.field === 'page.prompt');
            expect(fields).to.have.lengthOf(4);
            expect(lint.notEnglish(fields)).to.deep.equal([]);
        });
    });
});

describe('patchTextLayer (0.14.0)', () => {
    const pages = require('../src/pages.cjs');
    const { expect } = require('chai');
    const pg = { kind: 'epigraph', style: 'soviet_book_page', text_layer: { zone: 'bottom' } };
    it('merges over the current layer, null → defaults, a bad field → error + field', () => {
        expect(pages.patchTextLayer(pg, { font: 'lora' }).layer).to.include({ font: 'lora', zone: 'bottom', italic: true, align: 'right' });
        expect(pages.patchTextLayer(pg, null).layer).to.deep.equal(pages.defaultTextLayer('epigraph', 'soviet_book_page'));
        expect(pages.patchTextLayer(pg, { weight: 'black' })).to.include({ field: 'weight' });
        expect(pages.patchTextLayer(pg, { shadow: 1 })).to.include({ field: 'shadow' });
        expect(pages.patchTextLayer(pg, [])).to.include({ field: null });
    });
});
