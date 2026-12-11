// ======================================================
// VBook 5 step 4c §8 — DELETE /book/:id/cache: after the clear nothing is ready
// ======================================================
// The cache teardown removes the files, scene_assets, the gen_* rows of the
// book (purge of the book deletion: no «done» job survives) and the book
// video merge lock. The readiness of every element afterwards: not ready.
// Real test PG (*_test), mock Redis, hash ports of the readiness fixture.

'use strict';

require('./vbook-test-bindings.cjs');
const { expect } = require('chai');
const crypto = require('crypto');
const express = require('express');
const fs = require('fs');
const os = require('os');
const path = require('path');

const config = require('../src/config/runtime-config');
const storage = require('../src/storage');
const book = require('../src/book');
const lazyBook = require('../src/book/lazy-book');
const genTargets = require('../src/orchestration-v2/gen-targets');
const { artifactNaming } = require('@animastor/generation');
const { createReadiness } = require('../src/services/readiness');
const sceneAssetsRepo = require('../src/storage/postgres/repositories/scene-assets-repo');
const createBookRedis = require('../src/helpers/book-redis.cjs');
const registerCacheRoutes = require('../src/routes/book/cache-routes.cjs');
const { createMockRedis } = require('./mocks/redis-mock');
const { createV5Book } = require('./helpers/vbook-v5-fixture');
const { fakePorts } = require('./helpers/readiness-fixture');

const q = (sql, params) => storage.postgres.query(sql, params);
const n = async (sql, params) => Number((await q(sql, params)).rows[0].n);

describe('VBook 5 step 4c §8 — cache clear: nothing is ready afterwards', function () {
    this.timeout(20000);
    let sandbox, prev, bookId, loaded, buildId, readiness, redis, server, base, ports;
    const cmd = crypto.randomUUID();
    const ws = crypto.randomUUID();
    const user = crypto.randomUUID();
    const out = (name) => path.join(config.OUTPUT_DIR, buildId, name);

    async function cleanupRows() {
        if (!bookId) return;
        await q('DELETE FROM gen_commands WHERE book_id = $1', [bookId]).catch(() => {});
        await q('DELETE FROM scene_assets WHERE book_id = $1', [bookId]).catch(() => {});
    }

    before(async () => {
        sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'v5-cache-'));
        prev = { books: config.BOOKS_DIR, output: config.OUTPUT_DIR };
        config.BOOKS_DIR = path.join(sandbox, 'books');
        config.OUTPUT_DIR = path.join(sandbox, 'output');
        fs.mkdirSync(config.BOOKS_DIR);
        bookId = createV5Book(lazyBook);
        loaded = book.loadBook(bookId);
        buildId = loaded.manifest.build_id;
        fs.mkdirSync(path.join(config.OUTPUT_DIR, buildId), { recursive: true });
        ports = fakePorts();
        readiness = createReadiness({
            book, ...ports,
            loadAssets: (b, build) => sceneAssetsRepo.listLayerAssetsOfBuild(b, build),
            db: () => storage.postgres.getPool(),
            outputDir: config.OUTPUT_DIR, artifactNaming,
            segments: require('../src/audio/segments'),
            marker: require('../src/audio/placeholder-marker'),
            probe: async () => 0, pageHold: () => 5, estimate: async () => 0,
        });

        // two scenes accepted (audio ready, real rows) + one done job each
        await q(`INSERT INTO gen_commands (command_id, workspace_id, user_id, book_id, kind, scope, layers)
            VALUES ($1, $2, $3, $4, 'regenerate', '{"level":"book"}'::jsonb, ARRAY['audio'])`, [cmd, ws, user, bookId]);
        const scenes = genTargets.genEntries(book, loaded).filter((e) => !genTargets.isPageEntry(e)).slice(0, 2);
        for (const s of scenes) {
            const f = out(artifactNaming.sceneAudioName(bookId, s.chapter_id, s.scene_id));
            fs.writeFileSync(f, 'mp3');
            await q(`INSERT INTO scene_assets (book_id, build_id, chapter_id, scene_id, asset_type, status, scene_hash, path, duration_sec, sha256)
                VALUES ($1, $2, $3, $4, 'audio', 'ready', $5, $6, 3.5, $7)`,
            [bookId, buildId, s.chapter_id, s.scene_id, ports.audioPorts._sceneUnits(loaded, s)[0].scene_hash, f, 'ab'.repeat(32)]);
            await q(`INSERT INTO gen_jobs (command_id, workspace_id, user_id, book_id, chapter_id, scene_id, unit_key, kind, executor, layer, build_id, status)
                VALUES ($1, $2, $3, $4, $5, $6, 'merge', 'audio_merge', 'local', 'audio', $7, 'done')`,
            [cmd, ws, user, bookId, s.chapter_id, s.scene_id, buildId]);
        }
        redis = createMockRedis();
        await redis.set(`animastor:video-book-merge-lock:${bookId}`, buildId);
        await redis.set(`animastor:book-scenes:${bookId}:next`, '22');

        const app = express();
        registerCacheRoutes(app, {
            redis, config, storage,
            cleanBookRedisKeys: createBookRedis(redis).cleanBookRedisKeys,
            purgeAssistantForBook: async () => {},
            orchV2: { cancelBook: async () => ({ commands_cancelled: 0, jobs_cancelled: 0 }) },
            purgeGenV2: async (b) => {
                const r = await require('@animastor/orchestration').gen.purgeBook(storage.postgres.getPool(), b);
                return { ...r, incoming_removed: 0 };
            },
            getBookManifest: () => loaded.manifest,
            log: () => {},
        });
        await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
        base = `http://127.0.0.1:${server.address().port}`;
    });

    after(async () => {
        if (server) await new Promise((resolve) => server.close(resolve));
        await cleanupRows();
        config.BOOKS_DIR = prev.books;
        config.OUTPUT_DIR = prev.output;
        fs.rmSync(sandbox, { recursive: true, force: true });
    });

    const readyCount = async () => {
        const view = await readiness.forBook(bookId, { loaded: book.loadBook(bookId) });
        let ready = 0;
        for (const e of view.entries) {
            const it = await view.item(e.chapter_id, e.scene_id);
            for (const l of ['audio', 'image', 'video']) if (it[l].state === 'ready') ready += 1;
        }
        return ready;
    };

    it('before: two scenes ready, two done jobs, the merge lock is held', async () => {
        expect(await readyCount()).to.equal(2);
        expect(await n('SELECT count(*) AS n FROM gen_jobs WHERE book_id = $1', [bookId])).to.equal(2);
    });

    it('DELETE /cache: files, scene_assets, gen_* rows, merge lock and window gone; nothing is ready; the book, refs/ and voices/ stay', async () => {
        // IMAGE_REFERENCES §6.1 / VOICE_REFERENCES: pinned portraits and voices live as long as the book
        const keep = [out('refs/images/yura/base.m-1-1.png'), out('refs/images/yura/base.m-1-1.json'), out('voices/v1/ref.wav')];
        for (const f of keep) { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, 'x'); }
        const r = await fetch(`${base}/api/v1/book/${bookId}/cache`, { method: 'DELETE' });
        const body = await r.json();
        expect(r.status).to.equal(200);
        expect(body).to.include({ cleared: true, gen_rows_purged: true });
        expect(await readyCount()).to.equal(0);
        expect(await n('SELECT count(*) AS n FROM scene_assets WHERE book_id = $1', [bookId])).to.equal(0);
        expect(await n('SELECT count(*) AS n FROM gen_jobs WHERE book_id = $1', [bookId])).to.equal(0);
        expect(await n('SELECT count(*) AS n FROM gen_commands WHERE book_id = $1', [bookId])).to.equal(0);
        expect(await redis.get(`animastor:video-book-merge-lock:${bookId}`)).to.equal(null);
        expect(await redis.get(`animastor:book-scenes:${bookId}:next`)).to.equal(null);
        expect(book.loadBook(bookId), 'the book text survives').to.be.an('object');
        for (const f of keep) expect(fs.existsSync(f), `${f} survives the cache clear`).to.equal(true);
        expect(fs.readdirSync(path.join(config.OUTPUT_DIR, buildId)).sort()).to.deep.equal(['refs', 'voices']);
    });
});
