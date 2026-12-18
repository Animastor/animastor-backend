// ======================================================
// VBook 5 — pages, real chapters and scenes (VBOOK_FORMAT_V5 §3–§5, решение 17)
// ======================================================
// Schema ↔ validator for pages; creation of a book with a cover, parts (title
// and epigraph pages), prologue / preface / epilogue / body; collectScenes /
// collectPages / collectPlaybackOrder; labels (ADR §5 and the bugs of the
// recon §C.2); export → import of a v5 book; refusal of a v4 archive.

'use strict';

const { expect } = require('chai');
const fs = require('fs');
const os = require('os');
const path = require('path');
const AdmZip = require('adm-zip');
const Ajv2020 = require('ajv/dist/2020');

const vbook = require('../src/index');
const lazyBook = require('../src/lazy-book');
const pages = require('../src/pages.cjs');
const labels = require('../src/labels.cjs');
const { validateBundleObject, validateBundleFile } = require('../src/bundle-validator.cjs');
const { configureBooksRoot, getBooksRoot, isBooksRootConfigured } = require('../src/books-root');

const SCHEMAS = path.join(__dirname, '..', 'schemas');
const readJson = (f) => JSON.parse(fs.readFileSync(path.join(SCHEMAS, f), 'utf8'));
const ajv = new Ajv2020({ allErrors: true, strict: false });
ajv.addSchema(readJson('character-1.schema.json'));
ajv.addSchema(readJson('vbook-page-5.schema.json'));
const bundleSchemaAccepts = ajv.compile(readJson('vbook-bundle-5.schema.json'));
const pageSchemaAccepts = ajv.compile({ $ref: 'https://animastor.dev/schemas/vbook-page-5.schema.json' });

// ── A book text with everything: title, author, prologue, preface, two parts
// (the first with a title line and an epigraph), chapters numbered anew in
// each part, an epilogue.
const P = 'Он шёл долго по пыльной дороге и думал о том, что будет завтра.';
const EPIGRAPH = 'Не всё то золото, что блестит.\n            Пословица';
const LINES = [
    'Повесть о дальней дороге', '', 'Иван Петров', '',
    'Пролог', '', P, '',
    'Предисловие', '', P, '',
    'ЧАСТЬ ПЕРВАЯ', 'ДОРОГА', '', EPIGRAPH, '',
    'Глава первая. Утро', '', P, '',
    'Глава вторая', '', P, '',
    'Часть вторая', '',
    'Глава первая. Вечер', '', P, '',
    'Эпилог', '', P,
];
const SOURCE = LINES.join('\n');
const at = (line) => SOURCE.indexOf(line);
const HEADERS = ['Пролог', 'Предисловие', 'Глава первая. Утро', 'Глава вторая', 'Глава первая. Вечер', 'Эпилог'];
let cursor = 0;
const SEGMENTS = HEADERS.map((h) => {
    const startOffset = SOURCE.indexOf(`\n${h}\n`, cursor) + 1;
    cursor = startOffset + h.length;
    return { startOffset };
});
SEGMENTS.forEach((s, i) => { s.endOffset = i + 1 < SEGMENTS.length ? SEGMENTS[i + 1].startOffset : SOURCE.length; });
const STRUCTURE = {
    title: 'Повесть о дальней дороге',
    author: 'Иван Петров',
    chapters: [
        { type: 'prologue', label: 'Пролог', number_text: null, title: null, header_line: 'Пролог' },
        { type: 'preface', label: 'Предисловие', number_text: null, title: null, header_line: 'Предисловие' },
        { type: 'chapter', label: 'Глава', number_text: 'первая', title: 'Утро', header_line: 'Глава первая. Утро' },
        { type: 'chapter', label: 'Глава', number_text: 'вторая', title: null, header_line: 'Глава вторая' },
        { type: 'chapter', label: 'Глава', number_text: 'первая', title: 'Вечер', header_line: 'Глава первая. Вечер' },
        { type: 'epilogue', label: 'Эпилог', number_text: null, title: null, header_line: 'Эпилог' },
    ],
    segments: SEGMENTS,
    parts: [
        {
            name: 'ЧАСТЬ ПЕРВАЯ', order: 1, label: 'ЧАСТЬ', number_text: 'ПЕРВАЯ', title: 'ДОРОГА', header_line: 'ЧАСТЬ ПЕРВАЯ',
            start_offset: at('ЧАСТЬ ПЕРВАЯ'), first_segment_index: 2,
            epigraph: { start_offset: at(EPIGRAPH), end_offset: at(EPIGRAPH) + EPIGRAPH.length },
        },
        {
            name: 'Часть вторая', order: 2, label: 'Часть', number_text: 'вторая', title: null, header_line: 'Часть вторая',
            start_offset: at('Часть вторая'), first_segment_index: 4, epigraph: null,
        },
    ],
};

const scene = (title) => ({ title, text: P, units: [{ type: 'perception', text: P }] });
const win = (title) => ({ structure: STRUCTURE, characters: [], locations: [], scenes: [scene(`${title} А`), scene(`${title} Б`)] });

function refusal(fn) {
    try { fn(); } catch (err) { return err; }
    return null;
}

describe('VBook 5 — pages, chapters, playback order, labels', () => {
    let sandbox, books, previousRoot = null;
    before(() => { previousRoot = isBooksRootConfigured() ? getBooksRoot() : null; });
    after(() => { if (previousRoot) configureBooksRoot(previousRoot); });
    beforeEach(() => {
        sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'vbook-v5-'));
        books = path.join(sandbox, 'books');
        fs.mkdirSync(books);
        configureBooksRoot(books);
    });
    afterEach(() => fs.rmSync(sandbox, { recursive: true, force: true }));

    /** The whole book: one window per segment, in reading order. */
    function fullBook(structure = STRUCTURE, source = SOURCE) {
        const { bookId } = lazyBook.createDraftBook(source, lazyBook.SourceType.TXT, 'doroga.txt');
        const w = (t) => ({ ...win(t), structure });
        lazyBook.createFromAnalysis(bookId, w('Окно 0'));
        for (let i = 1; i < structure.chapters.length; i++) lazyBook.appendToBook(bookId, w(`Окно ${i}`), { segmentIndex: i });
        return bookId;
    }

    // ── Schema and validator ─────────────────────────────────────────────
    describe('page schema ↔ validator (§4.1)', () => {
        const page = (extra = {}) => ({
            page_id: 'pg-1a2b3c4d', kind: 'chapter_title', text: 'Глава первая\nЗемля',
            audio: { voice: 'narrator', text: 'Глава первая. Земля.' }, style: 'soviet_book_page',
            image: { prompt: 'p' }, hold_seconds: null, source_start: 10, source_end: 29, ...extra,
        });
        const bundle = (mutate) => {
            const b = {
                manifest: { book_id: 'b1', vbook_version: 5 },
                book: {
                    cover: page({ page_id: 'pg-00000001', kind: 'cover' }),
                    structure: {
                        parts: [{ part_id: 'pt-0000000a', label: 'Часть', number_text: 'первая', title: null, header_line: 'Часть первая', title_page: page({ page_id: 'pg-00000002', kind: 'part_title' }), epigraph_page: null }],
                        chapters_order: ['ch-aaaaaa.json'],
                    },
                },
                locations: {},
                behaviour: { schema: 'animastor.behaviour-globals/1', rules: [] },
                heroes: [{ schema: 'animastor.character/1', id: 'narrator', role: 'narrator' }],
                chapters: [{ chapter_id: 'ch-aaaaaa', type: 'chapter', segment_index: 0, part_id: 'pt-0000000a', title_page: page(), scenes: [{ scene_id: 'sc-aaaaaa', units: [{ id: 'iu-aaaaaa', type: 'perception' }] }] }],
            };
            mutate(b);
            return b;
        };
        const PROBES = [
            [true, 'a v5 book with cover, part and chapter pages', () => {}],
            [true, 'audio null (no narration)', (b) => { b.chapters[0].title_page.audio = null; }],
            [true, 'hold_seconds set', (b) => { b.chapters[0].title_page.hold_seconds = 3.5; }],
            [true, 'unknown page kind is kept (warning)', (b) => { b.book.cover.kind = 'dedication'; }],
            [true, 'video.action is kept (warning)', (b) => { b.chapters[0].title_page.video = { action: 'pages flutter' }; }],
            [true, 'a body chapter without a title page', (b) => { b.chapters[0].type = 'body'; b.chapters[0].title_page = null; }],
            [true, 'type preface', (b) => { b.chapters[0].type = 'preface'; }],
            [true, 'a chapter made in the editor (no segment_index)', (b) => { delete b.chapters[0].segment_index; }],
            [false, 'page_id of the wrong grammar', (b) => { b.chapters[0].title_page.page_id = 'pg_1a2b3c4d'; }],
            [false, 'page_id too short', (b) => { b.book.cover.page_id = 'pg-1a2b'; }],
            [false, 'page without text', (b) => { delete b.chapters[0].title_page.text; }],
            [false, 'page without image.prompt', (b) => { b.chapters[0].title_page.image = {}; }],
            [false, 'audio without voice', (b) => { b.chapters[0].title_page.audio = { text: 'x' }; }],
            [false, 'hold_seconds zero', (b) => { b.chapters[0].title_page.hold_seconds = 0; }],
            [false, 'source_start negative', (b) => { b.chapters[0].title_page.source_start = -1; }],
            [false, 'cover a string', (b) => { b.book.cover = 'x'; }],
            [false, 'part_id of the wrong grammar', (b) => { b.book.structure.parts[0].part_id = 'part-1'; }],
            [false, 'part epigraph_page broken', (b) => { b.book.structure.parts[0].epigraph_page = { kind: 'epigraph' }; }],
            [false, 'chapter.chapter_index (v4)', (b) => { b.chapters[0].chapter_index = 0; }],
            [false, 'chapter.intro (v4)', (b) => { b.chapters[0].intro = { text: 'Глава 1' }; }],
            [false, 'chapter type cover (v4)', (b) => { b.chapters[0].type = 'cover'; }],
            [false, 'scene chapter_intro (v4)', (b) => { b.chapters[0].scenes[0].type = 'chapter_intro'; }],
            [false, 'scene cover (v4)', (b) => { b.chapters[0].scenes[0].type = 'cover'; }],
            [false, 'typography unit in a scene (v4)', (b) => { b.chapters[0].scenes[0].units[0].type = 'typography'; }],
            [false, 'segment_index negative', (b) => { b.chapters[0].segment_index = -1; }],
            [false, 'chapter.part_id of the wrong grammar', (b) => { b.chapters[0].part_id = 'x'; }],
        ];
        for (const [expected, label, mutate] of PROBES) {
            it(`${expected ? 'accepts' : 'rejects'}: ${label}`, () => {
                const b = bundle(mutate);
                expect(bundleSchemaAccepts(b), JSON.stringify(bundleSchemaAccepts.errors)).to.equal(expected);
                const verdict = validateBundleObject(b);
                expect(verdict.valid, verdict.errors.join('; ')).to.equal(expected);
            });
        }
        it('unknown kind and video.action → warnings, never errors; the page schema alone agrees', () => {
            const b = bundle((x) => { x.book.cover.kind = 'dedication'; x.chapters[0].title_page.video = { action: 'pages flutter' }; });
            const v = validateBundleObject(b);
            expect(v.valid).to.equal(true);
            expect(v.warnings.join('\n')).to.match(/unknown page kind "dedication"/).and.to.match(/video\.action/);
            expect(pageSchemaAccepts(b.book.cover)).to.equal(true);
            expect(validateBundleFile('book.json', b.book).warnings.join('\n')).to.match(/dedication/);
            expect(validateBundleFile('chapter.json', b.chapters[0]).warnings.join('\n')).to.match(/video\.action/);
        });
        it('a v4 manifest: the schema refuses, the loaders refuse (assertSupportedVbookVersion)', () => {
            const b = bundle((x) => { x.manifest.vbook_version = 4; });
            expect(bundleSchemaAccepts(b)).to.equal(false);
            expect(refusal(() => vbook.assertSupportedVbookVersion(b.manifest)).code).to.equal('UNSUPPORTED_VBOOK_VERSION');
            for (const v of [5, '5', '5.0', '5.3']) expect(vbook.vbookVersion.isSupportedVbookVersion({ vbook_version: v }), String(v)).to.equal(true);
            for (const v of [4, '4', '4.0', 6, '6']) expect(vbook.vbookVersion.isSupportedVbookVersion({ vbook_version: v }), String(v)).to.equal(false);
        });
        it('PAGE_HOLD_SECONDS_DEFAULT = 5 is exported', () => {
            expect(vbook.PAGE_HOLD_SECONDS_DEFAULT).to.equal(5);
            expect(pages.PAGE_HOLD_SECONDS_DEFAULT).to.equal(5);
            expect(vbook.PAGES_CHAPTER).to.equal('_pages');
        });
    });

    // ── Creation ─────────────────────────────────────────────────────────
    describe('creating pages (create.js)', () => {
        it('cover: title on top, author below; narration ru «Автор. «Название».»', () => {
            const book = vbook.loadBook(fullBook());
            const cover = book.book.cover;
            expect(cover).to.include({ kind: 'cover', text: 'Повесть о дальней дороге\n\nИван Петров', style: 'soviet_book_page' });
            expect(cover.audio).to.deep.equal({ voice: 'narrator', text: 'Иван Петров. «Повесть о дальней дороге».' });
            expect(cover.page_id).to.match(/^pg-[a-f0-9]{8}$/);
            // §6.5 (18.12.2026): the stored prompt is the background — no text, an empty area at the top
            expect(cover.image.prompt).to.match(/^book cover background illustration/).and.to.include('empty area for title in the upper third, no text, no letters');
            expect(cover.image.prompt).to.not.match(/typograph|text on the page|Повесть/i);
            expect(cover.text_layer).to.include({ zone: 'top', font: 'pt-serif' });
            expect(cover.text_rendering).to.equal(null);
            expect(book.chapters.some(c => c.type === 'cover')).to.equal(false);
            expect(book.book.structure).to.not.have.property('has_prologue');
            expect(book.book.structure).to.not.have.property('has_epilogue');
        });

        it('cover narration by language: en «{Title}, written by {Author}.»; no author → the title only; no title → no cover', () => {
            expect(pages.coverAudioText('The Long Road', 'John Smith', 'en')).to.equal('The Long Road, written by John Smith.');
            expect(pages.coverAudioText('Der Weg', 'Hans', 'de')).to.equal('Der Weg, written by Hans.');
            expect(pages.coverAudioText('Дорога', null, 'ru')).to.equal('«Дорога».');
            expect(pages.coverAudioText('The Road', null, 'en')).to.equal('The Road.');
            expect(pages.buildCoverPage('Дорога', null, 'ru').text).to.equal('Дорога');
            expect(pages.buildCoverPage(null, 'Иван', 'ru')).to.equal(null);

            const noTitle = { ...STRUCTURE, title: null, author: null };
            const book = vbook.loadBook(fullBook(noTitle));
            expect(book.book.cover).to.equal(null);
        });

        it('chapters: only the real sections, types as in the book (prologue / preface / chapter / epilogue), no chapter_index, no intro scene', () => {
            const book = vbook.loadBook(fullBook());
            expect(book.chapters.map(c => c.type)).to.deep.equal(['prologue', 'preface', 'chapter', 'chapter', 'chapter', 'epilogue']);
            expect(book.chapters.map(c => c.segment_index)).to.deep.equal([0, 1, 2, 3, 4, 5]);
            for (const ch of book.chapters) {
                expect(ch).to.not.have.property('chapter_index');
                expect(ch).to.not.have.property('intro');
                expect(ch.scenes.map(s => s.type)).to.deep.equal(['narration', 'narration']);
                for (const s of ch.scenes) {
                    expect(s).to.not.have.property('style');
                    expect(s.units.every(u => u.type !== 'typography')).to.equal(true);
                }
            }
            expect(validateBundleObject(book).valid, validateBundleObject(book).errors.join('; ')).to.equal(true);
        });

        it('chapter title pages: as in the book, numbering anew in each part; label/number_text/title kept', () => {
            const book = vbook.loadBook(fullBook());
            const tp = book.chapters.map(c => c.title_page && c.title_page.text);
            expect(tp).to.deep.equal(['Пролог', 'Предисловие', 'Глава первая\nУтро', 'Глава вторая', 'Глава первая\nВечер', 'Эпилог']);
            const audio = book.chapters.map(c => c.title_page.audio.text);
            expect(audio).to.deep.equal(['Пролог.', 'Предисловие.', 'Глава первая. Утро.', 'Глава вторая.', 'Глава первая. Вечер.', 'Эпилог.']);
            expect(book.chapters[2]).to.include({ number_text: 'первая', label: 'Глава', title: 'Утро', header_line: 'Глава первая. Утро' });
            expect(book.chapters[4]).to.include({ number_text: 'первая', title: 'Вечер' });
            expect(book.chapters.every(c => c.title_page.kind === 'chapter_title' && c.title_page.style === 'soviet_book_page')).to.equal(true);
            expect(book.chapters[2].title_page.source_start).to.equal(at('Глава первая. Утро'));
            expect(book.chapters[2].title_page.image.prompt).to.not.include('Утро');
            expect(pages.pagePromptFor(book.chapters[2].title_page, 'model')).to.include('text on the page: "Глава первая\nУтро"');
        });

        it('parts: part_id, fields as in the book, a title page and the epigraph page (verbatim, read whole); chapters refer by part_id', () => {
            const book = vbook.loadBook(fullBook());
            const [p1, p2] = book.book.structure.parts;
            expect(p1.part_id).to.match(/^pt-[a-f0-9]{8}$/);
            expect(p1).to.include({ label: 'ЧАСТЬ', number_text: 'ПЕРВАЯ', title: 'ДОРОГА', header_line: 'ЧАСТЬ ПЕРВАЯ' });
            expect(p1.title_page).to.include({ kind: 'part_title', text: 'ЧАСТЬ ПЕРВАЯ\nДОРОГА' });
            // решение 19: a heading in capitals is read in ordinary case; the picture keeps it
            expect(p1.title_page.audio.text).to.equal('Часть первая. Дорога.');
            expect(p1.epigraph_page).to.include({ kind: 'epigraph', text: EPIGRAPH });
            // решение 18: the picture is verbatim with its layout, the narration one line
            expect(p1.epigraph_page.audio).to.deep.equal({ voice: 'narrator', text: 'Не всё то золото, что блестит. Пословица.' });
            expect(p1.epigraph_page.source_start).to.equal(at(EPIGRAPH));
            expect(p2.title_page.text).to.equal('Часть вторая');
            expect(p2.epigraph_page).to.equal(null);
            expect(book.chapters.map(c => c.part_id)).to.deep.equal([null, null, p1.part_id, p1.part_id, p2.part_id, p2.part_id]);
        });

        it('body: stays body — no label, no title page; poem → body', () => {
            const text = `${P}\n\n${P}`;
            const structure = { title: null, author: null, chapters: [{ type: 'poem', label: null, number_text: null, title: null, header_line: '' }], segments: [{ startOffset: 0, endOffset: text.length }], parts: [] };
            const book = vbook.loadBook(fullBook(structure, text));
            expect(book.chapters).to.have.length(1);
            expect(book.chapters[0]).to.include({ type: 'body', label: null, number_text: null, title: null, title_page: null });
            expect(book.book.cover).to.equal(null);
            expect(vbook.collectPlaybackOrder(book).map(e => e.kind)).to.deep.equal(['scene', 'scene']);
            expect(vbook.collectPlaybackOrder(book).map(e => e.label)).to.deep.equal(['Сцена 1', 'Сцена 2']);
        });

        it('a chapter without a label but with a number → the number only («III»)', () => {
            const page = pages.buildChapterTitlePage({ type: 'chapter', label: null, number_text: 'III', title: null, header_line: 'III' });
            expect(page.text).to.equal('III');
            expect(page.audio.text).to.equal('III.');
            const titled = pages.buildChapterTitlePage({ type: 'chapter', label: null, number_text: '2', title: 'Луна', header_line: '2. Луна' });
            expect(titled.text).to.equal('2\nЛуна');
            // the bare number repeated as the title is dropped (import_1786345731767)
            expect(pages.buildChapterTitlePage({ type: 'chapter', label: 'Глава', number_text: '1', title: '1' }).text).to.equal('Глава 1');
        });
    });

    // ── Speech text of pages (решения 18–19) ───────────────────────────
    describe('narration of pages: layout collapsed, capitals in ordinary case (решения 18–19)', () => {
        it('the epigraph of the step-2 report: indents and the line break collapse, the attribution gets a full stop', () => {
            const src = `x\n${EPIGRAPH}\ny`;
            const page = pages.buildEpigraphPage({ start_offset: 2, end_offset: 2 + EPIGRAPH.length }, src);
            expect(page.text).to.equal(EPIGRAPH);
            expect(page.audio.text).to.equal('Не всё то золото, что блестит. Пословица.');
        });
        it('lines join with a space after punctuation, with a full stop otherwise; repeated spaces collapse', () => {
            expect(pages.speechText('В лесу родилась ёлочка,\n   в лесу  она росла')).to.equal('В лесу родилась ёлочка, в лесу она росла.');
            expect(pages.speechText('Глава первая\n\n\tУтро')).to.equal('Глава первая. Утро.');
            expect(pages.speechText('  \n ')).to.equal(null);
        });
        it('«ЧАСТЬ ПЕРВАЯ. ДОРОГА» → «Часть первая. Дорога.»; the picture and the label stay in capitals', () => {
            expect(pages.speechText('ЧАСТЬ ПЕРВАЯ. ДОРОГА')).to.equal('Часть первая. Дорога.');
            const page = pages.buildPartTitlePage({ label: 'ЧАСТЬ', number_text: 'ПЕРВАЯ', title: 'ДОРОГА', header_line: 'ЧАСТЬ ПЕРВАЯ' });
            expect(page.text).to.equal('ЧАСТЬ ПЕРВАЯ\nДОРОГА');
            expect(page.audio.text).to.equal('Часть первая. Дорога.');
            const book = { book: { language: 'ru', structure: { parts: [{ part_id: 'pt-0000000a', label: 'ЧАСТЬ', number_text: 'ПЕРВАЯ', title_page: page }] } }, chapters: [] };
            expect(labels.pageLabel(page, { kind: 'part', id: 'pt-0000000a', part: book.book.structure.parts[0] }, 'ru')).to.match(/ЧАСТЬ ПЕРВАЯ/);
        });
        it('Roman numerals keep their case: «ГЛАВА III» → «Глава III», not «Глава iii»', () => {
            expect(pages.speechText('ГЛАВА III')).to.equal('Глава III.');
            expect(pages.buildChapterTitlePage({ type: 'chapter', label: 'ГЛАВА', number_text: 'XIV', title: 'ЗЕМЛЯ' }).audio.text).to.equal('Глава XIV. Земля.');
        });
        it('mixed case is not touched («Глава первая. ДНК и РНК» stays)', () => {
            expect(pages.speechText('Глава первая. ДНК и РНК')).to.equal('Глава первая. ДНК и РНК.');
            expect(pages.speechText('МИР И ВОЙНА\nКнига первая')).to.equal('Мир и война. Книга первая.');
        });
        it('cover: the title in capitals in ordinary case, the author as a name', () => {
            expect(pages.coverAudioText('ВОЙНА И МИР', 'ЛЕВ ТОЛСТОЙ', 'ru')).to.equal('Лев Толстой. «Война и мир».');
            expect(pages.coverAudioText('За пределами алгоритмов', 'С.А. ХАБАРОВ', 'ru')).to.equal('С.А. Хабаров. «За пределами алгоритмов».');
            expect(pages.coverAudioText('THE LONG ROAD', 'JOHN SMITH', 'en')).to.equal('The long road, written by John Smith.');
            const cover = pages.buildCoverPage('ВОЙНА И МИР', 'ЛЕВ ТОЛСТОЙ', 'ru');
            expect(cover.text).to.equal('ВОЙНА И МИР\n\nЛЕВ ТОЛСТОЙ');
        });
    });

    // ── Reading ──────────────────────────────────────────────────────────
    describe('collectScenes / collectPages / collectPlaybackOrder (§5 + решение 17)', () => {
        it('collectScenes returns scenes only; collectPages every page with its owner', () => {
            const book = vbook.loadBook(fullBook());
            const scenes = vbook.collectScenes(book);
            expect(scenes).to.have.length(12);
            expect(scenes.every(s => s.runtime_type === 'scene' && s.scene_type === 'narration')).to.equal(true);
            const all = vbook.collectPages(book);
            expect(all.map(e => `${e.owner.kind}:${e.page.kind}`)).to.deep.equal([
                'book:cover',
                'chapter:chapter_title', 'chapter:chapter_title',
                'part:part_title', 'part:epigraph', 'chapter:chapter_title', 'chapter:chapter_title',
                'part:part_title', 'chapter:chapter_title',
                'chapter:chapter_title',
            ]);
            expect(vbook.findPage(book, book.book.cover.page_id).owner).to.deep.equal({ kind: 'book', id: book.manifest.book_id });
        });

        it('playback order: cover → [part title → part epigraph, at the first chapter of the part] → chapter title → scenes', () => {
            const book = vbook.loadBook(fullBook());
            const order = vbook.collectPlaybackOrder(book);
            const [p1, p2] = book.book.structure.parts;
            const ch = book.chapters;
            expect(order.map(e => (e.kind === 'page' ? e.page_kind : 'scene'))).to.deep.equal([
                'cover',
                'chapter_title', 'scene', 'scene',
                'chapter_title', 'scene', 'scene',
                'part_title', 'epigraph', 'chapter_title', 'scene', 'scene',
                'chapter_title', 'scene', 'scene',
                'part_title', 'chapter_title', 'scene', 'scene',
                'chapter_title', 'scene', 'scene',
            ]);
            const cover = order[0];
            expect(cover).to.deep.equal({
                kind: 'page', page_id: book.book.cover.page_id, page_kind: 'cover', chapter_id: null,
                gen_chapter_id: '_pages', gen_scene_id: book.book.cover.page_id, label: 'Обложка',
            });
            // a part page belongs to the first chapter of the part
            const partTitle = order.find(e => e.page_id === p1.title_page.page_id);
            expect(partTitle.chapter_id).to.equal(ch[2].chapter_id);
            expect(order.find(e => e.page_id === p2.title_page.page_id).chapter_id).to.equal(ch[4].chapter_id);
            const firstScene = order.find(e => e.kind === 'scene');
            expect(firstScene).to.deep.equal({
                kind: 'scene', scene_id: ch[0].scenes[0].scene_id, chapter_id: ch[0].chapter_id,
                gen_chapter_id: ch[0].chapter_id, gen_scene_id: ch[0].scenes[0].scene_id, label: 'Сцена 1',
            });
            // the epigraph comes right after the part title
            const iTitle = order.indexOf(partTitle);
            expect(order[iTitle + 1].page_id).to.equal(p1.epigraph_page.page_id);
        });

        it('the order follows chapters_order (a person moved a chapter); pages of an unopened part are listed by collectPages only', () => {
            const bookId = fullBook();
            const book = vbook.loadBook(bookId);
            // move the epilogue before part two
            const moved = [...book.chapters];
            const [epi] = moved.splice(5, 1);
            moved.splice(4, 0, epi);
            vbook.saveBookBundle({ ...book, chapters: moved });
            const again = vbook.loadBook(bookId);
            const seq = vbook.collectPlaybackOrder(again).filter(e => e.page_kind === 'chapter_title').map(e => e.label);
            expect(seq).to.deep.equal(['Титул: Пролог', 'Титул: Предисловие', 'Титул: Глава первая', 'Титул: Глава вторая', 'Титул: Эпилог', 'Титул: Глава первая']);
        });
    });

    // ── Labels ───────────────────────────────────────────────────────────
    describe('labels (§5, recon §C.2)', () => {
        it('ru: chapters as in the book; prologue/epilogue never numbered; a repeated «Глава первая» in two parts gets the part prefix', () => {
            const book = vbook.loadBook(fullBook());
            const map = labels.chapterLabels(book);
            expect(book.chapters.map(c => map.get(c.chapter_id))).to.deep.equal([
                'Пролог', 'Предисловие',
                'ЧАСТЬ ПЕРВАЯ · Глава первая — Утро', 'Глава вторая',
                'Часть вторая · Глава первая — Вечер', 'Эпилог',
            ]);
        });

        it('scenes start at 1 in every chapter (the title card is not «Сцена 1»); the cover is not a scene', () => {
            const book = vbook.loadBook(fullBook());
            const order = vbook.collectPlaybackOrder(book);
            const byChapter = {};
            for (const e of order.filter(x => x.kind === 'scene')) (byChapter[e.chapter_id] = byChapter[e.chapter_id] || []).push(e.label);
            for (const list of Object.values(byChapter)) expect(list).to.deep.equal(['Сцена 1', 'Сцена 2']);
            expect(order[0].label).to.equal('Обложка');
        });

        it('page labels: «Обложка», «Титул: Глава первая», «Титул: Часть первая», «Эпиграф: Часть первая»', () => {
            const book = vbook.loadBook(fullBook());
            const pageLabels = vbook.collectPlaybackOrder(book).filter(e => e.kind === 'page').map(e => e.label);
            expect(pageLabels).to.include.members(['Обложка', 'Титул: Глава первая', 'Титул: ЧАСТЬ ПЕРВАЯ', 'Эпиграф: ЧАСТЬ ПЕРВАЯ', 'Титул: Часть вторая', 'Титул: Эпилог']);
        });

        it('en: «Chapter 3 — Earth», «Scene 1», «Cover», «Title page: Part One»', () => {
            const ch = (id, extra) => ({ chapter_id: id, scenes: [{ scene_id: 'sc-000001' }], ...extra });
            const book = {
                manifest: { book_id: 'b' },
                book: {
                    language: 'en',
                    cover: { page_id: 'pg-00000001', kind: 'cover' },
                    structure: { parts: [{ part_id: 'pt-0000000a', label: 'Part', number_text: 'One', title_page: { page_id: 'pg-00000002', kind: 'part_title' } }] },
                },
                chapters: [
                    ch('ch-000001', { type: 'prologue', label: 'Prologue' }),
                    ch('ch-000002', { type: 'chapter', label: 'Chapter', number_text: '3', title: 'Earth', part_id: 'pt-0000000a', title_page: { page_id: 'pg-00000003', kind: 'chapter_title' } }),
                    ch('ch-000003', { type: 'epilogue', label: null, title: null }),
                    ch('ch-000004', { type: 'body' }),
                ],
            };
            const map = labels.chapterLabels(book);
            expect([...map.values()]).to.deep.equal(['Prologue', 'Chapter 3 — Earth', 'Epilogue', null]);
            const order = vbook.collectPlaybackOrder(book);
            expect(order.map(e => e.label)).to.deep.equal(['Cover', 'Scene 1', 'Title page: Part One', 'Title page: Chapter 3', 'Scene 1', 'Scene 1', 'Scene 1']);
            expect(vbook.collectPlaybackOrder(book, { lang: 'ru' })[0].label).to.equal('Обложка');
        });

        it('recon §C.2: an epilogue after chapters 1–3 is «Эпилог», never «Глава 4»; a chapter without words gets the type name; number only for «III»', () => {
            const book = {
                book: { language: 'ru', structure: {} },
                chapters: [
                    { chapter_id: 'a', type: 'chapter', label: 'Глава', number_text: '1' },
                    { chapter_id: 'b', type: 'chapter', label: 'Глава', number_text: '2' },
                    { chapter_id: 'c', type: 'chapter', label: 'Глава', number_text: '3' },
                    { chapter_id: 'd', type: 'epilogue', label: 'Эпилог' },
                    { chapter_id: 'e', type: 'chapter', label: null, number_text: 'III', title: 'Земля' },
                    { chapter_id: 'f', type: 'chapter' },
                    { chapter_id: 'g', type: 'afterword', label: null, title: 'От автора' },
                ],
            };
            expect([...labels.chapterLabels(book).values()]).to.deep.equal([
                'Глава 1', 'Глава 2', 'Глава 3', 'Эпилог', 'III — Земля', 'Глава', 'От автора',
            ]);
        });
    });

    // ── Export / import ──────────────────────────────────────────────────
    describe('.vbook export → import (v5)', () => {
        it('pages travel inside book.json and the chapter files; export → import → export gives the same files', () => {
            const bookId = fullBook();
            const first = vbook.exportBookBundle(bookId);
            const names = first.files.slice().sort();
            expect(names.filter(n => n.startsWith('chapters/'))).to.have.length(6);
            expect(names.some(n => /page|cover/.test(n))).to.equal(false);
            const files = vbook.extractBookBundle(first.buffer, { log: () => {} });
            const imported = vbook.buildBookFromBundle(files);
            expect(imported.manifest.vbook_version).to.equal(5);
            expect(imported.book.cover.kind).to.equal('cover');
            expect(imported.book.structure.parts[0].epigraph_page.text).to.equal(EPIGRAPH);
            expect(imported.chapters.map(c => c.title_page && c.title_page.kind)).to.deep.equal(Array(6).fill('chapter_title'));
            expect(vbook.bundleFilesFromBook({ ...imported })).to.deep.equal(vbook.bundleFilesFromBook({ ...vbook.loadBook(bookId), sourceText: imported.sourceText }));
        });

        it('a v4 archive is refused with UNSUPPORTED_VBOOK_VERSION', () => {
            const bookId = fullBook();
            const zip = new AdmZip(vbook.exportBookBundle(bookId).buffer);
            const manifest = JSON.parse(zip.getEntry('manifest.json').getData().toString('utf8'));
            manifest.vbook_version = 4;
            zip.updateFile('manifest.json', Buffer.from(JSON.stringify(manifest)));
            const err = refusal(() => vbook.buildBookFromBundle(vbook.extractBookBundle(zip.toBuffer(), { log: () => {} })));
            expect(err && err.code).to.equal('UNSUPPORTED_VBOOK_VERSION');
            expect(err.vbookVersion).to.equal('4');
            expect(err.supported).to.equal(5);
        });
    });
});
