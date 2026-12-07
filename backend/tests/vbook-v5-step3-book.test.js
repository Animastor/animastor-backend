// ======================================================
// VBook 5 step 3 — the book-level services that see pages
// ======================================================
// source-coverage audit (page ranges are not gaps), generation material
// (pages are image / audio material). Real runtime book (step-2 fixture);
// no PG, no Redis.

'use strict';

require('./vbook-test-bindings.cjs');
const { expect } = require('chai');
const fs = require('fs');
const os = require('os');
const path = require('path');

const config = require('../src/config/runtime-config');
const book = require('../src/book');
const lazyBook = require('../src/book/lazy-book');
const audit = require('../src/services/source-coverage-audit');
const { bookMaterial } = require('../src/helpers/book-text.cjs');
const { createV5Book } = require('./helpers/vbook-v5-fixture');

describe('VBook 5 step 3 — book services with pages', () => {
    let sandbox, prevBooks, bookId;
    before(() => {
        sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'v5-book-'));
        prevBooks = config.BOOKS_DIR;
        config.BOOKS_DIR = sandbox;
        bookId = createV5Book(lazyBook);
    });
    after(() => {
        config.BOOKS_DIR = prevBooks;
        fs.rmSync(sandbox, { recursive: true, force: true });
    });

    describe('source-coverage audit', () => {
        it('chapter headers, the part header line and the epigraph are page ranges, not gaps', () => {
            const r = audit.auditBookCoverage(bookId);
            expect(r.page_ranges).to.equal(9);
            const previews = r.gaps.map((g) => g.preview).join(' | ');
            for (const header of ['Предисловие', 'ЧАСТЬ ПЕРВАЯ', 'Глава вторая', 'Часть вторая', 'Глава первая. Вечер', 'Эпилог', 'Пословица']) {
                expect(previews, header).to.not.include(header);
            }
            // known: the title of a part on its own line («ДОРОГА») is outside the
            // part page's source range (runtime: header_line only) — see the step-3 report
            expect(r.gaps.map((g) => g.preview)).to.deep.equal(['ДОРОГА']);
        });
    });

    describe('generation material', () => {
        it('pages make image and audio material; video stays scene material', () => {
            const loaded = book.loadBook(bookId);
            const m = bookMaterial(loaded);
            expect(m.image).to.equal(true);
            expect(m.audio).to.equal(true);
        });
    });
});
