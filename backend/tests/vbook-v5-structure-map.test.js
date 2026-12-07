// ======================================================
// VBook 5 step 4b — the detector map lives in book.json.analysis.structure_map
// ======================================================
// The import writes the detector chapter map as an analysis cache (not into
// structure.chapters); the next window follows window_data first and falls
// back to the book cache.

'use strict';

require('./vbook-test-bindings.cjs');
const { expect } = require('chai');
const fs = require('fs');
const os = require('os');
const path = require('path');

const config = require('../src/config/runtime-config');
const lazyBook = require('../src/book/lazy-book');
const { createV5Book, STRUCTURE } = require('./helpers/vbook-v5-fixture');
const bootstrap = require('../src/services/agent/bootstrap');

describe('VBook 5 step 4b — detector structure map cache', () => {
    let sandbox, prevBooks, bookId, meta;
    before(() => {
        sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'v5-map-'));
        prevBooks = config.BOOKS_DIR;
        config.BOOKS_DIR = sandbox;
        bookId = createV5Book(lazyBook);
        meta = lazyBook.loadDraftBook(bookId).book;
    });
    after(() => {
        config.BOOKS_DIR = prevBooks;
        fs.rmSync(sandbox, { recursive: true, force: true });
    });

    it('the import writes analysis.structure_map; structure keeps no chapters map', () => {
        expect(meta.structure).to.not.have.property('chapters');
        expect(meta.analysis.structure_map.chapters).to.deep.equal(STRUCTURE.chapters);
        expect(meta.analysis.structure_map.parts).to.have.length(2);
    });

    it('next window: window_data.structure first; without it — the book cache', () => {
        const fromWindow = bootstrap._structureOfWindow(bookId, { structure: { chapters: [{ w: 1 }], title: 'W' } });
        expect(fromWindow).to.include({ title: 'W' });
        expect(fromWindow.chapters).to.deep.equal([{ w: 1 }]);
        const fromBook = bootstrap._structureOfWindow(bookId, { currentOffset: 10 });
        expect(fromBook.chapters).to.deep.equal(STRUCTURE.chapters);
        expect(fromBook.parts).to.have.length(2);
        expect(fromBook).to.include({ title: meta.title, author: meta.author });
        expect(bootstrap._structureOfWindow('no_such_book_1', null)).to.equal(null);
    });
});
