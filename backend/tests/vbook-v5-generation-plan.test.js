// ======================================================
// VBook 5 step 3 — pages as generation targets (VBOOK_FORMAT_V5 §6.1)
// ======================================================
// Real: the runtime book (lazy-book, the step-2 fixture: cover, prologue,
// preface, two parts — the first with a title and an epigraph — chapters, an
// epilogue), gen-targets, the audio / image / video ports' planUnits with the
// real segments / prompt-builder / workflow templates, the generate route's
// scope expansion. Faked: voice references (no WAV on disk) — no GPU, no LLM,
// no PG.

'use strict';

require('./vbook-test-bindings.cjs');
const { expect } = require('chai');
const fs = require('fs');
const os = require('os');
const path = require('path');

const config = require('../src/config/runtime-config');
const book = require('../src/book');
const lazyBook = require('../src/book/lazy-book');
const genTargets = require('../src/orchestration-v2/gen-targets');
const { createAudioPorts, inScope } = require('../src/orchestration-v2/audio-ports');
const { createImagePorts } = require('../src/orchestration-v2/image-ports');
const { createV2Routes } = require('../src/orchestration-v2/routes');
const artifactNaming = require('@animastor/generation').artifactNaming;
const { createV5Book } = require('./helpers/vbook-v5-fixture');

const fakeVoiceRefs = {
    requireReferences() {},
    referenceInput: (_b, id) => ({ name: `vref_${id}.wav`, path: `/nonexistent/${id}.wav`, sha256: '0'.repeat(64), bytes: 1, ref_text: 'Опорная фраза.' }),
};
const quiet = () => {};

describe('VBook 5 step 3 — pages as generation targets', () => {
    let sandbox, prevBooks, bookId, loaded, entries;
    let audio, image;

    before(() => {
        const wf = require('animastor-comfyui-workflow-connector').workflowLoader;
        wf.configure({ workflowsDir: path.join(__dirname, '../ai/workflows'), connectorsDir: path.join(__dirname, '../ai/connectors') });
        wf.loadWorkflows();
        sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'v5-plan-'));
        prevBooks = config.BOOKS_DIR;
        config.BOOKS_DIR = sandbox;
        bookId = createV5Book(lazyBook);
        loaded = book.loadBook(bookId);
        entries = genTargets.genEntries(book, loaded);
        audio = createAudioPorts({ deps: { book, voiceRefs: fakeVoiceRefs }, log: quiet });
        image = createImagePorts({ deps: { book }, log: quiet });
    });
    after(() => {
        config.BOOKS_DIR = prevBooks;
        fs.rmSync(sandbox, { recursive: true, force: true });
    });

    const pages = () => entries.filter((e) => e.runtime_type === 'page');
    const chapters = () => loaded.chapters.map((c) => c.chapter_id);
    const pageOf = (kind, ownerIdx) => pages().find((p) => p.page_kind === kind && (ownerIdx === undefined || p.owner_chapter_id === chapters()[ownerIdx]));

    describe('gen-targets: playback order', () => {
        it('cover → prologue title → scenes … part title → epigraph → chapter title → scenes', () => {
            const kinds = entries.map((e) => (e.runtime_type === 'page' ? e.page_kind : 'scene'));
            expect(kinds).to.deep.equal([
                'cover',
                'chapter_title', 'scene', 'scene',                               // Пролог
                'chapter_title', 'scene', 'scene',                               // Предисловие
                'part_title', 'epigraph', 'chapter_title', 'scene', 'scene',     // Часть первая, Глава первая
                'chapter_title', 'scene', 'scene',                               // Глава вторая
                'part_title', 'chapter_title', 'scene', 'scene',                 // Часть вторая, Глава первая
                'chapter_title', 'scene', 'scene',                               // Эпилог
            ]);
        });

        it('a page is the pair _pages / page_id; page ids never collide with scene ids', () => {
            for (const p of pages()) {
                expect(p.chapter_id).to.equal('_pages');
                expect(p.scene_id).to.match(/^pg-[0-9a-f]{8}$/);
            }
            const ids = entries.map((e) => e.scene_id);
            expect(new Set(ids).size).to.equal(ids.length);
            expect(entries.filter((e) => e.runtime_type !== 'page').every((s) => /^sc-/.test(s.scene_id))).to.equal(true);
        });

        it('owner chapter: chapter title → its chapter; part pages → first chapter of the part; cover → none', () => {
            expect(pageOf('cover').owner_chapter_id).to.equal(null);
            expect(pageOf('part_title', 2)).to.exist;
            expect(pageOf('epigraph', 2)).to.exist;
            expect(pageOf('part_title', 4)).to.exist;
            for (let i = 0; i < 6; i++) expect(pageOf('chapter_title', i), `chapter ${i}`).to.exist;
        });

        it('a facade without the runtime order keeps every scene (fake test books)', () => {
            const fake = { manifest: { book_id: 'b' }, chapters: [{ chapter_id: 'ch-1', scenes: [{ scene_id: 'sc-1' }, { scene_id: 'sc-2' }] }] };
            const facade = { collectScenes: () => [{ chapter_id: 'ch-1', scene_id: 'sc-1' }, { chapter_id: 'ch-1', scene_id: 'sc-2' }] };
            expect(genTargets.genEntries(facade, fake).map((e) => e.scene_id)).to.deep.equal(['sc-1', 'sc-2']);
        });
    });

    describe('inScope: chapter scope takes the pages of its owner chapter', () => {
        it('first chapter of a part → its title page + the part title + the epigraph', () => {
            const ch = chapters()[2];
            const kinds = pages().filter((p) => inScope({ level: 'chapter', chapter_id: ch }, p)).map((p) => p.page_kind);
            expect(kinds).to.deep.equal(['part_title', 'epigraph', 'chapter_title']);
        });
        it('a chapter not first in its part → its title page only', () => {
            const ch = chapters()[3];
            expect(pages().filter((p) => inScope({ level: 'chapter', chapter_id: ch }, p)).map((p) => p.page_kind)).to.deep.equal(['chapter_title']);
        });
        it('the cover is in the book scope only', () => {
            const cover = pageOf('cover');
            expect(inScope({ level: 'book' }, cover)).to.equal(true);
            for (const ch of chapters()) expect(inScope({ level: 'chapter', chapter_id: ch }, cover)).to.equal(false);
        });
        it('a scenes scope finds a page by its id (chapter_id not needed)', () => {
            const cover = pageOf('cover');
            expect(inScope({ level: 'scenes', scene_ids: [cover.scene_id] }, cover)).to.equal(true);
        });
    });

    describe('planUnits — the «книга» command', () => {
        let audioUnits, imageUnits;
        before(async () => {
            audioUnits = await audio.planUnits({ bookId }, { level: 'book' }, 'audio');
            imageUnits = await image.planUnits({ bookId }, { level: 'book' }, 'image');
        });

        it('audio: every page with audio → audio_chunk(s) under _pages, in the narrator voice', () => {
            const pageJobs = audioUnits.filter((u) => u.chapter_id === '_pages');
            const withAudio = pages().filter((p) => p.page.audio);
            expect(new Set(pageJobs.map((u) => u.scene_id))).to.deep.equal(new Set(withAudio.map((p) => p.scene_id)));
            const byId = new Map(pages().map((p) => [p.scene_id, p.page]));
            for (const u of pageJobs) {
                expect(u.kind).to.equal('audio_chunk');
                expect(u.unit_key).to.match(/^\d{4}$/);
                expect(u.input.scene_type).to.equal('page');
                expect(u.input.input_files.map((f) => f.name)).to.deep.equal(['vref_narrator.wav']);
                // short page narration (< 40 characters) is padded, as a scene
                expect(u.input.part_meta.padded).to.equal(byId.get(u.scene_id).audio.text.length < 40);
            }
            const cover = pageJobs.find((u) => u.scene_id === pageOf('cover').scene_id);
            expect(cover.input.workflow_json.replace(/ +/g, ' ')).to.include('Иван Петров. «Повесть о дальней дороге».');
            const part = pageJobs.find((u) => u.scene_id === pageOf('part_title', 2).scene_id);
            expect(part.input.workflow_json.replace(/ +/g, ' ')).to.include('Часть первая. Дорога.');
            expect(part.input.workflow_json).to.not.include('ЧАСТЬ ПЕРВАЯ');
        });

        it('audio: jobs follow the playback order (cover first)', () => {
            const order = [];
            for (const u of audioUnits) if (!order.includes(u.scene_id)) order.push(u.scene_id);
            expect(order[0]).to.equal(pageOf('cover').scene_id);
            const playback = entries.map((e) => e.scene_id).filter((id) => order.includes(id));
            expect(order).to.deep.equal(playback);
        });

        it('a page without audio gets no audio job', async () => {
            const json = JSON.parse(fs.readFileSync(path.join(sandbox, bookId, 'book.json'), 'utf8'));
            const saved = json.cover.audio;
            json.cover.audio = null;
            fs.writeFileSync(path.join(sandbox, bookId, 'book.json'), JSON.stringify(json));
            try {
                const units = await audio.planUnits({ bookId }, { level: 'book' }, 'audio');
                expect(units.some((u) => u.scene_id === json.cover.page_id)).to.equal(false);
                const scope = audio.scopeScenes({ bookId }, { level: 'book' }, 'audio');
                expect(scope.some((s) => s.scene_id === json.cover.page_id)).to.equal(false);
            } finally {
                json.cover.audio = saved;
                fs.writeFileSync(path.join(sandbox, bookId, 'book.json'), JSON.stringify(json));
            }
        });

        it('image: ONE iu_image per page, unit_key «page», file {book}__pages_{page_id}_page.png', () => {
            const pageJobs = imageUnits.filter((u) => u.chapter_id === '_pages');
            expect(pageJobs.map((u) => u.scene_id)).to.deep.equal(pages().map((p) => p.scene_id));
            for (const u of pageJobs) {
                expect(u.kind).to.equal('iu_image');
                expect(u.unit_key).to.equal('page');
                expect(u.input.part_meta).to.deep.equal({ unit_index: 0, unit_count: 1 });
                const file = path.basename(image.artifactPath({ ...u, book_id: bookId }));
                expect(file).to.equal(`${bookId}__pages_${u.scene_id}_page.png`);
                expect(file).to.equal(artifactNaming.sceneImageName(bookId, '_pages', u.scene_id, 'page'));
            }
            const epi = pageJobs.find((u) => u.scene_id === pageOf('epigraph', 2).scene_id);
            // §6.5 overlay (the default): the model draws the background — no text, a letters negative
            expect(epi.input.workflow_json).to.not.include('text on the page');
            expect(epi.input.workflow_json).to.not.include('Пословица');
            expect(epi.input.workflow_json).to.include('no text, no letters');
            expect(epi.input.workflow_json).to.include('typography, caption, title, watermark');
        });

        it('scenes keep their image units (one per IU)', () => {
            const sceneJobs = imageUnits.filter((u) => u.chapter_id !== '_pages');
            expect(sceneJobs.length).to.equal(entries.filter((e) => e.runtime_type !== 'page').length);
            expect(sceneJobs.every((u) => /^iu-/.test(u.unit_key))).to.equal(true);
        });
    });

    describe('planUnits — the «глава» command', () => {
        it('first chapter of a part: scenes + chapter title + part title + epigraph', async () => {
            const ch = chapters()[2];
            const units = await image.planUnits({ bookId }, { level: 'chapter', chapter_id: ch }, 'image');
            const pageIds = units.filter((u) => u.chapter_id === '_pages').map((u) => u.scene_id);
            expect(pageIds).to.deep.equal([pageOf('part_title', 2), pageOf('epigraph', 2), pageOf('chapter_title', 2)].map((p) => p.scene_id));
            expect(units.filter((u) => u.chapter_id === ch)).to.have.length(2);
            const a = await audio.planUnits({ bookId }, { level: 'chapter', chapter_id: ch }, 'audio');
            expect([...new Set(a.filter((u) => u.chapter_id === '_pages').map((u) => u.scene_id))]).to.deep.equal(pageIds);
        });
        it('a chapter not first in its part: its title page only', async () => {
            const ch = chapters()[3];
            const units = await image.planUnits({ bookId }, { level: 'chapter', chapter_id: ch }, 'image');
            expect(units.filter((u) => u.chapter_id === '_pages').map((u) => u.scene_id)).to.deep.equal([pageOf('chapter_title', 3).scene_id]);
        });
    });

    describe('from_current_scene — playback order, pages included', () => {
        const routes = () => createV2Routes({ host: {}, config: {}, book, log: quiet });

        it('from a scene of chapter 2: the rest of the book, the following pages included', () => {
            const firstScene = entries.find((e) => e.chapter_id === chapters()[2]);
            const r = routes()._generateScope(bookId, { level: 'from_current_scene', chapter_id: firstScene.chapter_id, scene_id: firstScene.scene_id });
            expect(r.scope.level).to.equal('scenes');
            const idx = entries.indexOf(firstScene);
            expect(r.scope.scene_ids).to.deep.equal(entries.slice(idx).map((e) => e.scene_id));
            expect(r.scope.scene_ids).to.include(pageOf('part_title', 4).scene_id);
            expect(r.scope.scene_ids).to.not.include(pageOf('chapter_title', 2).scene_id);
        });

        it('from a page (_pages / page_id): that page and everything after it', async () => {
            const part = pageOf('part_title', 2);
            const r = routes()._generateScope(bookId, { level: 'from_current_scene', chapter_id: '_pages', scene_id: part.scene_id });
            expect(r.scope.scene_ids[0]).to.equal(part.scene_id);
            expect(r.scope.scene_ids).to.include(pageOf('epigraph', 2).scene_id);
            const units = await image.planUnits({ bookId }, r.scope, 'image');
            expect(units.filter((u) => u.chapter_id === '_pages').map((u) => u.scene_id)[0]).to.equal(part.scene_id);
            expect(units.some((u) => u.scene_id === pageOf('cover').scene_id)).to.equal(false);
        });
    });

    describe('video: pages are not planned', () => {
        it('video-ports walk collectScenes (no _pages pair)', () => {
            const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'orchestration-v2', 'video-ports.js'), 'utf8');
            expect(src).to.not.match(/gen-targets|genEntries/);
            expect(book.collectScenes(loaded).some((s) => s.chapter_id === '_pages')).to.equal(false);
        });
    });
});
