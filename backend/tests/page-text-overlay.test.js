// ======================================================
// Page text by overlay (VBOOK_FORMAT_V5 §6.5, 18.12.2026) — stages 3–4
// ======================================================
// page-dirty by mode; image-ports: the hash of an overlay page has no text and no
// text layer (but its zone); book-sync stale marking by the dirty layers (real
// test PG); page-composite cache; the cleanup of composites on page / book removal;
// the mode from the profile.

'use strict';

require('./vbook-test-bindings.cjs');
const { expect } = require('chai');
const fs = require('fs');
const os = require('os');
const path = require('path');
const sharp = require('sharp');

const config = require('../src/config/runtime-config');
const book = require('../src/book');
const lazyBook = require('../src/book/lazy-book');
const utils = require('../src/helpers/utils.cjs');
const pages = require('@animastor/vbook-runtime/pages');
const pageDirty = require('../src/services/page-dirty.cjs');
const pageTextMode = require('../src/image/page-text-mode');
const composite = require('../src/image/page-composite');
const { createImagePorts } = require('../src/orchestration-v2/image-ports');
const { removeBookArtifacts } = require('../src/services/book-artifacts.cjs');
const { createMockRedis } = require('./mocks/redis-mock');
const { createV5Book } = require('./helpers/vbook-v5-fixture');

const clone = (o) => JSON.parse(JSON.stringify(o));
const quiet = { ...utils, log: () => {} };
const legacyPage = () => ({
    page_id: 'pg-1a2b3c4d', kind: 'chapter_title', text: 'ГЛАВА III', style: 'soviet_book_page',
    audio: { voice: 'narrator', text: 'Глава III.' },
    image: { prompt: pages.pagePrompt('chapter_title', 'ГЛАВА III', 'soviet_book_page') }, hold_seconds: null,
});

describe('page text by overlay (§6.5)', () => {
    describe('the mode from the profiles', () => {
        it('both image profiles carry pages.text_rendering and background_negative', () => {
            for (const name of ['qwen-image', 'qwen-image-edit']) {
                const c = pageTextMode.pagesConfig(name);
                expect(c.text_rendering).to.deep.equal({ ru: 'overlay', en: 'model_strict', default: 'overlay' });
                expect(c.background_negative).to.match(/^text, letters, words, typography/);
            }
        });
        it('ru → overlay; en (model_strict) → overlay in this release; no language → overlay; page text_rendering wins', () => {
            expect(pageTextMode.profileMode('qwen-image', 'ru')).to.equal('overlay');
            expect(pageTextMode.profileSetting('qwen-image', 'en')).to.equal('model_strict');
            expect(pageTextMode.profileMode('qwen-image', 'en')).to.equal('overlay');
            expect(pageTextMode.profileMode('qwen-image', '')).to.equal('overlay');
            expect(pageTextMode.profileMode('no-such-profile', 'ru')).to.equal('overlay');
            expect(pageTextMode.modeOf({ text_rendering: 'model' }, 'ru', 'qwen-image')).to.equal('model');
            expect(pageTextMode.modeOf({ text_rendering: null }, 'ru', 'qwen-image')).to.equal('overlay');
        });
    });

    describe('page-dirty by mode', () => {
        const overlay = { modeOf: (p) => pages.pageTextMode(p, 'overlay') };
        const PROBES = [
            ['text', (p) => { p.text = 'ГЛАВА IV'; }, []],
            ['text_layer font / colour / effect', (p) => { p.text_layer = { font: 'lora', color: '#112233', effect: 'plate' }; }, []],
            ['text_layer zone', (p) => { p.text_layer = { zone: 'bottom' }; }, ['image']],
            ['style', (p) => { p.style = 'book_style'; }, ['image']],
            ['image.prompt', (p) => { p.image.prompt = 'a misty river'; }, ['image']],
            ['text_rendering model', (p) => { p.text_rendering = 'model'; }, ['image']],
            ['audio.text', (p) => { p.audio.text = 'Глава четвёртая.'; }, ['audio']],
            ['text + audio.text', (p) => { p.text = 'X'; p.audio.text = 'Икс.'; }, ['audio']],
        ];
        for (const [name, mutate, layers] of PROBES) {
            it(`overlay: ${name} → ${layers.join(' + ') || 'nothing'}`, () => {
                const b = legacyPage();
                mutate(b);
                expect(pageDirty.computePageDirtyLayers(legacyPage(), b, overlay).dirtyLayers).to.deep.equal(layers);
            });
        }
        it('model: text → image (the rule of before 18.12.2026); the font → nothing', () => {
            const a = { ...legacyPage(), text_rendering: 'model' };
            expect(pageDirty.computePageDirtyLayers(a, { ...a, text: 'ГЛАВА IV' }).dirtyLayers).to.deep.equal(['image']);
            expect(pageDirty.computePageDirtyLayers(a, { ...a, text_layer: { font: 'lora' } }, overlay).dirtyLayers).to.deep.equal([]);
        });
        it('book-diff: a page text edit in a ru book is no dirty entry at all', () => {
            const bookDiff = require('../src/services/book-diff.cjs')(null, config, { book, utils: { log: () => {}, collectScenes: book.collectScenes } });
            const b = { format: 'vbook', version: 5, book: { language: 'ru', cover: legacyPage(), structure: { parts: [] } }, chapters: [] };
            const next = clone(b); next.book.cover.text = 'Другая';
            expect(bookDiff.computeBookDiff(b, next).dirty_scenes.filter((d) => d.chapter_id === '_pages')).to.deep.equal([]);
        });
    });

    describe('image-ports: the hash of a page', () => {
        let sandbox, prevBooks, bookId, loaded;
        before(() => {
            const wf = require('animastor-comfyui-workflow-connector').workflowLoader;
            wf.configure({ workflowsDir: path.join(__dirname, '../ai/workflows'), connectorsDir: path.join(__dirname, '../ai/connectors') });
            wf.loadWorkflows();
            sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'v5-overlay-'));
            prevBooks = config.BOOKS_DIR;
            config.BOOKS_DIR = sandbox;
            bookId = createV5Book(lazyBook);
            loaded = book.loadBook(bookId);
        });
        after(() => { config.BOOKS_DIR = prevBooks; fs.rmSync(sandbox, { recursive: true, force: true }); });
        const titleOf = (b) => b.chapters[2].title_page;
        async function plan(mutate) {
            const b = clone(loaded);
            if (mutate) mutate(titleOf(b));
            const image = createImagePorts({ deps: { book: { ...book, loadBook: () => b } }, log: () => {} });
            return (await image.planUnits({ bookId }, { level: 'scenes', scene_ids: [titleOf(b).page_id] }, 'image'))[0];
        }
        it('overlay: text and the text layer (but its zone) keep the hash; zone, style, mode move it; no text in the job', async () => {
            const base = await plan();
            expect(base.text_mode, 'text_mode is not a job field').to.equal(undefined);
            expect(base.input.workflow_json).to.not.include(titleOf(loaded).text.split('\n')[0]);
            expect((await plan((p) => { p.text = 'Совсем другое'; })).input.part_hash).to.equal(base.input.part_hash);
            expect((await plan((p) => { p.text_layer = { ...p.text_layer, font: 'lora', color: '#ff0000', effect: 'plate' }; })).input.part_hash).to.equal(base.input.part_hash);
            expect((await plan((p) => { p.text_layer = { ...p.text_layer, zone: 'bottom' }; })).input.part_hash).to.not.equal(base.input.part_hash);
            expect((await plan((p) => { p.style = 'book_style'; })).input.part_hash).to.not.equal(base.input.part_hash);
            const model = await plan((p) => { p.text_rendering = 'model'; });
            expect(model.input.part_hash).to.not.equal(base.input.part_hash);
            expect(model.input.workflow_json).to.include('text on the page');
        });
        it('model: the text moves the hash (as before)', async () => {
            const a = await plan((p) => { p.text_rendering = 'model'; });
            const b = await plan((p) => { p.text_rendering = 'model'; p.text = 'Совсем другое'; });
            expect(a.input.part_hash).to.not.equal(b.input.part_hash);
        });
    });

    describe('book-sync: stale by the dirty layers (test PG)', function () {
        this.timeout(20000);
        const storage = require('../src/storage');
        const q = (sql, params) => storage.postgres.query(sql, params);
        const BOOK = 'test-page-overlay-sync';
        const PAGE = 'pg-0a0b0c0d';
        const SCENE = ['ch-00000001', 'sc-00000001'];
        let bookSync;
        before(async () => {
            await storage.postgres.initialize();
            bookSync = require('../src/services/book-sync');
        });
        beforeEach(async () => {
            for (const t of ['scene_assets', 'scenes']) await q(`DELETE FROM ${t} WHERE book_id = $1`, [BOOK]);
            for (const [ch, sc] of [['_pages', PAGE], SCENE]) {
                await q(`INSERT INTO scenes (book_id, chapter_id, scene_id, content_version, audio_config_version, dirty_unit_ids, updated_at)
                         VALUES ($1, $2, $3, 1, 1, '{}', 1)`, [BOOK, ch, sc]);
                for (const t of ['image', 'audio']) {
                    await q(`INSERT INTO scene_assets (book_id, chapter_id, scene_id, asset_type, build_id, status, updated_at)
                             VALUES ($1, $2, $3, $4, 'b1', 'ready', 1)`, [BOOK, ch, sc, t]);
                }
            }
        });
        after(async () => { for (const t of ['scene_assets', 'scenes']) await q(`DELETE FROM ${t} WHERE book_id = $1`, [BOOK]); });
        const status = async () => Object.fromEntries((await q(`SELECT scene_id, asset_type, status FROM scene_assets WHERE book_id = $1`, [BOOK]))
            .rows.map((r) => [`${r.scene_id}/${r.asset_type}`, r.status]));
        const bookOf = (cover, unitText) => ({
            format: 'vbook', version: 5, book: { title: 'T', language: 'ru', cover, structure: { parts: [] } },
            chapters: [{ chapter_id: SCENE[0], title: 'Ch', scenes: [{ scene_id: SCENE[1], type: 'narration', units: [{ id: 'iu-00000001', type: 'narration', text: unitText, audio: { text: unitText } }] }] }],
            heroes: [],
        });

        it('PATCH text of a page (overlay) does not touch scene_assets', async () => {
            const bookDiff = require('../src/services/book-diff.cjs')(null, config, { book, utils: quiet });
            const cover = { ...legacyPage(), page_id: PAGE, kind: 'cover' };
            const before = bookOf(cover, 'Текст.');
            const after = clone(before); after.book.cover.text = 'Новое название';
            const diff = bookDiff.computeBookDiff(before, after);
            await bookSync.reconcileFromDiff(BOOK, diff.dirty_scenes, after);
            expect(diff.dirty_scenes.filter((d) => d.chapter_id === '_pages')).to.deep.equal([]);
            expect(await status()).to.deep.equal({ [`${PAGE}/image`]: 'ready', [`${PAGE}/audio`]: 'ready', [`${SCENE[1]}/image`]: 'ready', [`${SCENE[1]}/audio`]: 'ready' });
        });

        it('an audio.text edit does not make the picture stale (only the audio rows)', async () => {
            const n = await bookSync.markSceneAssetsStale(BOOK, [`${SCENE[0]}::${SCENE[1]}`, `_pages::${PAGE}`],
                new Map([[`${SCENE[0]}::${SCENE[1]}`, ['audio']], [`_pages::${PAGE}`, ['audio']]]));
            expect(n).to.equal(2);
            expect(await status()).to.deep.equal({ [`${PAGE}/image`]: 'ready', [`${PAGE}/audio`]: 'stale', [`${SCENE[1]}/image`]: 'ready', [`${SCENE[1]}/audio`]: 'stale' });
        });

        it('an image-only edit leaves the audio ready, also when the image row is already stale', async () => {
            await q(`UPDATE scene_assets SET status = 'stale' WHERE book_id = $1 AND scene_id = $2 AND asset_type = 'image'`, [BOOK, PAGE]);
            await bookSync.markSceneAssetsStale(BOOK, [`_pages::${PAGE}`], new Map([[`_pages::${PAGE}`, ['image']]]));
            expect((await status())[`${PAGE}/audio`]).to.equal('ready');
        });

        it('layers unknown (a full sync) → every asset type, as before', async () => {
            await bookSync.markSceneAssetsStale(BOOK, [`_pages::${PAGE}`]);
            const s = await status();
            expect([s[`${PAGE}/image`], s[`${PAGE}/audio`]]).to.deep.equal(['stale', 'stale']);
            expect(bookSync.assetTypesOf(['image'])).to.include.members(['image', 'video', 'storyboard']).and.not.include('audio');
            expect(bookSync.assetTypesOf(['audio'])).to.include.members(['audio', 'video', 'subtitle']).and.not.include('image');
            expect(bookSync.assetTypesOf(['mystery'])).to.equal(null);
        });
    });

    describe('page-composite: the cache on disk, the cleanup', () => {
        let dir;
        const W = 384, H = 512;
        beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'page-composite-')); });
        afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
        const bg = async (name) => {
            const f = path.join(dir, name);
            fs.writeFileSync(f, await sharp({ create: { width: W, height: H, channels: 3, background: { r: 230, g: 225, b: 210 } } }).png().toBuffer());
            return f;
        };
        const page = (text) => ({ ...legacyPage(), text });

        it('ensure: drawn once, the same name on the next call; a new text → a new file, the old one removed', async () => {
            const b = await bg('bk__pages_pg-1a2b3c4d_page.png');
            const logs = [];
            const f1 = await composite.ensure({ background: b, backgroundVersion: 'v1', page: page('Глава 1'), log: (m) => logs.push(m) });
            expect(path.basename(f1)).to.match(/^bk__pages_pg-1a2b3c4d_page\.t[0-9a-f]{12}\.png$/);
            expect(composite.isComposite(path.basename(f1))).to.equal(true);
            expect(composite.isComposite('bk__pages_pg-1a2b3c4d_page.png')).to.equal(false);
            const m1 = fs.statSync(f1).mtimeMs;
            expect(await composite.ensure({ background: b, backgroundVersion: 'v1', page: page('Глава 1') })).to.equal(f1);
            expect(fs.statSync(f1).mtimeMs).to.equal(m1);
            const [a, c] = await Promise.all([1, 2].map(() => composite.ensure({ background: b, backgroundVersion: 'v1', page: page('Глава 2') })));
            expect(a).to.equal(c);
            expect(fs.existsSync(f1), 'the old composite is gone').to.equal(false);
            expect(fs.readdirSync(dir).sort()).to.deep.equal(['bk__pages_pg-1a2b3c4d_page.png', path.basename(a)].sort());
            expect((await sharp(a).metadata())).to.include({ width: W, height: H });
            expect(logs.join('\n')).to.match(/\[PAGE-TEXT\]/);
        });

        it('a new background version → a new composite name', () => {
            expect(composite.compositeName('x_page.png', 'v1', page('A'))).to.not.equal(composite.compositeName('x_page.png', 'v2', page('A')));
            expect(composite.compositeVersion('v1', page('A'))).to.not.equal(composite.compositeVersion('v1', page('B')));
        });

        it('page removal (entity-cleanup purgeScene) removes the composites of the page with its picture', async () => {
            const out = path.join(dir, 'output', 'b1');
            fs.mkdirSync(out, { recursive: true });
            const names = ['bk__pages_pg-1a2b3c4d_page.png', 'bk__pages_pg-1a2b3c4d_page.t0123456789ab.png', 'bk__pages_pg-1a2b3c4dX_page.t0123456789ab.png'];
            for (const n of names) fs.writeFileSync(path.join(out, n), 'x');
            const cleanup = require('../src/services/entity-cleanup.cjs')(createMockRedis(), { OUTPUT_DIR: path.join(dir, 'output') }, { utils: quiet, storage: {}, book });
            const r = await cleanup.purgeScene('bk', '_pages', 'pg-1a2b3c4d');
            expect(r.summary.files_deleted).to.equal(2);
            expect(fs.readdirSync(out)).to.deep.equal(['bk__pages_pg-1a2b3c4dX_page.t0123456789ab.png']);
        });

        it('book removal (book-artifacts) removes the composites with the other files of the book', () => {
            const books = path.join(dir, 'books'); const out = path.join(dir, 'output');
            for (const id of ['bk', 'other']) fs.mkdirSync(path.join(books, id), { recursive: true });
            fs.mkdirSync(path.join(out, 'shared'), { recursive: true });
            for (const n of ['bk__pages_pg-1a2b3c4d_page.t0123456789ab.png', 'bk__pages_pg-1a2b3c4d_page.png', 'other__pages_pg-1a2b3c4d_page.t0123456789ab.png']) {
                fs.writeFileSync(path.join(out, 'shared', n), 'x');
            }
            removeBookArtifacts({ outputDir: out, booksDir: books, bookId: 'bk', buildIds: ['shared'], sharedBuildIds: ['shared'] });
            expect(fs.readdirSync(path.join(out, 'shared'))).to.deep.equal(['other__pages_pg-1a2b3c4d_page.t0123456789ab.png']);
        });
    });
});
