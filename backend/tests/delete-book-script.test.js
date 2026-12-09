// =====================================================
// scripts/delete-book.cjs — the deletion cascade from the command line (V5 step 6 C.4)
// =====================================================
// A VBook 4 book (the v5 backend refuses to open it) with a bundle, a snapshot,
// build output, PG rows and Redis keys, plus a neighbour book that must stay:
//   - --dry-run reads only: prints vbook_version 4, the PG counts, the Redis keys,
//     the output entries — and nothing changes;
//   - --yes runs deleteBook(): bundle, snapshot, this book's output files, PG rows
//     and Redis keys are gone (the re-armed cancel signal stays, by design);
//     the neighbour is untouched.
// Real test PG / Redis (PG_DB=*_test, guarded by test-db-safety.cjs).

'use strict';

const { expect } = require('chai');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const Redis = require('ioredis');
const infraEnv = require('../src/config/infra-env');
const { query } = require('../src/storage/postgres/database');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'delete-book.cjs');

describe('scripts/delete-book.cjs (V5 step 6 C.4)', function () {
    this.timeout(30000);
    const stamp = Date.now();
    const victim = `v4_del_${stamp}`;
    const neighbour = `v4_keep_${stamp}`;
    let root; let books; let output; let redis;

    function makeV4Book(id) {
        const dir = path.join(books, id);
        fs.mkdirSync(path.join(dir, 'chapters'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ vbook_version: 4, book_id: id, build_id: `build_${id}` }));
        fs.writeFileSync(path.join(dir, 'book.json'), JSON.stringify({ book_id: id, title: id, structure: { chapters_order: ['ch-00000001.json'] } }));
        fs.writeFileSync(path.join(dir, 'chapters', 'ch-00000001.json'), JSON.stringify({ chapter_id: 'ch-00000001', chapter_title: 'Обложка', type: 'cover', scenes: [] }));
        fs.writeFileSync(path.join(books, `${id}.snapshot.json`), '{}');
        const out = path.join(output, `build_${id}`);
        fs.mkdirSync(out, { recursive: true });
        fs.writeFileSync(path.join(out, `${id}_ch-00000001_sc-00000001.mp3`), 'x');
    }
    const env = () => ({ ...process.env, BOOKS_DIR: books, OUTPUT_DIR: output, DATA_ROOT: root });
    const run = (...a) => execFileSync(process.execPath, [SCRIPT, ...a], { env: env(), encoding: 'utf8' });
    const count = async (t, id) => (await query(`SELECT count(*)::int AS n FROM ${t} WHERE book_id = $1`, [id])).rows[0].n;

    before(async () => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'delete-book-script-'));
        books = path.join(root, 'books'); output = path.join(root, 'output');
        fs.mkdirSync(books); fs.mkdirSync(output);
        redis = new Redis(infraEnv.redisOptions());
        for (const id of [victim, neighbour]) {
            makeV4Book(id);
            await query('INSERT INTO books (book_id, title) VALUES ($1, $1)', [id]);
            await query('INSERT INTO scenes (scene_id, chapter_id, book_id, build_id) VALUES ($1, $2, $3, $4)', ['sc-00000001', 'ch-00000001', id, `build_${id}`]);
            await query('INSERT INTO ai_chat_sessions (id, book_id) VALUES ($1, $2)', [`s_${id}`, id]);
            await redis.set(`animastor:book-scenes:${id}:total`, '3');
            await redis.sadd(`animastor:chunks:${id}`, `${id}_ch_sc`);
        }
    });
    after(async () => {
        for (const id of [victim, neighbour]) {
            for (const t of ['ai_chat_sessions', 'scenes', 'books']) await query(`DELETE FROM ${t} WHERE book_id = $1`, [id]);
            const keys = await redis.keys(`animastor:*${id}*`);
            if (keys.length) await redis.del(...keys);
        }
        await redis.quit();
        fs.rmSync(root, { recursive: true, force: true });
    });

    it('--dry-run reads only: the plan names version 4, PG rows, Redis keys, output entries; nothing changes', async () => {
        const out = JSON.parse(run(victim, '--dry-run'));
        expect(out.mode).to.equal('dry-run');
        const p = out.plan[0];
        expect(p.book_id).to.equal(victim);
        expect(p.bundle).to.include({ exists: true, vbook_version: 4, build_id: `build_${victim}`, snapshot: true });
        expect(p.pg).to.include({ books: 1, scenes: 1, ai_chat_sessions: 1 });
        expect(p.redis_keys).to.include.members([`animastor:book-scenes:${victim}:total`, `animastor:chunks:${victim}`]);
        expect(p.output[0]).to.include({ build_id: `build_${victim}`, of_this_book: 1 });
        expect(fs.existsSync(path.join(books, victim))).to.equal(true);
        expect(await count('books', victim)).to.equal(1);
        expect(await redis.exists(`animastor:chunks:${victim}`)).to.equal(1);
    });

    it('no ids / unknown flag → usage, exit 2', () => {
        expect(() => run('--dry-run')).to.throw().with.property('status', 2);
        expect(() => run(victim, '--force')).to.throw().with.property('status', 2);
        expect(() => run('../etc', '--dry-run')).to.throw().with.property('status', 2);
    });

    it('--yes: the cascade removes the v4 book everywhere; the neighbour stays', async () => {
        const lines = run(victim, '--yes').trim().split('\n');
        const result = JSON.parse(lines[lines.length - 1]);
        expect(result).to.deep.include({ book_id: victim, deleted: true, bundle_left: false, pg_left: {}, redis_left: [] });
        expect(fs.existsSync(path.join(books, victim))).to.equal(false);
        expect(fs.existsSync(path.join(books, `${victim}.snapshot.json`))).to.equal(false);
        expect(fs.existsSync(path.join(output, `build_${victim}`, `${victim}_ch-00000001_sc-00000001.mp3`))).to.equal(false);
        for (const t of ['books', 'scenes', 'ai_chat_sessions']) expect(await count(t, victim), t).to.equal(0);
        // neighbour untouched
        expect(fs.existsSync(path.join(books, neighbour, 'manifest.json'))).to.equal(true);
        expect(fs.existsSync(path.join(output, `build_${neighbour}`, `${neighbour}_ch-00000001_sc-00000001.mp3`))).to.equal(true);
        for (const t of ['books', 'scenes', 'ai_chat_sessions']) expect(await count(t, neighbour), t).to.equal(1);
        expect(await redis.exists(`animastor:chunks:${neighbour}`)).to.equal(1);
    });
});
