// ======================================================
// VBook 5 step 4c §5 — book-persist: the assistant saves like the editor
// ======================================================
// assistantPorts.persistBook goes through services/book-persist: save → diff →
// reconcile → versions → dirty units → purge of removed scenes / pages.
//   - the assistant deletes a scene → its files, its PG rows and its Redis
//     leftovers are gone, nothing of the other scenes is touched;
//   - the assistant edits a unit text → the storyboard shows the new text
//     (JSON), the scene's ready audio is stale (readiness), it is dirty in PG;
//   - a new book (.vbook import) → syncNew: every scene / page added, PG rows;
//   - a next TXT bootstrap window → sync(before, after) around the write.
// Real test PG (*_test), mock Redis, real entity-cleanup / book-diff /
// book-sync; hash ports of the readiness fixture.

'use strict';

require('./vbook-test-bindings.cjs');
const { expect } = require('chai');
const express = require('express');
const fs = require('fs');
const os = require('os');
const path = require('path');

const config = require('../src/config/runtime-config');
const storage = require('../src/storage');
const book = require('../src/book');
const lazyBook = require('../src/book/lazy-book');
const utils = require('../src/helpers/utils.cjs');
const genTargets = require('../src/orchestration-v2/gen-targets');
const { artifactNaming } = require('@animastor/generation');
const sceneAssetsRepo = require('../src/storage/postgres/repositories/scene-assets-repo');
const { createReadiness } = require('../src/services/readiness');
const { createBookPersist } = require('../src/services/book-persist.cjs');
const { stampRevs } = require('../../packages/animastor-editor/src/index.cjs');
const { createAssistantPorts } = require('../src/services/assistant-ports.cjs');
const { createPlayerModel, createPlayerRoutes } = require('@animastor/player');
const { createMockRedis } = require('./mocks/redis-mock');
const { createV5Book } = require('./helpers/vbook-v5-fixture');
const { fakePorts } = require('./helpers/readiness-fixture');

const q = (sql, params) => storage.postgres.query(sql, params);
const n = async (sql, params) => Number((await q(sql, params)).rows[0].n);
const quiet = { ...utils, log: () => {} };

describe('VBook 5 step 4c §5 — assistant edits go through book-persist', function () {
    this.timeout(20000);
    let sandbox, prev, bookId, buildId, redis, ports, readiness, assistant, server, base, bookPersist;
    const out = (name) => path.join(config.OUTPUT_DIR, buildId, name);
    const scenesOf = (b) => genTargets.genEntries(book, b).filter((e) => !genTargets.isPageEntry(e));

    async function accept(loaded, s) {
        const f = out(artifactNaming.sceneAudioName(bookId, s.chapter_id, s.scene_id));
        fs.writeFileSync(f, 'mp3');
        await q(`INSERT INTO scene_assets (book_id, build_id, chapter_id, scene_id, asset_type, status, scene_hash, path, duration_sec, sha256)
            VALUES ($1, $2, $3, $4, 'audio', 'ready', $5, $6, 4.0, $7)`,
        [bookId, buildId, s.chapter_id, s.scene_id, ports.audioPorts._sceneUnits(loaded, s)[0].scene_hash, f, 'cd'.repeat(32)]);
    }

    before(async () => {
        sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'v5-persist-'));
        prev = { books: config.BOOKS_DIR, output: config.OUTPUT_DIR };
        config.BOOKS_DIR = path.join(sandbox, 'books');
        config.OUTPUT_DIR = path.join(sandbox, 'output');
        fs.mkdirSync(config.BOOKS_DIR);
        bookId = createV5Book(lazyBook);
        const loaded = book.loadBook(bookId);
        buildId = loaded.manifest.build_id;
        fs.mkdirSync(path.join(config.OUTPUT_DIR, buildId), { recursive: true });
        ports = fakePorts();
        for (const s of scenesOf(loaded).slice(0, 3)) await accept(loaded, s);

        redis = createMockRedis();
        const bookDiff = require('../src/services/book-diff.cjs')(redis, config, { book, utils: quiet });
        const entityCleanup = require('../src/services/entity-cleanup.cjs')(redis, config, { utils: quiet, storage, bookDiff, book });
        bookPersist = createBookPersist({
            stampRevs, book, bookDiff, bookSync: storage.bookSync, sceneAssetsRepo, purge: entityCleanup });
        assistant = createAssistantPorts({
            bookModel: { loadBook: (id) => book.loadBook(id) },
            book, lazyBook,
            bundleValidator: require('../src/book/bundle-validator.cjs'),
            providerGateway: { chat: { resolveProvider: async () => null, sourceToken: () => 'x' } },
            chatEngine: {},
            sessionRepo: require('../src/storage/postgres/repositories/chat-session-repo'),
            urlSafety: { safeFetch: async () => { throw new Error('no network in tests'); } },
            sharedPool: { runSharedInference: async () => null, describeSharedError: () => '' },
            log: () => {},
            bookPersist,
        });
        readiness = createReadiness({
            book, ...ports,
            loadAssets: (b, build) => sceneAssetsRepo.listLayerAssetsOfBuild(b, build),
            db: () => storage.postgres.getPool(),
            outputDir: config.OUTPUT_DIR, artifactNaming,
            segments: require('../src/audio/segments'),
            marker: require('../src/audio/placeholder-marker'),
            probe: async () => 0, pageHold: () => 5, estimate: async () => 0,
        });
        const app = express();
        createPlayerRoutes(app, null, {
            utils: quiet,
            iuRepo: { getImageUnitsForScene: async () => [] },
            playerModel: createPlayerModel({ bookModel: require('../src/book/book-model.cjs') }),
            image: {}, outputRoot: config.OUTPUT_DIR,
            playerPorts: { computeVideoStartMs: async () => {} },
            getBookWindowStatus: async () => ({}),
            readiness,
            bookProjections: {
                findSceneRuntimeData: book.findSceneRuntimeData, collectSceneUnits: book.collectSceneUnits,
                collectPlaybackOrder: book.collectPlaybackOrder, findPage: book.findPage,
            },
            pageHoldSeconds: 5,
        });
        await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
        base = `http://127.0.0.1:${server.address().port}`;
    });

    after(async () => {
        if (server) await new Promise((resolve) => server.close(resolve));
        for (const t of ['scene_assets', 'scenes', 'image_units']) await q(`DELETE FROM ${t} WHERE book_id = ANY($1::text[])`, [[bookId, `${bookId}_new`, `${bookId}_win`]]).catch(() => {});
        config.BOOKS_DIR = prev.books;
        config.OUTPUT_DIR = prev.output;
        fs.rmSync(sandbox, { recursive: true, force: true });
    });

    it('the assistant deletes a scene: JSON, files, PG rows and Redis leftovers of THAT scene are gone', async () => {
        const working = book.loadBook(bookId);
        const [keep, gone] = scenesOf(working);
        const ch = working.chapters.find((c) => c.chapter_id === gone.chapter_id);
        expect(ch.scenes.length).to.be.above(1);
        await redis.set(`animastor:chunk:${bookId}_${gone.chapter_id}_${gone.scene_id}_0001`, '{}');
        await redis.sadd(`animastor:chunks:${bookId}`, `${bookId}_${gone.chapter_id}_${gone.scene_id}_0001`);
        ch.scenes = ch.scenes.filter((s) => s.scene_id !== gone.scene_id);

        const r = await assistant.persistBook(bookId, working);
        expect(r).to.include({ mode: 'bundle', removed: 1, purged: 1 });

        const after = book.loadBook(bookId);
        expect(scenesOf(after).map((s) => s.scene_id)).to.not.include(gone.scene_id);
        expect(fs.existsSync(out(artifactNaming.sceneAudioName(bookId, gone.chapter_id, gone.scene_id))), 'file').to.equal(false);
        expect(await n('SELECT count(*) AS n FROM scene_assets WHERE book_id = $1 AND scene_id = $2', [bookId, gone.scene_id]), 'PG').to.equal(0);
        expect(await redis.get(`animastor:chunk:${bookId}_${gone.chapter_id}_${gone.scene_id}_0001`), 'Redis').to.equal(null);
        // the other scene is intact
        expect(fs.existsSync(out(artifactNaming.sceneAudioName(bookId, keep.chapter_id, keep.scene_id)))).to.equal(true);
        expect(await n(`SELECT count(*) AS n FROM scene_assets WHERE book_id = $1 AND scene_id = $2 AND status = 'ready'`, [bookId, keep.scene_id])).to.equal(1);
    });

    it('the assistant edits a unit text: the storyboard shows it (JSON); the ready audio is stale; the scene is dirty', async () => {
        const working = book.loadBook(bookId);
        const target = scenesOf(working)[0];
        const view0 = await readiness.forBook(bookId);
        expect((await view0.get(target.chapter_id, target.scene_id, 'audio')).state).to.equal('ready');
        const unit = book.collectSceneUnits(target.payload)[0];
        const NEW = 'Совсем новый текст первого юнита от ассистента.';
        const sc = working.chapters.find((c) => c.chapter_id === target.chapter_id).scenes.find((s) => s.scene_id === target.scene_id);
        const u = book.collectSceneUnits(sc).find((x) => String(x.id) === String(unit.id));
        u.text = NEW;

        const r = await assistant.persistBook(bookId, working);
        expect(r.dirty_scenes).to.be.at.least(1);
        // the rev of the edited scene grows, the others keep theirs (EDITOR_LAYOUT_V2 §6.3)
        const revs = Object.fromEntries(book.loadBook(bookId).chapters.flatMap((c) => c.scenes).map((x) => [x.scene_id, x.rev || 0]));
        expect(Object.entries(revs).filter(([, rev]) => rev > 0)).to.deep.equal([[target.scene_id, 1]]);

        const sb = await (await fetch(`${base}/api/v1/scene/${bookId}/${target.chapter_id}/${target.scene_id}/storyboard`)).json();
        expect(sb.ius.find((x) => x.unit_id === String(unit.id)).text).to.equal(NEW);
        const view = await readiness.forBook(bookId);
        expect((await view.get(target.chapter_id, target.scene_id, 'audio')).state).to.equal('stale');
        expect(await n(`SELECT count(*) AS n FROM scene_assets WHERE book_id = $1 AND scene_id = $2 AND status = 'stale'`, [bookId, target.scene_id])).to.equal(1);
        expect(await n('SELECT count(*) AS n FROM scenes WHERE book_id = $1 AND scene_id = $2 AND is_dirty', [bookId, target.scene_id])).to.equal(1);
    });

    it('a NEW book (.vbook import): syncNew → every scene and page is added, PG scene rows with hashes', async () => {
        const id = `${bookId}_new`;
        const src = book.loadBook(bookId);
        const entries = genTargets.genEntries(book, src);
        const r = await bookPersist.syncNew(id, src, { tag: 'IMPORT' });
        expect(r.errors).to.deep.equal([]);
        expect(r.removed).to.deep.equal([]);
        expect(r.dirty_scenes.filter((d) => d.reason === 'added').map((d) => `${d.chapter_id}/${d.scene_id}`).sort())
            .to.deep.equal(entries.map((e) => `${e.chapter_id}/${e.scene_id}`).sort());
        const rows = await n('SELECT count(*) AS n FROM scenes WHERE book_id = $1', [id]);
        expect(rows, 'a scenes row per scene and page').to.equal(entries.length);
    });

    it('a next bootstrap window (TXT) goes through book-persist: sync(before, after) sees the appended scene', async () => {
        const txtImporter = require('../src/services/txt-importer');
        const agentPath = require.resolve('../src/services/agent-service');
        const savedAgent = require.cache[agentPath];
        const calls = [];
        const id = bookId; // the window writes into the test book
        const before = book.loadBook(id);
        const [first] = scenesOf(before);
        require.cache[agentPath] = { id: agentPath, filename: agentPath, loaded: true, exports: {
            // the window: one scene of the first chapter is gone, one scene is appended
            bootstrapNextWindow: async () => {
                const b = book.loadBook(id);
                const ch = b.chapters.find((c) => c.chapter_id === first.chapter_id);
                const added = JSON.parse(JSON.stringify(ch.scenes[0]));
                added.scene_id = 'sc-0f0f0f0f';
                ch.scenes.push(added);
                book.saveBookBundle(b);
                return { bookId: id, added_scenes: 1 };
            },
        } };
        txtImporter.setBookPersist({
            sync: async (bid, b4, after, opts) => { calls.push({ bid, opts, diff: require('../src/services/book-diff.cjs')(redis, config, { book, utils: quiet }).computeBookDiff(b4, after) }); return { errors: [] }; },
            syncNew: async () => { throw new Error('the book already has chapters'); },
        }, { loadBook: (x) => book.loadBook(x) });
        try {
            const lazy = require('../src/book/lazy-book');
            const savedDraft = lazy.loadDraftBook;
            lazy.loadDraftBook = (x) => ({ ...(savedDraft(x) || {}), sourceText: 'текст' });
            try {
                await txtImporter.bootstrapNextWindowUnderLock(id, null, null, redis);
            } finally {
                lazy.loadDraftBook = savedDraft;
            }
        } finally {
            txtImporter.setBookPersist(null);
            if (savedAgent) require.cache[agentPath] = savedAgent; else delete require.cache[agentPath];
        }
        expect(calls).to.have.length(1);
        expect(calls[0]).to.include({ bid: id });
        expect(calls[0].opts).to.deep.equal({ tag: 'NEXT-WINDOW' });
        expect(calls[0].diff.dirty_scenes.filter((d) => d.reason === 'added').map((d) => d.scene_id)).to.deep.equal(['sc-0f0f0f0f']);
    });

    it('the first bootstrap window (TXT): partial scenes of a failed attempt are `removed` in the diff (purged), the new ones added', async () => {
        const txtImporter = require('../src/services/txt-importer');
        const agentPath = require.resolve('../src/services/agent-service');
        const savedAgent = require.cache[agentPath];
        const id = createV5Book(lazyBook);
        const mp = path.join(config.BOOKS_DIR, id, 'manifest.json');
        const m = JSON.parse(fs.readFileSync(mp, 'utf8'));
        m.state = lazyBook.BookState.RAW_IMPORTED; // a failed attempt left chapters behind
        fs.writeFileSync(mp, JSON.stringify(m, null, 2));
        const before = book.loadBook(id);
        const keep = before.chapters[0];
        const calls = [];
        require.cache[agentPath] = { id: agentPath, filename: agentPath, loaded: true, exports: {
            // this run writes the first chapter again (its scenes get new ids)
            bootstrapWithAgent: async () => {
                const b = JSON.parse(JSON.stringify(before));
                b.chapters = [b.chapters[0]];
                b.chapters[0].scenes = b.chapters[0].scenes.map((sc, i) => ({ ...sc, scene_id: `sc-1000000${i}` }));
                b.book.structure.chapters_order = [`${keep.chapter_id}.json`];
                book.saveBookBundle(b);
                return { bookId: id };
            },
        } };
        txtImporter.setBookPersist({
            sync: async (bid, b4, after, opts) => { calls.push({ opts, diff: require('../src/services/book-diff.cjs')(redis, config, { book, utils: quiet }).computeBookDiff(b4, after) }); return { errors: [] }; },
            syncNew: async () => { throw new Error('before has chapters'); },
        }, { loadBook: (x) => book.loadBook(x) });
        const savedDraft = lazyBook.loadDraftBook;
        lazyBook.loadDraftBook = (x) => ({ ...(savedDraft(x) || {}), sourceText: 'текст' });
        try {
            await txtImporter.bootstrapImportedTextUnderLock(id, null, null, redis);
        } finally {
            lazyBook.loadDraftBook = savedDraft;
            txtImporter.setBookPersist(null);
            if (savedAgent) require.cache[agentPath] = savedAgent; else delete require.cache[agentPath];
        }
        expect(calls).to.have.length(1);
        expect(calls[0].opts).to.deep.equal({ tag: 'BOOTSTRAP' });
        const of = (reason) => calls[0].diff.dirty_scenes.filter((d) => d.reason === reason && d.chapter_id !== '_pages').map((d) => d.scene_id).sort();
        const partial = before.chapters.flatMap((c) => c.scenes.map((x) => x.scene_id)).sort();
        expect(of('removed')).to.deep.equal(partial);
        expect(of('added')).to.deep.equal(keep.scenes.map((_, i) => `sc-1000000${i}`).sort());
    });
});
