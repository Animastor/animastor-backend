// ======================================================
// book-persist — THE save path of a book (VBook 5 step 4c, решение 22)
// ======================================================
// Every writer of the book JSON goes through the same steps, so the editor,
// the assistant and the import can never leave the derived state behind:
//
//   save   → the canonical bundle writer (book.saveBookBundle, or a writer
//            the caller already ran — sync() alone)
//   diff   → book-diff.computeBookDiff(before, after): added / changed /
//            removed scenes and pages
//   reconcile → book-sync.reconcileFromDiff: PG scene hashes, scene_assets of
//            changed scenes → stale, PG rows of removed scenes purged
//   versions  → scene-assets-repo.bumpSceneVersions(dirty scenes)
//   dirty units → scene-assets-repo.setDirtyUnitIds (changed units)
//   purge  → entity-cleanup.purgeScene for every removed scene / page: its
//            files, its PG rows, its Redis leftovers (idempotent)
//
// JSON is the source of text, units, order and pages; PG image_units keeps
// timings only; Redis keeps nothing of the book content.
//
// Writers: the editor (editorPorts.persist.sync), the assistant
// (assistantPorts.persistBook → save), the .vbook import of a NEW book and
// every bootstrap window of a TXT book (syncNew / sync around the write).

'use strict';

/**
 * @param {object} deps
 * @param {object} deps.book             runtime book (saveBookBundle, loadBook)
 * @param {object} deps.bookDiff         { computeBookDiff(before, after) }
 * @param {object} deps.bookSync         { reconcileFromDiff(bookId, dirty, after) }
 * @param {object} deps.sceneAssetsRepo  { bumpSceneVersions, setDirtyUnitIds }
 * @param {object} [deps.purge]          entity-cleanup { purgeScene(bookId, ch, sc) }
 * @param {Function} [deps.stampRevs]    (before, next) — the rev counter of scenes, pages and
 *        locations (@animastor/editor ≥ 0.13.0); an older editor has none → revs are not counted
 * @param {Function} [deps.log]
 */
function createBookPersist(deps) {
    const { book, bookDiff, bookSync, sceneAssetsRepo, purge, stampRevs } = deps;
    const log = deps.log || (() => {});
    for (const [name, ok] of [
        ['book.saveBookBundle', book && typeof book.saveBookBundle === 'function'],
        ['book.loadBook', book && typeof book.loadBook === 'function'],
        ['bookDiff.computeBookDiff', bookDiff && typeof bookDiff.computeBookDiff === 'function'],
        ['bookSync.reconcileFromDiff', bookSync && typeof bookSync.reconcileFromDiff === 'function'],
        ['sceneAssetsRepo.bumpSceneVersions', sceneAssetsRepo && typeof sceneAssetsRepo.bumpSceneVersions === 'function'],
    ]) {
        if (!ok) throw new Error(`book-persist: ${name} is required`);
    }

    /**
     * The derived state after a save (the JSON is already written).
     * @param {string} bookId
     * @param {object|null} before  the book as it was (null → nothing to compare: no dirty scenes)
     * @param {object} after        the book as saved (read back)
     * @param {{tag?: string, purgeRemoved?: boolean}} [opts] purgeRemoved=false
     *        when the caller purges and reports the removed entities itself
     * @returns {Promise<{dirty_scenes: Array, removed: Array, purged: Array, errors: Array}>}
     */
    async function sync(bookId, before, after, opts = {}) {
        const tag = opts.tag || 'SAVE';
        const out = { dirty_scenes: [], removed: [], purged: [], errors: [] };
        if (!before || !after) return out;
        const diff = bookDiff.computeBookDiff(before, after);
        out.dirty_scenes = diff.dirty_scenes || [];
        if (out.dirty_scenes.length === 0) return out;
        out.removed = out.dirty_scenes.filter((d) => d.reason === 'removed');
        try {
            await bookSync.reconcileFromDiff(bookId, out.dirty_scenes, after);
        } catch (err) {
            out.errors.push(`reconcile: ${err.message}`);
            console.warn(`[BOOK-PERSIST] ${tag} ${bookId}: reconcile failed: ${err.message}`);
        }
        try {
            await sceneAssetsRepo.bumpSceneVersions(bookId, out.dirty_scenes);
            for (const ds of out.dirty_scenes) {
                if (ds.reason === 'removed') continue;
                const ids = ds.changes && ds.changes.units && ds.changes.units.unit_ids;
                if (Array.isArray(ids) && ids.length > 0 && typeof sceneAssetsRepo.setDirtyUnitIds === 'function') {
                    await sceneAssetsRepo.setDirtyUnitIds(bookId, ds.chapter_id, ds.scene_id, ids);
                }
            }
        } catch (err) {
            out.errors.push(`versions: ${err.message}`);
            console.warn(`[BOOK-PERSIST] ${tag} ${bookId}: version bump failed: ${err.message}`);
        }
        if (opts.purgeRemoved !== false && purge && typeof purge.purgeScene === 'function') {
            for (const r of out.removed) {
                try {
                    const res = await purge.purgeScene(bookId, r.chapter_id, r.scene_id);
                    out.purged.push({ chapter_id: r.chapter_id, scene_id: r.scene_id, complete: !!(res && res.complete) });
                } catch (err) {
                    out.errors.push(`purge ${r.chapter_id}/${r.scene_id}: ${err.message}`);
                    console.warn(`[BOOK-PERSIST] ${tag} ${bookId}: purge ${r.chapter_id}/${r.scene_id} failed: ${err.message}`);
                }
            }
        }
        log(`[BOOK-PERSIST] ${tag} ${bookId}: ${out.dirty_scenes.length} dirty (${out.removed.length} removed, ${out.purged.length} purged)`);
        return out;
    }

    /**
     * Save a book and bring the derived state in step.
     * @param {string} bookId
     * @param {object} next   the book model to write (saveBookBundle)
     * @param {{before?: object, tag?: string, write?: Function, purgeRemoved?: boolean}} [opts]
     *        before — the book before the change (read from disk when omitted);
     *        write  — another writer of the same book (e.g. the assistant's targeted
     *                 save of a zero-chapter load); default book.saveBookBundle
     * @returns {Promise<{saved: true, write: *, dirty_scenes, removed, purged, errors}>}
     */
    async function save(bookId, next, opts = {}) {
        let before = opts.before;
        if (before === undefined) {
            try { before = book.loadBook(bookId); } catch (_) { before = null; }
        }
        // An edit past the editor (the assistant) counts like any other: a client
        // that still holds the old rev gets 409 instead of overwriting it.
        if (typeof stampRevs === 'function') stampRevs(before, next);
        const write = typeof opts.write === 'function' ? opts.write : (b) => book.saveBookBundle(b);
        const written = await write(next);
        let after = null;
        try { after = book.loadBook(bookId); } catch (_) { after = null; }
        const r = await sync(bookId, before, after || next, opts);
        return { saved: true, write: written, ...r };
    }

    /**
     * A book written from nothing (a new .vbook import, the first bootstrap
     * window): every scene and page of `after` is `added` against an empty
     * book of the same id.
     */
    async function syncNew(bookId, after, opts = {}) {
        if (!after) return { dirty_scenes: [], removed: [], purged: [], errors: [] };
        return sync(bookId, emptyBook(after), after, { ...opts, tag: opts.tag || 'IMPORT' });
    }

    return { save, sync, syncNew };
}

/** The same book with nothing in it: no chapters, no pages, no heroes, no locations. */
function emptyBook(book) {
    const meta = (book && book.book) || {};
    return {
        manifest: (book && book.manifest) || {},
        book: { book_id: meta.book_id, title: meta.title, language: meta.language, structure: { chapters_order: [], parts: [] } },
        chapters: [],
        characters: [],
        heroes: [],
        locations: {},
    };
}

module.exports = { createBookPersist, emptyBook };
