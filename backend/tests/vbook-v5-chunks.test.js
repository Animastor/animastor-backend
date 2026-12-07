// ======================================================
// VBook 5 step 3 — chunk records in playback order (VBOOK_FORMAT_V5 §6.3)
// ======================================================
// helpers/chunk-store: the order of a book's chunk records and total_scenes
// follow collectPlaybackOrder (scenes + pages); page records have the key
// animastor:chunk:{book}__pages_{page_id}_NNNN. Real runtime book (step-2
// fixture), mock Redis. The player routes that read them are step 4.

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
const createChunkStore = require('../src/helpers/chunk-store.cjs');
const { pageChunkStubs, chunkIdOf } = createChunkStore;
const { createMockRedis } = require('./mocks/redis-mock');
const { createV5Book } = require('./helpers/vbook-v5-fixture');

describe('VBook 5 step 3 — chunk records in playback order', () => {
    let sandbox, prevBooks, bookId, entries, redis, store;
    before(() => {
        sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'v5-chunks-'));
        prevBooks = config.BOOKS_DIR;
        config.BOOKS_DIR = sandbox;
        bookId = createV5Book(lazyBook);
        entries = genTargets.genEntries(book, book.loadBook(bookId));
        const base = createMockRedis();
        redis = { ...base, mget: async (keys) => Promise.all(keys.map((k) => base.get(k))) };
        store = createChunkStore(redis);
    });
    after(() => {
        config.BOOKS_DIR = prevBooks;
        fs.rmSync(sandbox, { recursive: true, force: true });
    });

    it('page records: key {book}__pages_{page_id}_0001, runtime_type page, audio pending', () => {
        const stubs = pageChunkStubs(bookId, 'b1', entries);
        const pages = entries.filter((e) => e.runtime_type === 'page');
        expect(stubs.map((s) => s.id)).to.deep.equal(pages.map((p) => `${bookId}__pages_${p.scene_id}_0001`));
        for (const s of stubs) {
            expect(s.data).to.include({ runtime_type: 'page', scene_type: 'page', chapter_id: '_pages', audio_status: 'pending', chunk_index: '0001' });
            expect(s.data.audio).to.equal(true);                  // every page of the fixture has narration
        }
    });

    it('getAllChunks: playback order (cover first, pages between scenes), whatever the write order', async () => {
        const all = [...entries].reverse();
        for (const e of all) {
            const id = chunkIdOf(bookId, e.chapter_id, e.scene_id, 1);
            await store.saveChunk(id, {
                build_id: 'b1', book_id: bookId, chapter_id: e.chapter_id, scene_id: e.scene_id, chunk_index: '0001',
                runtime_type: e.runtime_type === 'page' ? 'page' : 'scene',
            });
        }
        const ids = await store.getAllChunks(bookId);
        expect(ids).to.deep.equal(entries.map((e) => chunkIdOf(bookId, e.chapter_id, e.scene_id, 1)));
        expect(ids[0]).to.match(new RegExp(`^${bookId}__pages_pg-`));
        const page = await store.getChunk(ids[0]);
        expect(page).to.include({ runtime_type: 'page', chapter_id: '_pages' });
    });

    it('getBookWindowStatus: total_scenes = elements of the playback order (scenes + pages)', async () => {
        const st = await store.getBookWindowStatus(bookId);
        expect(st.total_scenes).to.equal(entries.length);
        expect(st.total_scenes).to.equal(22);                   // 12 scenes + 10 pages
    });
});
