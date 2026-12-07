// ======================================================
// Bootstrap idempotency — one chapter file per segment_index (VBook 5)
// ======================================================
// ba_1795695606197 (2026-11-26): two bootstrap runs of the same book each
// called createFromAnalysis → two «Пролог» files with one index and random ids,
// both in chapters_order. The first window reuses the chapter with its
// segment_index (the former chapter_index, VBOOK_FORMAT_V5 §4.2) and replaces
// its scenes; two files with one segment_index are an error. chapters_order is
// the only order: a new chapter goes after the last listed chapter with a
// smaller segment_index, nothing is re-sorted.

'use strict';

const { expect } = require('chai');
const fs = require('fs');
const os = require('os');
const path = require('path');

const lazyBook = require('../src/lazy-book');
const chapterUtils = require('../src/lazy-book/chapter-utils');
const { configureBooksRoot, getBooksRoot, isBooksRootConfigured } = require('../src/books-root');

const SOURCE = 'Пролог. Мир на переломе эпох\n\nЮра вошёл в комнату.\n\nГлава 1. Земля\n\nАнна ждала.\n\nГлава 2. Луна\n\nНочь.\n';

const STRUCTURE = {
    title: 'BA', author: null,
    chapters: [
        { type: 'prologue', label: 'Пролог', title: 'Мир на переломе эпох', number: null, number_text: null, header_line: 'Пролог. Мир на переломе эпох' },
        { type: 'chapter', label: 'Глава', number: 1, number_text: '1', title: 'Земля', header_line: 'Глава 1. Земля' },
        { type: 'chapter', label: 'Глава', number: 2, number_text: '2', title: 'Луна', header_line: 'Глава 2. Луна' },
    ],
};

function windowOf(tag) {
    return {
        structure: STRUCTURE,
        characters: [{ id: 'yura', name: 'Юра', appearance: 'man', clothes: 'jacket' }],
        locations: [],
        scenes: [{
            title: `Комната ${tag}`,
            text: 'Юра вошёл в комнату.',
            source_start: 30, source_end: 52,
            units: [{ type: 'perception', text: 'Юра вошёл в комнату.' }],
        }],
    };
}

describe('bootstrap idempotency (one chapter per segment_index)', () => {
    let sandbox, books, previousRoot = null;
    before(() => { previousRoot = isBooksRootConfigured() ? getBooksRoot() : null; });
    after(() => { if (previousRoot) configureBooksRoot(previousRoot); });
    beforeEach(() => {
        sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'vbook-idem-'));
        books = path.join(sandbox, 'books');
        fs.mkdirSync(books);
        configureBooksRoot(books);
    });
    afterEach(() => fs.rmSync(sandbox, { recursive: true, force: true }));

    const chDir = (bookId) => path.join(books, bookId, 'chapters');
    const files = (bookId) => chapterUtils.readChapterFiles(chDir(bookId)).filter(e => e.ch);
    const bookJson = (bookId) => JSON.parse(fs.readFileSync(path.join(books, bookId, 'book.json'), 'utf8'));
    const orderIds = (bookId) => bookJson(bookId).structure.chapters_order.map(f => f.replace(/\.json$/, ''));

    it('two createFromAnalysis calls on one book → one segment-0 file, same chapter_id; scenes replaced', () => {
        const { bookId } = lazyBook.createDraftBook(SOURCE, lazyBook.SourceType.TXT, 'BA.txt');
        const first = lazyBook.createFromAnalysis(bookId, windowOf('A'));
        const second = lazyBook.createFromAnalysis(bookId, windowOf('B'));

        const all = files(bookId);
        expect(all).to.have.length(1);
        expect(all[0].ch.segment_index).to.equal(0);
        expect(all[0].ch).to.not.have.property('chapter_index');
        expect(second.chapter.chapter_id).to.equal(first.chapter.chapter_id);
        // the first window starts the chapter from scratch: only scenes of B
        expect(all[0].ch.scenes.map(s => s.scene_title)).to.deep.equal(['Комната B']);
        // the title page stays the one made with the chapter
        expect(all[0].ch.title_page.page_id).to.equal(first.chapter.title_page.page_id);

        const order = bookJson(bookId).structure.chapters_order;
        expect(order).to.deep.equal([`${first.chapter.chapter_id}.json`]);
        // the cover is a page of book.json, made once
        expect(bookJson(bookId).cover.page_id).to.be.a('string');
    });

    it('two files with one segment_index → clear error, nothing rewritten', () => {
        const { bookId } = lazyBook.createDraftBook(SOURCE, lazyBook.SourceType.TXT, 'BA.txt');
        const first = lazyBook.createFromAnalysis(bookId, windowOf('A'));
        // Reproduce the broken state of ba_1795695606197: a second segment-0 file.
        const dupe = { ...first.chapter, chapter_id: 'ch-deadbeef' };
        fs.writeFileSync(path.join(chDir(bookId), 'ch-deadbeef.json'), JSON.stringify(dupe));
        const orderBefore = bookJson(bookId).structure.chapters_order;

        expect(() => lazyBook.createFromAnalysis(bookId, windowOf('B')))
            .to.throw(chapterUtils.DuplicateSegmentIndexError, /segment_index=0.*ch-deadbeef\.json/);
        expect(() => chapterUtils.assertUniqueSegmentIndex(chapterUtils.readChapterFiles(chDir(bookId))))
            .to.throw(/два файла главы с segment_index=0/);
        expect(bookJson(bookId).structure.chapters_order).to.deep.equal(orderBefore);
    });

    it('appendToBook into the same segment_index still appends (window 2 of a long chapter)', () => {
        const { bookId } = lazyBook.createDraftBook(SOURCE, lazyBook.SourceType.TXT, 'BA.txt');
        const first = lazyBook.createFromAnalysis(bookId, windowOf('A'));
        const second = lazyBook.appendToBook(bookId, windowOf('C'), { segmentIndex: 0 });
        expect(second.chapter.chapter_id).to.equal(first.chapter.chapter_id);
        expect(files(bookId)[0].ch.scenes.map(s => s.scene_title)).to.deep.equal(['Комната A', 'Комната C']);
    });

    it('a new chapter goes right after the last chapter with a smaller segment_index; an editor chapter stays in place', () => {
        const { bookId } = lazyBook.createDraftBook(SOURCE, lazyBook.SourceType.TXT, 'BA.txt');
        const prologue = lazyBook.createFromAnalysis(bookId, windowOf('A')).chapter;
        // Windows arrive out of order: segment 2 first, then segment 1.
        const ch2 = lazyBook.appendToBook(bookId, windowOf('D'), { segmentIndex: 2 }).chapter;
        expect(orderIds(bookId)).to.deep.equal([prologue.chapter_id, ch2.chapter_id]);

        // A person adds a chapter in the editor (no segment_index) at the very end.
        const editorCh = { chapter_id: 'ch-0e0e0e0e', type: 'chapter', title: 'Вставка', scenes: [] };
        fs.writeFileSync(path.join(chDir(bookId), 'ch-0e0e0e0e.json'), JSON.stringify(editorCh));
        const meta = bookJson(bookId);
        meta.structure.chapters_order.push('ch-0e0e0e0e.json');
        fs.writeFileSync(path.join(books, bookId, 'book.json'), JSON.stringify(meta));

        const ch1 = lazyBook.appendToBook(bookId, windowOf('E'), { segmentIndex: 1 }).chapter;
        expect(orderIds(bookId)).to.deep.equal([prologue.chapter_id, ch1.chapter_id, ch2.chapter_id, 'ch-0e0e0e0e']);
        expect(ch1).to.include({ type: 'chapter', segment_index: 1, number_text: '1', label: 'Глава', title: 'Земля' });
    });

    it('insertIntoChaptersOrder: no smaller segment_index → first; listed file keeps its place', () => {
        const chs = { 'a.json': { segment_index: 3 }, 'e.json': {}, 'b.json': { segment_index: 5 } };
        const read = (f) => chs[f] || null;
        expect(chapterUtils.insertIntoChaptersOrder(['a.json', 'e.json', 'b.json'], 'n.json', 1, read))
            .to.deep.equal(['n.json', 'a.json', 'e.json', 'b.json']);
        expect(chapterUtils.insertIntoChaptersOrder(['a.json', 'e.json', 'b.json'], 'n.json', 4, read))
            .to.deep.equal(['a.json', 'n.json', 'e.json', 'b.json']);
        expect(chapterUtils.insertIntoChaptersOrder(['a.json', 'e.json', 'b.json'], 'n.json', 9, read))
            .to.deep.equal(['a.json', 'e.json', 'b.json', 'n.json']);
        expect(chapterUtils.insertIntoChaptersOrder(['a.json', 'b.json'], 'b.json', 0, read))
            .to.deep.equal(['a.json', 'b.json']);
    });
});
