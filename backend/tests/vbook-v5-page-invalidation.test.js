// ======================================================
// VBook 5 step 3 — invalidation of pages (VBOOK_FORMAT_V5 §6.4)
// ======================================================
// Function level (the PATCH routes of pages are step 4):
//   page-dirty: text / style / image.prompt → image; audio.text / audio.voice → audio;
//   book-diff.computeBookDiff: dirty entries '_pages' / page_id;
//   orchestration v2 hashes agree: the page picture hash moves with text /
//   style / image.prompt and not with the narration; the page audio hash moves
//   with audio.text / voice and not with the picture fields.

'use strict';

require('./vbook-test-bindings.cjs');
const { expect } = require('chai');
const fs = require('fs');
const os = require('os');
const path = require('path');

const config = require('../src/config/runtime-config');
const book = require('../src/book');
const lazyBook = require('../src/book/lazy-book');
const pageDirty = require('../src/services/page-dirty.cjs');
const genTargets = require('../src/orchestration-v2/gen-targets');
const { createAudioPorts } = require('../src/orchestration-v2/audio-ports');
const { createImagePorts } = require('../src/orchestration-v2/image-ports');
const { createV5Book } = require('./helpers/vbook-v5-fixture');

const clone = (o) => JSON.parse(JSON.stringify(o));
const page = () => ({
    page_id: 'pg-1a2b3c4d', kind: 'chapter_title', text: 'ГЛАВА III', style: 'soviet_book_page',
    audio: { voice: 'narrator', text: 'Глава III.' }, image: { prompt: 'title page typography, soviet book style' }, hold_seconds: null,
});

describe('VBook 5 step 3 — page invalidation', () => {
    describe('page-dirty rule', () => {
        const PROBES = [
            ['text', (p) => { p.text = 'ГЛАВА IV'; }, ['image']],
            ['style', (p) => { p.style = 'book_style'; }, ['image']],
            ['image.prompt', (p) => { p.image.prompt = 'other'; }, ['image']],
            ['audio.text', (p) => { p.audio.text = 'Глава четвёртая.'; }, ['audio']],
            ['audio.voice', (p) => { p.audio.voice = 'hero-anna'; }, ['audio']],
            ['audio removed', (p) => { p.audio = null; }, ['audio']],
            ['hold_seconds only', (p) => { p.hold_seconds = 3; }, []],
            ['text + audio.text', (p) => { p.text = 'X'; p.audio.text = 'Икс.'; }, ['image', 'audio']],
        ];
        for (const [name, mutate, layers] of PROBES) {
            it(`${name} → ${layers.join(' + ') || 'nothing'}`, () => {
                const b = page();
                mutate(b);
                expect(pageDirty.computePageDirtyLayers(page(), b).dirtyLayers).to.deep.equal(layers);
            });
        }
    });

    describe('book level', () => {
        let sandbox, prevBooks, prevOutput, bookId, loaded;
        before(() => {
            const wf = require('animastor-comfyui-workflow-connector').workflowLoader;
            wf.configure({ workflowsDir: path.join(__dirname, '../ai/workflows'), connectorsDir: path.join(__dirname, '../ai/connectors') });
            wf.loadWorkflows();
            sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'v5-inval-'));
            prevBooks = config.BOOKS_DIR;
            prevOutput = config.OUTPUT_DIR;
            config.BOOKS_DIR = sandbox;
            bookId = createV5Book(lazyBook);
            loaded = book.loadBook(bookId);
        });
        after(() => {
            config.BOOKS_DIR = prevBooks;
            config.OUTPUT_DIR = prevOutput;
            fs.rmSync(sandbox, { recursive: true, force: true });
        });

        const chapterTitle = (b) => b.chapters[2].title_page;

        it('computeBookDiff: a page edit is a dirty entry _pages / page_id with its layers', () => {
            const bookDiff = require('../src/services/book-diff.cjs')(null, config, { book, utils: { log: () => {}, collectScenes: book.collectScenes } });
            const next = clone(loaded);
            chapterTitle(next).style = 'book_style';
            next.book.cover.audio.text = 'Другая обложка.';
            const r = bookDiff.computeBookDiff(loaded, next);
            const pages = r.dirty_scenes.filter((d) => d.chapter_id === '_pages');
            expect(pages).to.have.length(2);
            expect(pages.find((d) => d.scene_id === chapterTitle(next).page_id)).to.include({ reason: 'changed' }).and.have.property('dirty_layers').that.deep.equals(['image']);
            expect(pages.find((d) => d.scene_id === next.book.cover.page_id).dirty_layers).to.deep.equal(['audio']);
            expect(r.dirty_scenes.filter((d) => d.chapter_id !== '_pages')).to.deep.equal([]);
            expect(r.changes.pages).to.equal(2);
        });

        it('computeBookDiff: a removed page → removed (image + audio)', () => {
            const bookDiff = require('../src/services/book-diff.cjs')(null, config, { book, utils: { log: () => {}, collectScenes: book.collectScenes } });
            const next = clone(loaded);
            const id = next.book.structure.parts[0].epigraph_page.page_id;
            next.book.structure.parts[0].epigraph_page = null;
            const d = bookDiff.computeBookDiff(loaded, next).dirty_scenes.find((x) => x.scene_id === id);
            expect(d).to.deep.include({ chapter_id: '_pages', reason: 'removed', dirty_layers: ['image', 'audio'] });
        });

        it('v2 hashes agree with the rule (picture: text/style/prompt; audio: audio.text/voice)', async () => {
            const voiceRefs = {
                requireReferences() {},
                referenceInput: (_b, id) => ({ name: `vref_${id}.wav`, path: `/x/${id}.wav`, sha256: '0'.repeat(64), bytes: 1, ref_text: 'r' }),
            };
            let current = loaded;
            const facade = { ...book, loadBook: () => current };
            const audio = createAudioPorts({ deps: { book: facade, voiceRefs }, log: () => {} });
            const image = createImagePorts({ deps: { book: facade }, log: () => {} });
            const id = chapterTitle(loaded).page_id;
            const hashes = async (b) => {
                current = b;
                const a = (await audio.planUnits({ bookId }, { level: 'scenes', scene_ids: [id] }, 'audio'))[0];
                const i = (await image.planUnits({ bookId }, { level: 'scenes', scene_ids: [id] }, 'image'))[0];
                return { audio: a.scene_hash, image: i.input.part_hash };
            };
            const base = await hashes(loaded);
            const edit = async (mutate) => { const b = clone(loaded); mutate(chapterTitle(b)); return hashes(b); };
            const style = await edit((p) => { p.style = 'book_style'; });            // the stored prompt left as it was
            expect(style.image).to.not.equal(base.image);
            expect(style.audio).to.equal(base.audio);
            const prompt = await edit((p) => { p.image.prompt = 'a different page prompt'; });
            expect(prompt.image).to.not.equal(base.image);
            expect(prompt.audio).to.equal(base.audio);
            const narration = await edit((p) => { p.audio.text = 'Глава первая, утро.'; });
            expect(narration.audio).to.not.equal(base.audio);
            expect(narration.image).to.equal(base.image);
            const voice = await edit((p) => { p.audio.voice = 'hero-anna'; });
            expect(voice.audio).to.not.equal(base.audio);
            expect(voice.image).to.equal(base.image);
            const hold = await edit((p) => { p.hold_seconds = 2; });
            expect(hold).to.deep.equal(base);
            expect(genTargets.PAGES_CHAPTER).to.equal('_pages');
        });
    });
});
