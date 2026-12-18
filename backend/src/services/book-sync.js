// ======================================================
// Book Sync - reconcile Book JSON with derived DB state
// ======================================================
// ⚠️ ARCHITECTURE NOTE ⚠️
// ========================
//
// This module is a READ-ONLY AUDITOR in the production flow.
// PRIMARY diff mechanism: book-diff.cjs (via Prompt Dependency Registry)
//
// Responsibilities:
//   1. reconcileFromDiff() — primary entry point, called after
//      book-diff detects changes. Updates PG hashes, marks assets
//      stale, cancels tasks, purges removed scenes.
//   2. detectChangedScenes() / syncBook() — DEPRECATED, kept for
//      manual audit / PG consistency checks. Not called in production.
//
// Data flow:
//   PUT /book/:bookId → save to disk
//     → book-diff.computeBookDiff() → Redis markDirty
//     → book-sync.reconcileFromDiff() → PG hash/assets/tasks update
//
const bookSource = require('./book-source');
const { query } = require('../storage/postgres/database');
// S-2: default/regenerated layer list resolved from media registry
const { listMediaTypes: _mediaTypes, isValidWorkerType: _isMediaType } = require('@animastor/generation').mediaRegistry;
// scene-hash: adopted into @animastor/generation (dirty-grammar) — host copy deleted
const { computeSceneHash } = require('@animastor/generation').dirtyGrammar;
const { getOutdatedByVersions, ensureSyntheticStaleAsset } = require('../storage/postgres/repositories/scene-assets-repo');

const logPrefix = '[BOOK-SYNC]';
function log(msg) { console.log(`${logPrefix} ${msg}`); }

const SCENE_KEY = bookSource.SCENE_KEY;
const splitKey = (k) => {
    const i = k.indexOf('::');
    return [k.slice(0, i), k.slice(i + 2)];
};

// ======================================================
// ✨ PRIMARY: reconcileFromDiff (called after book-diff)
// ======================================================

/**
 * Reconcile PG state based on a book-diff result.
 * Called after persisted book content changes have been diffed.
 *
 * @param {string} bookId
 * @param {Array} dirtyScenes - book-diff dirty scenes [{chapter_id, scene_id, reason, dirty_layers}]
 * @param {Object} loadedBook - Current book JSON (for scene hash computation)
 * @returns {Object} reconciliation stats
 */
async function reconcileFromDiff(bookId, dirtyScenes, loadedBook) {
    if (!dirtyScenes || dirtyScenes.length === 0) {
        return { book_id: bookId, reconciled: 0 };
    }

    const changed = dirtyScenes.filter(d => d.reason !== 'removed');
    const removed = dirtyScenes.filter(d => d.reason === 'removed');

    const changedKeys = changed.map(d => SCENE_KEY(d.chapter_id, d.scene_id));
    const removedKeys = removed.map(d => SCENE_KEY(d.chapter_id, d.scene_id));

    let scenesUpdated = 0;
    let assetsStale = 0;
    let tasksCancelled = 0;
    let purged = {};

    // ── Update PG scene hashes for changed/added scenes ──
    if (changedKeys.length > 0) {
        const items = [];
        for (const d of changed) {
            const scene = findSceneData(loadedBook, d.chapter_id, d.scene_id);
            if (scene) {
                const hash = computeSceneHash(scene);
                items.push({ chapter_scene: SCENE_KEY(d.chapter_id, d.scene_id), new_hash: hash });
            } else {
                console.warn(`[BOOK-SYNC] Scene ${d.chapter_id}/${d.scene_id} not found in book JSON — cannot update PG hash`);
            }
        }
        if (items.length > 0) {
            await updateSceneHashes(bookId, items);
            scenesUpdated = items.length;
        }

        // Mark scene_assets as stale for changed scenes — only the asset types of their dirty
        // layers (18.12.2026: an audio.text edit no longer makes the picture stale)
        const layersOf = new Map(changed.map((d) => [SCENE_KEY(d.chapter_id, d.scene_id), d.dirty_layers]));
        assetsStale = await markSceneAssetsStale(bookId, changedKeys, layersOf);

        // (2026-11-28, этап 4: the legacy generation_tasks registry is gone —
        // nothing to cancel here; orchestration v2 compares hashes at claim time.)

        // VBook 5 step 4c (решение 22): unit text, order and pages come from the
        // book JSON only — image_units keeps timings, no text sync here.
    }

    // ── Purge DB rows for removed scenes ──
    if (removedKeys.length > 0) {
        purged = await purgeRemovedSceneRows(bookId, removedKeys);
    }

    log(`RECONCILE ${bookId}: ~${scenesUpdated} scene hashes, ${assetsStale} assets stale, ${tasksCancelled} tasks cancelled, ${Object.values(purged).reduce((a, b) => a + b, 0)} rows purged`);

    // R16: Cross-cutting version-based staleness check
    // Find any ready assets whose version is behind the current scene version.
    // This catches stale assets that may have been missed by the dirty-scene-based
    // marking above (e.g., assets that were re-generated with an old version).
    let versionOutdatedCount = 0;
    try {
        const sceneVersionsResult = await query(`
            SELECT chapter_id, scene_id, content_version, audio_config_version
            FROM scenes
            WHERE book_id = $1
        `, [bookId]);
        const sceneVersionMap = new Map();
        for (const row of sceneVersionsResult.rows) {
            const key = `${row.chapter_id}:${row.scene_id}`;
            sceneVersionMap.set(key, {
                content_version: row.content_version,
                audio_config_version: row.audio_config_version,
            });
        }
        if (sceneVersionMap.size > 0) {
            const outdatedAssets = await getOutdatedByVersions(bookId, sceneVersionMap);
            if (outdatedAssets.length > 0) {
                // Log version-based staleness — these assets are stale but might not
                // have been caught by the scene-level dirty marking (e.g., cross-cutting
                // changes that affected these scenes indirectly).
                for (const asset of outdatedAssets) {
                    log(`[VERSION-OUTDATED] ${bookId}/${asset.chapter_id}/${asset.scene_id}: ${asset.asset_type} ${asset._outdated_reason} (expected ${asset._expected_version}, has ${asset.scene_content_version})`);
                }
                versionOutdatedCount = outdatedAssets.length;
            }
        }
    } catch (err) {
        console.warn(`[BOOK-SYNC] Version-based staleness check failed for ${bookId}: ${err.message}`);
    }

    if (versionOutdatedCount > 0) {
        log(`RECONCILE ${bookId}: ${versionOutdatedCount} assets outdated by version check`);
    }

    return {
        book_id: bookId,
        reconciled: changedKeys.length + removedKeys.length,
        scene_hashes_updated: scenesUpdated,
        assets_marked_stale: assetsStale,
        // contract field kept: the legacy task registry is gone — always 0
        generation_tasks_cancelled: tasksCancelled,
        purged,
        version_outdated: versionOutdatedCount,
    };
}

/**
 * Find raw scene data in loadedBook for hash computation.
 */
function findSceneData(loadedBook, chapterId, sceneId) {
    // VBook 5 §6.4: a page is the pair '_pages' / page_id
    if (chapterId === require('@animastor/vbook-runtime').PAGES_CHAPTER) return require('./page-dirty.cjs').findPage(loadedBook, sceneId);
    if (!loadedBook?.chapters) return null;
    for (const ch of loadedBook.chapters) {
        if (ch.chapter_id !== chapterId) continue;
        if (!ch.scenes) continue;
        return ch.scenes.find(s => s.scene_id === sceneId) || null;
    }
    return null;
}

// ======================================================
// 🔍 AUDIT: detectChangedScenes (read-only, not called in production)
// ======================================================

async function detectChangedScenes(bookId) {
    const canonical = bookSource.getBookFingerprint(bookId);
    const r = await query(`
        SELECT chapter_id, scene_id, scene_hash
        FROM scenes WHERE book_id = $1
    `, [bookId]);
    const stored = new Map();
    for (const row of r.rows) {
        stored.set(SCENE_KEY(row.chapter_id, row.scene_id), row.scene_hash);
    }

    const added = [];
    const changed = [];
    const removed = [];

    for (const [key, hash] of canonical) {
        const prev = stored.get(key);
        if (prev === undefined || prev === null) {
            added.push({ chapter_scene: key, new_hash: hash });
        } else if (prev !== hash) {
            changed.push({ chapter_scene: key, old_hash: prev, new_hash: hash });
        }
    }
    for (const [key, hash] of stored) {
        if (!canonical.has(key)) {
            removed.push({ chapter_scene: key, old_hash: hash });
        }
    }

    return { added, changed, removed, canonical_count: canonical.size, stored_count: stored.size };
}

// ======================================================
// SYNC
// ======================================================

async function updateSceneHashes(bookId, items) {
    for (const item of items) {
        const [chapterId, sceneId] = splitKey(item.chapter_scene);
        await query(`
            INSERT INTO scenes (book_id, chapter_id, scene_id, scene_hash, updated_at)
            VALUES ($1, $2, $3, $4, EXTRACT(EPOCH FROM NOW())::bigint)
            ON CONFLICT(book_id, chapter_id, scene_id) DO UPDATE SET
                scene_hash = EXCLUDED.scene_hash,
                updated_at = EXTRACT(EPOCH FROM NOW())::bigint
        `, [bookId, chapterId, sceneId, item.new_hash]);
    }
}

/**
 * The asset types a set of dirty layers makes stale (18.12.2026). A video is made
 * of the picture and the voice; storyboard / preview of the picture; subtitles of
 * the voice; the manifest of everything. No layers known (the full sync, an old
 * caller) → null: every type, as before.
 */
const LAYER_ASSETS = Object.freeze({
    image: ['image', 'video', 'storyboard', 'preview', 'manifest'],
    audio: ['audio', 'video', 'subtitle', 'manifest'],
    video: ['video', 'manifest'],
});
function assetTypesOf(layers) {
    if (!Array.isArray(layers) || !layers.length) return null;
    const out = new Set();
    for (const l of layers) {
        if (!LAYER_ASSETS[l]) return null;            // a layer this table does not know → all types
        for (const t of LAYER_ASSETS[l]) out.add(t);
    }
    return [...out];
}

/**
 * @param {string} bookId
 * @param {string[]} chapterSceneKeys
 * @param {Map<string,string[]>} [layersOf]  key → dirty_layers (book-diff); absent → all asset types
 */
async function markSceneAssetsStale(bookId, chapterSceneKeys, layersOf = null) {
    let total = 0;
    for (const key of chapterSceneKeys) {
        const [chapterId, sceneId] = splitKey(key);
        const types = assetTypesOf(layersOf && layersOf.get(key));

        // R15+: Upsert — garantiert, dass für jede geänderte Szene ein
        // scene_assets-Eintrag existiert. So kann die Versionsprüfung in
        // sceneHasValidContent() immer greifen.
        //
        // 1. Bestehende Zeilen aktualisieren: Version propagieren,
        //    'ready'-Einträge auf 'stale' setzen.
        //    Filter by sa.status = 'ready' so rowCount reflects only
        //    assets whose status actually changed — not already-stale rows.
        const updateResult = await query(`
            UPDATE scene_assets sa
            SET status = 'stale',
                scene_content_version = COALESCE(sv.content_version, sa.scene_content_version),
                scene_audio_config_version = COALESCE(sv.audio_config_version, sa.scene_audio_config_version),
                updated_at = EXTRACT(EPOCH FROM NOW())::bigint
            FROM scenes sv
            WHERE sa.book_id = $1 AND sa.chapter_id = $2 AND sa.scene_id = $3
              AND sa.status = 'ready'
              AND ($4::text[] IS NULL OR sa.asset_type = ANY($4::text[]))
              AND sv.book_id = $1 AND sv.chapter_id = $2 AND sv.scene_id = $3
        `, [bookId, chapterId, sceneId, types]);

        // 2. No ready row changed: existing rows of the key get the new version
        //    stamp (ensureSyntheticStaleAsset). 10.12.2026: when the element has
        //    no asset rows at all, no synthetic 'stale' row is created any more
        //    (nothing generated → nothing outdated).
        //    Its rows are audio rows: only when the audio layer is dirty (or the layers are unknown).
        if (updateResult.rowCount === 0 && (types === null || types.includes('audio'))) {
            const ensured = await ensureSyntheticStaleAsset(bookId, chapterId, sceneId);
            total += ensured || 0;
        } else {
            total += updateResult.rowCount || 0;
        }
    }
    return total;
}

async function purgeRemovedSceneRows(bookId, removedKeys) {
    const out = {};
    if (removedKeys.length === 0) return out;

    for (const key of removedKeys) {
        const [chapterId, sceneId] = splitKey(key);
        // Per-scene tables referenced by (book_id, chapter_id, scene_id) — plain
        // TEXT columns (no FK/cascade). The legacy generation_tasks /
        // asset_states / cache_entries are dropped (2026-11-28, этап 4).
        for (const table of ['scene_assets', 'image_units',
                              'storyboard_elements', 'audio_layers']) {
            const r = await query(`
                DELETE FROM ${table}
                WHERE book_id = $1 AND chapter_id = $2 AND scene_id = $3
            `, [bookId, chapterId, sceneId]);
            out[table] = (out[table] || 0) + (r.rowCount || 0);
        }
        await query(`
            DELETE FROM scenes
            WHERE book_id = $1 AND chapter_id = $2 AND scene_id = $3
        `, [bookId, chapterId, sceneId]);
    }
    return out;
}

async function syncBook(bookId, { dryRun = false, purgeRemoved = true } = {}) {
    const diff = await detectChangedScenes(bookId);

    const changedKeys = [
        ...diff.added.map(x => x.chapter_scene),
        ...diff.changed.map(x => x.chapter_scene),
    ];

    if (dryRun) {
        return {
            book_id: bookId,
            dry_run: true,
            added: diff.added.length,
            changed: diff.changed.length,
            removed: diff.removed.length,
            canonical_count: diff.canonical_count,
            stored_count: diff.stored_count,
        };
    }

    let assetsStale = 0;
    let tasksStale = 0;
    if (changedKeys.length > 0) {
        await updateSceneHashes(bookId, [...diff.added, ...diff.changed]);
        assetsStale = await markSceneAssetsStale(bookId, changedKeys);
    }

    let purged = {};
    if (purgeRemoved && diff.removed.length > 0) {
        purged = await purgeRemovedSceneRows(bookId, diff.removed.map(x => x.chapter_scene));
    }

    log(`SYNC ${bookId}: +${diff.added.length} ~${diff.changed.length} -${diff.removed.length} ` +
        `(assets_stale=${assetsStale} tasks_cancelled=${tasksStale})`);

    return {
        book_id: bookId,
        dry_run: false,
        added: diff.added.length,
        changed: diff.changed.length,
        removed: diff.removed.length,
        canonical_count: diff.canonical_count,
        stored_count: diff.stored_count,
        assets_marked_stale: assetsStale,
        generation_tasks_cancelled: tasksStale,
        purged,
    };
}

module.exports = {
    detectChangedScenes,
    syncBook,
    reconcileFromDiff,
    updateSceneHashes,
    markSceneAssetsStale,
    assetTypesOf,
    purgeRemovedSceneRows,
};
