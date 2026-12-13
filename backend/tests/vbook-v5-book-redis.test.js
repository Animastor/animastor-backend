// ======================================================
// VBook 5 step 4c — the book's live Redis keys (решение 22)
// ======================================================
// helpers/book-redis: the window status (total_scenes = elements of the
// playback order) and the cleanup of the book-keyed families — window
// counters, cancel signal, the book video merge lock (§8), leftovers of the
// removed chunk records. Nothing of another book is touched. Mock Redis.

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
const createBookRedis = require('../src/helpers/book-redis.cjs');
const { createMockRedis } = require('./mocks/redis-mock');
const { createV5Book } = require('./helpers/vbook-v5-fixture');

describe('VBook 5 step 4c — book Redis keys (no chunk records)', () => {
    let sandbox, prevBooks, bookId, entries, redis, store;
    before(() => {
        sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'v5-book-redis-'));
        prevBooks = config.BOOKS_DIR;
        config.BOOKS_DIR = sandbox;
        bookId = createV5Book(lazyBook);
        entries = genTargets.genEntries(book, book.loadBook(bookId));
        redis = createMockRedis();
        store = createBookRedis(redis);
    });
    after(() => {
        config.BOOKS_DIR = prevBooks;
        fs.rmSync(sandbox, { recursive: true, force: true });
    });

    it('the store has no chunk API any more', () => {
        expect(Object.keys(store).sort()).to.deep.equal(['cleanBookRedisKeys', 'getBookWindowStatus']);
        expect(fs.existsSync(path.join(__dirname, '..', 'src', 'helpers', 'chunk-store.cjs'))).to.equal(false);
    });

    it('getBookWindowStatus: total_scenes = elements of the playback order (scenes + pages)', async () => {
        const st = await store.getBookWindowStatus(bookId);
        expect(st.total_scenes).to.equal(entries.length);
        expect(st.total_scenes).to.equal(22);                   // 12 scenes + 10 pages
    });

    it('cleanBookRedisKeys: window, cancel signal, book video merge lock, legacy chunk leftovers — only of this book', async () => {
        const mine = [
            `animastor:book-scenes:${bookId}:total`, `animastor:cancelled-workers:${bookId}`,
            `animastor:video-book-merge-lock:${bookId}`,
            `animastor:vbook-scene-idx:${bookId}`, `animastor:book-version:${bookId}`,
            `animastor:chunk:${bookId}_ch-1_sc-1_0001`, `animastor:chunks:${bookId}`,
        ];
        const other = [`animastor:book-scenes:other:total`, `animastor:video-book-merge-lock:other`, 'animastor:vbook-scene-idx:other', 'animastor:chunk:other_ch_sc_0001'];
        for (const k of [...mine, ...other]) await redis.set(k, '1');
        const r = await store.cleanBookRedisKeys(redis, bookId);
        expect(r.deleted).to.equal(mine.length);
        for (const k of mine) expect(await redis.get(k), k).to.equal(null);
        for (const k of other) expect(await redis.get(k), k).to.equal('1');
    });

    it('the patterns do not name the legacy scene merge locks (purge-legacy-redis owns them)', () => {
        const pats = createBookRedis.bookKeyPatterns('b');
        expect(pats.some((p) => /audio-merge-lock|video-merge-lock/.test(p))).to.equal(false);
        expect(pats).to.include('animastor:video-book-merge-lock:b');
        expect(pats, 'v5-release §5.1: the TXT window cursor goes with the book').to.include('animastor:vbook-scene-idx:b');
    });
});
