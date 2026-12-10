#!/usr/bin/env node
// ======================================================
// purge-legacy-placeholders — remove silent placeholder leftovers of named books
// ======================================================
// VBook 5 решение 23 (10.12.2026): silent placeholder MP3s are no longer
// produced. Books imported before keep, until this script runs:
//   - files in output/<build_id>/: `<book>_<ch>_<sc>.mp3` + its sidecar
//     `<…>.mp3.placeholder.json` (only MARKED files are touched: the sidecar
//     must exist and be an animastor-placeholder record);
//   - scene_assets rows with status 'placeholder' of the book;
//   - with --synthetic-stale also the synthetic NULL-build 'stale' rows minted
//     by book-sync before 10.12 (build_id, path, sha256, scene_hash all NULL —
//     no artefact behind them).
//
//   node scripts/purge-legacy-placeholders.cjs <book_id> [<book_id> …] [--synthetic-stale] --dry-run
//   node scripts/purge-legacy-placeholders.cjs <book_id> [<book_id> …] [--synthetic-stale] --yes
//
// --dry-run (default): reads only; prints the plan as JSON with the FULL rows
// (keep this output — it is the row backup) and the files.
// --yes: one PG transaction deletes exactly the planned row ids (WHERE id = ANY
// AND book_id AND the same status predicate); the deleted count must equal the
// plan, otherwise ROLLBACK and exit 1. Then the planned files are removed; a
// file whose path is referenced by a non-placeholder scene_assets row is never
// removed. Finally the plan is re-read and must be empty.
// Inside the prod container: docker exec animastor-backend node scripts/purge-legacy-placeholders.cjs …
// Never touches a book that is not named; never runs without explicit ids.
'use strict';

const fs = require('fs');
const path = require('path');

const args = process.argv.slice(2);
const YES = args.includes('--yes');
const SYNTHETIC = args.includes('--synthetic-stale');
const ids = args.filter((a) => !a.startsWith('--'));
const known = new Set(['--yes', '--dry-run', '--synthetic-stale']);
const unknown = args.filter((a) => a.startsWith('--') && !known.has(a));
if (ids.length === 0 || unknown.length) {
    console.error('usage: node scripts/purge-legacy-placeholders.cjs <book_id> [<book_id> …] [--synthetic-stale] [--dry-run | --yes]');
    process.exit(2);
}
const BOOK_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
for (const id of ids) if (!BOOK_ID_RE.test(id)) { console.error(`invalid book id: ${id}`); process.exit(2); }

const config = require('../src/config/runtime-config');
const db = require('../src/storage/postgres/database');
const marker = require('../src/audio/placeholder-marker');

const PLACEHOLDER_WHERE = `status = 'placeholder'`;
const SYNTHETIC_WHERE = `status = 'stale' AND build_id IS NULL AND path IS NULL AND sha256 IS NULL AND scene_hash IS NULL`;

function rowWhere() {
    return SYNTHETIC ? `((${PLACEHOLDER_WHERE}) OR (${SYNTHETIC_WHERE}))` : `(${PLACEHOLDER_WHERE})`;
}

async function plannedRows(bookId) {
    const r = await db.query(`SELECT * FROM scene_assets WHERE book_id = $1 AND ${rowWhere()} ORDER BY id`, [bookId]);
    return r.rows;
}

async function buildIdsOf(bookId) {
    const out = new Set();
    try {
        const m = JSON.parse(fs.readFileSync(path.join(config.BOOKS_DIR, bookId, 'manifest.json'), 'utf8'));
        if (m && m.build_id) out.add(m.build_id);
    } catch (_) { /* no bundle */ }
    const r = await db.query(`SELECT DISTINCT build_id FROM scene_assets WHERE book_id = $1 AND build_id IS NOT NULL`, [bookId]);
    for (const row of r.rows) out.add(row.build_id);
    return [...out];
}

/** Marked silent files of the book: [{ audio, sidecar, marker, audio_exists }]. */
function plannedFiles(bookId, buildIds) {
    const out = [];
    for (const b of buildIds) {
        const dir = path.join(config.OUTPUT_DIR, b);
        let names = [];
        try { names = fs.readdirSync(dir); } catch (_) { continue; }
        for (const n of names) {
            if (!n.startsWith(`${bookId}_`) || !n.endsWith(marker.MARKER_SUFFIX)) continue;
            const audio = path.join(dir, n.slice(0, -marker.MARKER_SUFFIX.length));
            const rec = marker.readPlaceholderMarker(audio);
            if (!rec) continue;                      // not an animastor-placeholder sidecar: untouched
            out.push({ audio, sidecar: path.join(dir, n), audio_exists: fs.existsSync(audio), marker: rec });
        }
    }
    return out;
}

async function protectedPaths(bookId) {
    const r = await db.query(`SELECT path FROM scene_assets WHERE book_id = $1 AND path IS NOT NULL AND status <> 'placeholder'`, [bookId]);
    return new Set(r.rows.map((x) => x.path));
}

async function planOf(bookId) {
    const buildIds = await buildIdsOf(bookId);
    return { book_id: bookId, build_ids: buildIds, rows: await plannedRows(bookId), files: plannedFiles(bookId, buildIds) };
}

async function main() {
    const plan = [];
    for (const bookId of ids) plan.push(await planOf(bookId));
    console.log(JSON.stringify({
        mode: YES ? 'purge' : 'dry-run', synthetic_stale: SYNTHETIC,
        output_dir: config.OUTPUT_DIR, row_predicate: rowWhere(), plan,
    }, null, 2));
    if (!YES) { await db.closePool(); return 0; }

    let failed = 0;
    for (const p of plan) {
        const rowIds = p.rows.map((r) => r.id);
        let deleted = 0;
        if (rowIds.length) {
            try {
                deleted = await db.withTransaction(async (client) => {
                    const r = await client.query(
                        `DELETE FROM scene_assets WHERE book_id = $1 AND id = ANY($2::bigint[]) AND ${rowWhere()}`,
                        [p.book_id, rowIds]);
                    if (r.rowCount !== rowIds.length) {
                        throw new Error(`deleted ${r.rowCount} rows, planned ${rowIds.length} — rolled back`);
                    }
                    return r.rowCount;
                });
            } catch (err) {
                failed += 1;
                console.log(JSON.stringify({ book_id: p.book_id, rows_deleted: 0, error: err.message }));
                continue;
            }
        }
        const keep = await protectedPaths(p.book_id);
        const removed = [];
        const skipped = [];
        for (const f of p.files) {
            if (keep.has(f.audio)) { skipped.push({ audio: f.audio, reason: 'referenced_by_a_non_placeholder_row' }); continue; }
            for (const x of [f.audio, f.sidecar]) {
                try { fs.unlinkSync(x); removed.push(x); } catch (err) { if (err.code !== 'ENOENT') skipped.push({ file: x, reason: err.message }); }
            }
        }
        const after = await planOf(p.book_id);
        const leftFiles = after.files.filter((f) => !skipped.some((s) => s.audio === f.audio));
        const ok = after.rows.length === 0 && leftFiles.length === 0;
        if (!ok) failed += 1;
        console.log(JSON.stringify({
            book_id: p.book_id, ok, rows_deleted: deleted, rows_planned: rowIds.length,
            files_removed: removed, files_skipped: skipped,
            rows_left: after.rows.map((r) => r.id), files_left: leftFiles.map((f) => f.audio),
        }));
    }
    await db.closePool();
    return failed ? 1 : 0;
}

main().then((code) => process.exit(code), (err) => {
    console.error(`purge-legacy-placeholders failed: ${err && err.stack ? err.stack : err}`);
    process.exit(1);
});
