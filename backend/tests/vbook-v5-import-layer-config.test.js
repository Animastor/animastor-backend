// ======================================================
// VBook 5 step 4c §5, §7 / E.5 — .vbook import: book-persist, layer_config, Redis
// ======================================================
// - the first import hands the archive's book.layer_config to the host
//   (layerConfig.seed → PG); book.json on disk has no layer_config;
// - a re-import of the same book (wasExisting) keeps the PG row (no seed);
// - neither import writes Redis chunk records: only the window counters
//   (= elements of the playback order).
// Real book module over a temp BOOKS_DIR, mock Redis, stub ports.

'use strict';

require('./vbook-test-bindings.cjs');
const { expect } = require('chai');
const express = require('express');
const fs = require('fs');
const os = require('os');
const path = require('path');
const AdmZip = require('adm-zip');

const config = require('../src/config/runtime-config');
const { configureBooksRoot } = require('@animastor/vbook-runtime/books-root');
const bookModule = require('../src/book/index');
const lazyBook = require('../src/book/lazy-book');
const registerImportRoutes = require('../src/routes/book/import-routes.cjs');
const { createMockRedis } = require('./mocks/redis-mock');

const BOOK = `imp_lc_${Date.now()}`;
const CH = 'ch-3b8e0f11';
const LC = { audio_enabled: true, image_enabled: false, video_enabled: false };

function archive() {
    const unit = { id: 'iu-3b8e0f11', type: 'narration', text: 'Текст.', image: { prompt: 'p' } };
    const files = {
        'manifest.json': { vbook_version: 5, book_id: BOOK, build_id: `build_${BOOK}` },
        'book.json': { book_id: BOOK, title: BOOK, layer_config: LC, structure: { chapters_order: [`${CH}.json`] } },
        'behaviour.json': { schema: 'animastor.behaviour-globals/1', defaults: { max_per_scene: 2 }, rules: [] },
        'characters/narrator.json': { schema: 'animastor.character/1', id: 'narrator', role: 'narrator', voice: { timbre: 'Deep.' } },
        [`chapters/${CH}.json`]: { chapter_id: CH, scenes: [{ scene_id: 'sc-3b8e0f11', type: 'narration', audio: { voice: 'narrator' }, units: [unit] }] },
    };
    const zip = new AdmZip();
    for (const [name, obj] of Object.entries(files)) zip.addFile(name, Buffer.from(JSON.stringify(obj), 'utf8'));
    return zip.toBuffer();
}

describe('VBook 5 step 4c §7 / E.5 — .vbook import seeds layer_config once, writes no chunks', function () {
    this.timeout(20000);
    let sandbox, savedBooks, savedOut, server, base, redis, authContext, savedAllowed;
    const placeholderCalls = [];
    // решение 23 (10.12): an import leaves no silent placeholder in the output tree
    const placeholderFiles = () => {
        const out = [];
        const walk = (d) => {
            if (!fs.existsSync(d)) return;
            for (const e of fs.readdirSync(d, { withFileTypes: true })) {
                const f = path.join(d, e.name);
                if (e.isDirectory()) walk(f);
                else if (/\.(mp3|placeholder\.json)$/.test(e.name)) out.push(f);
            }
        };
        walk(config.OUTPUT_DIR);
        return out;
    };
    const chunkKeys = async () => (await redis.scan('0', 'MATCH', `animastor:chunk*${BOOK}*`, 'COUNT', 1000))[1];
    const seeds = [];
    const persisted = [];

    before(async () => {
        sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'v5-import-lc-'));
        savedBooks = config.BOOKS_DIR;
        config.BOOKS_DIR = path.join(sandbox, 'books');
        fs.mkdirSync(config.BOOKS_DIR, { recursive: true });
        savedOut = config.OUTPUT_DIR;
        config.OUTPUT_DIR = path.join(sandbox, 'output');
        fs.mkdirSync(config.OUTPUT_DIR, { recursive: true });
        configureBooksRoot(() => config.BOOKS_DIR);
        redis = createMockRedis();
        // the ownership of a re-imported book is PG's question (books row);
        // this test is about layer_config and Redis — every import is allowed
        authContext = require('../src/middleware/auth-context');
        savedAllowed = authContext.importBookAllowed;
        authContext.importBookAllowed = async () => ({ allowed: true });
        const app = express();
        app.use((req, _res, next) => { req.user = { user_id: 'v5-import-lc-test' }; next(); });
        registerImportRoutes(app, redis, {
            utils: { log: () => {} }, config, audio: null, image: null, video: null,
            book: bookModule, storage: { postgres: { query: async () => ({ rows: [] }) } },
            txtImporter: null, lazyBook, genSessionRepo: { markFirstWindowCompleted: async () => {} },
            bookSourceRepo: { findOwnedByHash: async () => [], findByBookId: async () => null, deleteByBookId: async () => {}, registerSource: async () => {} },
            workspaceOwnership: { defaultWorkspace: async () => null, resolveWorkspaceForBook: async () => {} },
            // a spy: решение 23 — the import must not call it even when handed in
            placeholderAudio: { ensureAllPlaceholderAudio: async (...a) => { placeholderCalls.push(a); return { created: 0, skipped: 0 }; } },
            layerConfig: { seed: async (bookId, raw) => { seeds.push({ bookId, raw }); return raw; } },
            // §5: a NEW book goes through book-persist (every scene / page added)
            bookPersist: { syncNew: async (bookId, after, opts) => { persisted.push({ bookId, scenes: after.chapters.flatMap((c) => c.scenes.map((x) => x.scene_id)), opts }); return { dirty_scenes: [{}], errors: [] }; } },
            genScope: null, getBookWindowStatus: null, cleanupService: null, bookDiff: null,
            windowGenerator: null, iuRepo: null, cleanBookRedisKeys: null,
            buildIdsOfOtherBooks: async () => new Set(),
        });
        authContext.importBookAllowed = savedAllowed;
        await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
        base = `http://127.0.0.1:${server.address().port}`;
    });

    after(async () => {
        if (server) await new Promise((r) => server.close(r));
        config.BOOKS_DIR = savedBooks;
        config.OUTPUT_DIR = savedOut;
        configureBooksRoot(() => config.BOOKS_DIR);
        fs.rmSync(sandbox, { recursive: true, force: true });
    });

    async function upload() {
        const fd = new FormData();
        fd.append('file', new Blob([archive()], { type: 'application/zip' }), `${BOOK}.vbook`);
        const r = await fetch(`${base}/api/v1/book/import`, { method: 'POST', body: fd });
        return { status: r.status, body: await r.json() };
    }

    it('first import: seed(book, archive layer_config); book.json has none; Redis = window counters only', async () => {
        const r = await upload();
        expect(r.status, JSON.stringify(r.body)).to.equal(200);
        expect(r.body.was_existing).to.equal(false);
        expect(seeds).to.deep.equal([{ bookId: BOOK, raw: LC }]);
        expect(persisted).to.deep.equal([{ bookId: BOOK, scenes: ['sc-3b8e0f11'], opts: { tag: 'UNIFIED-IMPORT' } }]);
        const onDisk = JSON.parse(fs.readFileSync(path.join(config.BOOKS_DIR, BOOK, 'book.json'), 'utf8'));
        expect(onDisk).to.not.have.property('layer_config');
        expect(await chunkKeys()).to.deep.equal([]);
        expect(String(await redis.get(config.BOOK_SCENE_TOTAL(BOOK)))).to.equal('1');
        expect(placeholderCalls, 'решение 23: no placeholder audio').to.deep.equal([]);
        expect(placeholderFiles()).to.deep.equal([]);
    });

    it('re-import of the same book: the PG row is kept (no second seed); still no chunk records', async () => {
        const r = await upload();
        expect(r.status, JSON.stringify(r.body)).to.equal(200);
        expect(r.body.was_existing).to.equal(true);
        expect(seeds).to.have.length(1);
        expect(persisted, 'a re-import keeps the book: nothing to sync').to.have.length(1);
        expect(await chunkKeys()).to.deep.equal([]);
        expect(String(await redis.get(config.BOOK_SCENE_TOTAL(BOOK)))).to.equal('1');
        await new Promise((r) => setTimeout(r, 50));   // the old re-import placeholders ran in setImmediate
        expect(placeholderCalls, 'решение 23: no placeholder audio').to.deep.equal([]);
        expect(placeholderFiles()).to.deep.equal([]);
    });
});
