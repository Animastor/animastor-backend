// ======================================================
// ANIMASTOR BACKEND — the book's live Redis keys (VBook 5 step 4c, решение 22)
// ======================================================
// Redis holds only what is temporary. Of the book-keyed families that is:
//
//   animastor:book-scenes:{bookId}:*        window counters (BOOK_SCENE_TOTAL / _NEXT) —
//                                           the import writes, getBookWindowStatus reads
//   animastor:cancelled-workers:{bookId}    VBook cancel signal (re-armed by the deletion cascade)
//   animastor:video-book-merge-lock:{bookId} book video merge lock (export)
//   animastor:book-version:{bookId}         change counter of the book events (services/book-events)
//
// The scene merge locks (animastor:video-merge-lock:*, animastor:audio-merge-lock:*)
// have no live writer since orchestration v2 (этап 4): they are legacy families
// removed by scripts/purge-legacy-redis.cjs, not named here.
//
// The chunk records (animastor:chunk:*, animastor:chunks:{bookId}) and their
// store (helpers/chunk-store.cjs) are removed: the text, units and order are
// in the book JSON, readiness in scene_assets + files. The cleanup still
// deletes chunk keys left over from before the release (legacy leftovers).

'use strict';

const config = require('../config/runtime-config');
const genTargets = require('../orchestration-v2/gen-targets');

/** Scenes and pages of a book in playback order ([] when the book is not on disk). */
function playbackEntries(bookId) {
    try {
        const book = require('../book');
        const loaded = book.loadBook(bookId);
        return loaded ? genTargets.genEntries(book, loaded) : [];
    } catch (_) {
        return [];
    }
}

/** Book-keyed families removed with a book / its cache. */
function bookKeyPatterns(bookId) {
    const bookEsc = String(bookId).replace(/[*?[\]\\]/g, '\\$&');
    return [
        `animastor:book-scenes:${bookEsc}:*`,
        // VBook cancel signal (until task H): the deletion cascade re-arms it
        // right after this purge, so a running agent still observes it.
        `animastor:cancelled-workers:${bookEsc}`,
        // the book video merge lock (§8): a cleared book has nothing to merge
        `animastor:video-book-merge-lock:${bookEsc}`,
        // the TXT window cursor of the agent pipeline (pipeline-runner, TTL):
        // left behind by the cascade until 10.12.2026 (v5-release §5.1)
        `animastor:vbook-scene-idx:${bookEsc}`,
        // the change counter of «the book was changed» (services/book-events)
        `animastor:book-version:${bookEsc}`,
        // legacy leftovers of the removed chunk records (pre step 4c)
        `animastor:chunk:${bookEsc}_*`,
        `animastor:chunks:${bookEsc}`,
    ];
}

module.exports = function createBookRedis(redis) {
    const log = (...args) => console.log(new Date().toISOString(), ...args);

    /**
     * Window status of a book (player playback queue): total_scenes counts the
     * elements of the playback order (scenes + pages).
     */
    async function getBookWindowStatus(bookId) {
        const totalScenes = playbackEntries(bookId).length;
        const nextIdx = parseInt(await redis.get(config.BOOK_SCENE_NEXT(bookId)) || '0', 10);
        return {
            total_scenes: totalScenes,
            started_scenes: Math.min(nextIdx, totalScenes),
            ready_scenes: 0,
            next_idx: nextIdx,
        };
    }

    /**
     * Delete the book-keyed live families of one book.
     * @returns {Promise<{deleted: number}>}
     */
    async function cleanBookRedisKeys(redisClient, bookId) {
        const r = redisClient || redis;
        let totalDeleted = 0;
        for (const pattern of bookKeyPatterns(bookId)) {
            try {
                let cursor = '0';
                do {
                    const [next, keys] = await r.scan(cursor, 'MATCH', pattern, 'COUNT', 200);
                    cursor = String(next);
                    if (keys.length > 0) {
                        await r.del(...keys);
                        totalDeleted += keys.length;
                    }
                } while (cursor !== '0');
            } catch (err) {
                console.warn('[CLEAN] Scan failed for pattern', pattern, ':', err.message);
            }
        }
        log(`[CLEAN] ${bookId}: deleted ${totalDeleted} Redis keys`);
        return { deleted: totalDeleted };
    }

    return { getBookWindowStatus, cleanBookRedisKeys };
};

module.exports.bookKeyPatterns = bookKeyPatterns;
module.exports.playbackEntries = playbackEntries;
