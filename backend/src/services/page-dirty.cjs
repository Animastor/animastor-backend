// ======================================================
// page-dirty — which page fields make which layer stale (VBook 5 §6.4)
// ======================================================
// The page counterpart of the Prompt Dependency Registry
// (@animastor/generation dirtyGrammar.SCENE_FIELDS — the scene fields):
//
//   text, style, image.prompt  → image (the picture of the page)
//   audio.text, audio.voice    → audio (the narration of the page)
//   hold_seconds               → no layer (only the book merge reads it)
//
// Pages are not animated (video is planned for scenes only), so no field
// makes a page's video stale. A page is addressed as a scene of the pseudo
// chapter '_pages' (chapter_id '_pages', scene_id = page_id) — the same pair
// the generation and scene_assets use.
//
// Orchestration v2 decides «ready for the current content» by hash at
// planning time — the audio hash covers the narration workflow (audio.text +
// voice), the page picture hash covers the prompt + text + style
// (orchestration-v2/image-ports) — so these rules and the v2 hashes agree.
// This table drives book-diff (dirty_layers of a PUT) for pages; it lives in
// the backend because the registry package does not know pages (no package
// release needed for VBook 5 step 3).

'use strict';

const { collectPages, PAGES_CHAPTER } = require('@animastor/vbook-runtime');

const PAGE_FIELDS = Object.freeze([
    { key: 'page.text', layers: ['image'], extract: (p) => p?.text },
    { key: 'page.style', layers: ['image'], extract: (p) => p?.style },
    { key: 'page.image.prompt', layers: ['image'], extract: (p) => p?.image?.prompt },
    { key: 'page.audio.text', layers: ['audio'], extract: (p) => p?.audio?.text },
    { key: 'page.audio.voice', layers: ['audio'], extract: (p) => p?.audio?.voice },
]);

const same = (a, b) => JSON.stringify(a === undefined ? null : a) === JSON.stringify(b === undefined ? null : b);

/**
 * @returns {{ dirtyLayers: string[], changes: object }} the layers a page edit makes stale
 */
function computePageDirtyLayers(oldPage, newPage) {
    const layers = new Set();
    const changes = {};
    for (const f of PAGE_FIELDS) {
        const a = f.extract(oldPage);
        const b = f.extract(newPage);
        if (same(a, b)) continue;
        changes[f.key] = { old: a === undefined ? null : a, new: b === undefined ? null : b };
        for (const l of f.layers) layers.add(l);
    }
    // audio: null ↔ {…} — the narration appears / disappears
    if (!!(oldPage && oldPage.audio) !== !!(newPage && newPage.audio)) layers.add('audio');
    return { dirtyLayers: ['image', 'audio'].filter((l) => layers.has(l)), changes };
}

function pagesById(book) {
    const out = new Map();
    let entries = [];
    try { entries = collectPages(book) || []; } catch (_) { entries = []; }
    for (const e of entries) if (e && e.page && e.page.page_id) out.set(e.page.page_id, e.page);
    return out;
}

/**
 * Dirty entries of the pages of a book edit, in the book-diff shape:
 *   { chapter_id: '_pages', scene_id: page_id, reason: added|changed|removed, dirty_layers, changes? }
 */
function diffPages(oldBook, newBook) {
    const before = pagesById(oldBook);
    const after = pagesById(newBook);
    const out = [];
    for (const [id, page] of after) {
        const old = before.get(id);
        if (!old) {
            out.push({ chapter_id: PAGES_CHAPTER, scene_id: id, reason: 'added', dirty_layers: page.audio ? ['image', 'audio'] : ['image'] });
            continue;
        }
        const r = computePageDirtyLayers(old, page);
        if (r.dirtyLayers.length) out.push({ chapter_id: PAGES_CHAPTER, scene_id: id, reason: 'changed', dirty_layers: r.dirtyLayers, changes: r.changes });
    }
    for (const id of before.keys()) {
        if (!after.has(id)) out.push({ chapter_id: PAGES_CHAPTER, scene_id: id, reason: 'removed', dirty_layers: ['image', 'audio'] });
    }
    return out;
}

/** The page of a book by id (book-sync: hash of a dirty page), null when absent. */
function findPage(book, pageId) {
    return pagesById(book).get(pageId) || null;
}

module.exports = { PAGE_FIELDS, computePageDirtyLayers, diffPages, findPage };
