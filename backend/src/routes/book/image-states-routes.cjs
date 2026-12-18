// ======================================================
// IMAGE STATES — GET /book/:bookId/image-states
// ======================================================
// Contract — animastor-docs VBOOK_V5_API.md §4.6: the state and the version of the
// picture of every image unit and page, for the editor carousel.
//
//   { book_id, build_id, items: [{ gen_chapter_id, gen_scene_id,
//     units: { <unit_id>: { state: ready|stale|pending|missing|no_reference, version, reason? } } }] }
//
// A page is the pair `_pages` / page_id with the one unit `page`. The only source
// is THE readiness (services/readiness), image layer only: audio and video are
// never asked for (the video hash runs the video planner). `version` is the
// version of the file on disk, for a stale picture too; null — there is no file.
// Files and paths stay on the server.
// Access: the composition root mounts the book guard on /api/v1/book/:bookId;
// no-store comes from middleware/no-store.

'use strict';

/** Hashing the units of a long book is synchronous: let other requests through. */
const SLICE_MS = 20;
const breathe = () => new Promise((resolve) => setImmediate(resolve));

/**
 * An old picture whose file is gone is nothing to show: it waits for generation.
 * IMAGE_REFERENCES §8.1 (18.12.2026): a picture drawn by text for want of a node for references
 * → state no_reference + reason (no_reference_worker); not stale.
 */
const unitState = (u) => ({
    state: u.no_reference ? 'no_reference' : (u.state === 'stale' && !u.file ? 'pending' : u.state),
    version: u.file_version || null,
    ...(u.no_reference ? { reason: u.no_reference } : {}),
});

async function imageStates(view) {
    const items = [];
    let since = Date.now();
    for (const { chapter_id: ch, scene_id: sc } of view.entries) {
        const image = await view.get(ch, sc, 'image');
        items.push({
            gen_chapter_id: ch,
            gen_scene_id: sc,
            units: Object.fromEntries(Object.entries(image.units || {}).map(([id, u]) => [id, unitState(u)])),
        });
        if (Date.now() - since >= SLICE_MS) {
            await breathe();
            since = Date.now();
        }
    }
    return { book_id: view.book_id, build_id: view.build_id, items };
}

const unavailable = (res, status) => res.status(status).json({ error: 'image_states_unavailable', code: 'image_states_unavailable' });

/**
 * @param {object} app express
 * @param {{ readiness: { forBook: Function } }} deps
 */
module.exports = function registerImageStatesRoutes(app, { readiness }) {
    app.get('/api/v1/book/:bookId/image-states', async (req, res) => {
        try {
            const view = await readiness.forBook(req.params.bookId);
            if (!view) return res.status(404).json({ error: 'Book not found' });
            // without scene_assets every picture would be «stale»: no answer is better
            if (!view.assets_read) return unavailable(res, 503);
            return res.json(await imageStates(view));
        } catch (err) {
            console.error(`[IMAGE-STATES] ${req.params.bookId}: ${err.message}`);
            return unavailable(res, 500);
        }
    });
};
