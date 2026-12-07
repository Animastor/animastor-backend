// ======================================================
// EDITOR CONTOUR — what follows a commit (0.9.0, VBook 5 step 4c)
// ======================================================
// Every editor write (PUT / PATCH book, scene, metadata, location, pages,
// heroes, entity CRUD) ends with the SAME step: the derived state is brought
// in step with the JSON just written. The host owns that step — its
// book-persist service (editorPorts.persist.sync): diff → reconcile → scene
// versions → dirty units → purge of removed scenes / pages (files, PG,
// Redis). The assistant and the import use the same service, so an edit
// from anywhere leaves the same trace.
//
// Without a host persist (package tests, an older host) the fallback is the
// pre-0.9.0 fan-out: diff → reconcile → versions → dirty units (no purge).
// A failure here never fails the already-written change.

'use strict';

/**
 * @param {object} ctx { editorPorts, bookDiff, storage, sceneAssetsRepo }
 * @returns {(bookId, before, after, opts?) => Promise<{dirty_scenes: Array, removed: Array, purged: Array}>}
 *          opts: { tag, purgeRemoved } — purgeRemoved=false when the route purges
 *          and reports the removed entities itself (entity CRUD)
 */
function createAfterCommit({ editorPorts = {}, bookDiff, storage, sceneAssetsRepo }) {
    const persist = editorPorts && editorPorts.persist;
    return async function afterCommit(bookId, before, after, opts = {}) {
        const tag = opts.tag || 'EDITOR';
        const empty = { dirty_scenes: [], removed: [], purged: [] };
        if (!before || !after) return empty;
        if (persist && typeof persist.sync === 'function') {
            try {
                return await persist.sync(bookId, before, after, { tag, purgeRemoved: opts.purgeRemoved });
            } catch (err) {
                console.warn(`[${tag}] book-persist sync failed: ${err.message}`);
                return empty;
            }
        }
        if (!bookDiff || typeof bookDiff.computeBookDiff !== 'function') return empty;
        const diff = bookDiff.computeBookDiff(before, after);
        const dirty = diff.dirty_scenes || [];
        if (dirty.length > 0) {
            try {
                if (storage && storage.bookSync) await storage.bookSync.reconcileFromDiff(bookId, dirty, after);
                if (sceneAssetsRepo && sceneAssetsRepo.bumpSceneVersions) await sceneAssetsRepo.bumpSceneVersions(bookId, dirty);
                for (const ds of dirty) {
                    if (ds.reason === 'removed') continue;
                    const ids = ds.changes && ds.changes.units && ds.changes.units.unit_ids;
                    if (Array.isArray(ids) && ids.length > 0 && sceneAssetsRepo && sceneAssetsRepo.setDirtyUnitIds) {
                        await sceneAssetsRepo.setDirtyUnitIds(bookId, ds.chapter_id, ds.scene_id, ids);
                    }
                }
            } catch (syncErr) {
                console.warn(`[${tag}] PG reconcile/bump failed: ${syncErr.message}`);
            }
        }
        return { dirty_scenes: dirty, removed: dirty.filter((d) => d.reason === 'removed'), purged: [] };
    };
}

module.exports = { createAfterCommit };
