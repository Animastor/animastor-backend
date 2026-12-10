#!/usr/bin/env node
// ======================================================
// delete-book — the book deletion cascade from the command line
// ======================================================
// VBook 5 step 6 (C.4): the books of VBook 4 cannot be opened by a v5 backend
// (409 unsupported_vbook_version), and DELETE /api/v1/book/:id needs a session
// of the book's owner. This script runs the SAME cascade as the route —
// services/book-deletion.cjs deleteBook(), wired as backend.cjs wires it
// (book bundle + snapshot, build output of this book only, Redis book keys,
// PG rows incl. gen_* and assistant sessions) — for the named book ids.
//
//   node scripts/delete-book.cjs <book_id> [<book_id> …] --dry-run
//   node scripts/delete-book.cjs <book_id> [<book_id> …] --yes
//
// --dry-run (default when --yes is absent): reads only — the bundle (version,
// build id), PG row counts per table, Redis keys, build output entries that
// name the book; prints the plan. --yes: runs deleteBook() and checks that the
// bundle, the PG rows and the Redis keys are gone.
// Inside the prod container: docker exec animastor-backend node scripts/delete-book.cjs …
// Never deletes a book that is not named; never runs without explicit ids.
'use strict';

const fs = require('fs');
const path = require('path');

const args = process.argv.slice(2);
const YES = args.includes('--yes');
const ids = args.filter((a) => !a.startsWith('--'));
const unknown = args.filter((a) => a.startsWith('--') && a !== '--yes' && a !== '--dry-run');
if (ids.length === 0 || unknown.length) {
    console.error('usage: node scripts/delete-book.cjs <book_id> [<book_id> …] [--dry-run | --yes]');
    process.exit(2);
}
const BOOK_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
for (const id of ids) if (!BOOK_ID_RE.test(id)) { console.error(`invalid book id: ${id}`); process.exit(2); }

const config = require('../src/config/runtime-config');
// the composition root of backend.cjs: the books root of the runtime
require('@animastor/vbook-runtime/books-root').configureBooksRoot(() => config.BOOKS_DIR);
const storage = require('../src/storage');
const Redis = require('ioredis');
const infraEnv = require('../src/config/infra-env');

// Every PG table the cascade deletes by book_id (book-deletion.cjs step 5, plus
// gen_commands / gen_jobs of orchestration v2 and the assistant sessions).
const PG_TABLES = ['image_units', 'scenes', 'book_source', 'agent_sessions', 'book_generation_sessions', 'book_events',
    'scene_assets', 'character_resolution_runs', 'character_window_candidates', 'sentence_resolutions',
    'character_mentions', 'character_aliases', 'storyboard_elements', 'audio_layers', 'book_snapshots',
    'gen_commands', 'gen_jobs', 'ai_chat_sessions', 'books'];

async function pgCounts(bookId) {
    const out = {};
    for (const t of PG_TABLES) {
        try {
            const r = await storage.postgres.query(`SELECT count(*)::int AS n FROM ${t} WHERE book_id = $1`, [bookId]);
            out[t] = r.rows[0].n;
        } catch (e) { out[t] = `n/a (${e.code || e.message})`; }
    }
    return out;
}

async function redisKeys(redis, bookId) {
    const esc = bookId.replace(/[*?[\]\\]/g, '\\$&');
    const keys = new Set();
    for (const pattern of [`*${esc}*`]) {
        let cursor = '0';
        do {
            const [next, batch] = await redis.scan(cursor, 'MATCH', pattern, 'COUNT', 1000);
            cursor = next;
            for (const k of batch) keys.add(k);
        } while (cursor !== '0');
    }
    return [...keys].sort();
}

function bundleInfo(bookId) {
    const dir = path.join(config.BOOKS_DIR, bookId);
    const info = { dir, exists: fs.existsSync(dir), vbook_version: null, build_id: null, snapshot: fs.existsSync(path.join(config.BOOKS_DIR, `${bookId}.snapshot.json`)) };
    try {
        const m = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
        info.vbook_version = m.vbook_version ?? null;
        info.build_id = m.build_id ?? null;
    } catch (_) { /* no manifest */ }
    return info;
}

function outputEntries(bookId, buildIds) {
    const out = [];
    for (const b of buildIds) {
        const dir = path.join(config.OUTPUT_DIR, b);
        let names = [];
        try { names = fs.readdirSync(dir); } catch (_) { continue; }
        out.push({ build_id: b, dir, entries: names.length, of_this_book: names.filter((n) => n.startsWith(`${bookId}_`)).length });
    }
    return out;
}

async function buildIdsOf(bookId, manifestBuild) {
    const ids = new Set(manifestBuild ? [manifestBuild] : []);
    for (const t of ['scenes', 'image_units', 'scene_assets']) {
        try {
            const r = await storage.postgres.query(`SELECT DISTINCT build_id FROM ${t} WHERE book_id = $1 AND build_id IS NOT NULL`, [bookId]);
            for (const row of r.rows) ids.add(row.build_id);
        } catch (_) { /* table absent */ }
    }
    return [...ids];
}

async function main() {
    const redis = new Redis(infraEnv.redisOptions());
    const plan = [];
    for (const bookId of ids) {
        const bundle = bundleInfo(bookId);
        const buildIds = await buildIdsOf(bookId, bundle.build_id);
        plan.push({ book_id: bookId, bundle, pg: await pgCounts(bookId), redis_keys: await redisKeys(redis, bookId), output: outputEntries(bookId, buildIds) });
    }
    console.log(JSON.stringify({ mode: YES ? 'delete' : 'dry-run', books_dir: config.BOOKS_DIR, output_dir: config.OUTPUT_DIR, plan }, null, 2));
    if (!YES) { await redis.quit(); await (storage.postgres.closePool || storage.postgres.close || (async () => {}))(); return 0; }

    // The cascade exactly as backend.cjs wires it.
    const { createBookDeletion } = require('../src/services/book-deletion.cjs');
    const { cleanBookRedisKeys } = require('../src/helpers/book-redis.cjs')(redis);
    const chatRepo = require('../src/storage/postgres/repositories/chat-session-repo');
    const deletion = createBookDeletion({
        book: require('../src/book'), redis, config, storage,
        removeBookArtifacts: (opts) => require('../src/services/book-artifacts.cjs').removeBookArtifacts({
            ...opts, buildScoped: require('../src/utils/build-dir').PRESERVED_ENTRIES,
        }),
        cleanBookRedisKeys,
        log: (...a) => console.log(new Date().toISOString(), ...a),
        agentSessionControl: require('../src/services/agent-session-control').createAgentSessionControl(),
        purgeAssistantForBook: (bookId) => chatRepo.purgeSessionsForBook(bookId),
    });
    deletion.configureOrchV2({
        purgeGenV2: async (bookId) => {
            const gen = require('@animastor/orchestration').gen;
            try { return await gen.purgeBook(storage.postgres.getPool(), bookId); } catch (err) {
                if (err && err.code === '42P01') return { skipped: 'no_gen_tables' };
                throw err;
            }
        },
    });
    let failed = 0;
    for (const bookId of ids) {
        await deletion.deleteBook(bookId);
        const after = { bundle: bundleInfo(bookId).exists, pg: await pgCounts(bookId), redis: await redisKeys(redis, bookId) };
        const leftPg = Object.entries(after.pg).filter(([, n]) => typeof n === 'number' && n > 0);
        // Every key that names the book must be gone (the scan above is `*<id>*`),
        // incl. animastor:vbook-scene-idx:<id> (in bookKeyPatterns since 10.12.2026).
        // Only the cancel signal is re-armed on purpose (TTL 1 h) — not a leftover.
        const leftRedis = after.redis.filter((k) => k !== `animastor:cancelled-workers:${bookId}`);
        const ok = !after.bundle && leftPg.length === 0 && leftRedis.length === 0;
        if (!ok) failed += 1;
        console.log(JSON.stringify({ book_id: bookId, deleted: ok, bundle_left: after.bundle, pg_left: Object.fromEntries(leftPg), redis_left: leftRedis }));
    }
    await redis.quit();
    await (storage.postgres.closePool || storage.postgres.close || (async () => {}))();
    return failed ? 1 : 0;
}

main().then((code) => process.exit(code), (err) => { console.error(err && err.stack || err); process.exit(1); });
