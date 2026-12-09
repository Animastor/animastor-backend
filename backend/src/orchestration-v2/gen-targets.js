// ======================================================
// orchestration-v2/gen-targets — scenes and pages as generation targets (VBook 5 §6.1)
// ======================================================
// A page is generated as the pair chapter_id = '_pages' (PAGES_CHAPTER of the
// runtime), scene_id = page_id — the precedent is '_voices' of the voice
// references. The ports see it as one more runtime entry, the same shape as a
// collectScenes entry:
//   { chapter_id: '_pages', scene_id: <page_id>, runtime_type: 'page',
//     scene_type: 'page', page_kind, page, payload: page, scene: page,
//     owner_chapter_id, label }
// owner_chapter_id is the chapter the page belongs to in the playback order
// (collectPlaybackOrder): a chapter title page → its chapter; a part title /
// epigraph page → the first chapter of the part; the cover → null. The
// chapter scope takes the pages of its owner chapter (§6.1).
//
// genEntries() lists scenes and pages in PLAYBACK ORDER (cover → [part pages]
// → chapter title → scenes). A scene the playback order does not list (a test
// facade without chapters_order) is appended in collectScenes order, so a
// port never loses a scene it planned before VBook 5. A page that is not in
// the playback order (a part without chapters) is not generated.

'use strict';

const runtime = require('@animastor/vbook-runtime');

const PAGES_CHAPTER = runtime.PAGES_CHAPTER || '_pages';

/** unit_key of the one image of a page: file {book}__pages_{page_id}_page.png */
const PAGE_IMAGE_UNIT = 'page';

const key = (c, s) => `${c}\u0000${s}`;

/** A page as a generation entry (the shape of a collectScenes entry). */
function pageEntry(loaded, page, item = {}) {
    return {
        book_id: loaded && loaded.manifest ? loaded.manifest.book_id : undefined,
        chapter_id: PAGES_CHAPTER,
        scene_id: page.page_id,
        runtime_type: 'page',
        scene_type: 'page',
        page_kind: page.kind,
        page,
        payload: page,
        scene: page,
        chapter: null,
        participants: [],
        location: null,
        owner_chapter_id: item.chapter_id || null,
        label: item.label || null,
    };
}

function isPageEntry(entry) {
    return !!entry && entry.runtime_type === 'page';
}

function collectOf(facade) {
    return facade && typeof facade.collectScenes === 'function' ? facade.collectScenes : runtime.collectScenes;
}

/**
 * Scenes and pages of a loaded book in playback order.
 * @param {object} facade  the injected book facade (collectScenes); the order
 *                         and the pages come from the runtime (pure functions)
 * @param {object} loaded  a loaded book
 * @param {{ pages?: boolean, scenes?: boolean }} [opts]
 */
function genEntries(facade, loaded, opts = {}) {
    const withPages = opts.pages !== false;
    const withScenes = opts.scenes !== false;
    if (!loaded) return [];
    const scenes = collectOf(facade)(loaded) || [];
    const byKey = new Map(scenes.map((s) => [key(s.chapter_id, s.scene_id), s]));
    const pages = new Map();
    if (withPages) {
        try { for (const e of runtime.collectPages(loaded)) pages.set(e.page.page_id, e.page); } catch (_) { /* no pages */ }
    }
    const out = [];
    const used = new Set();
    let order = [];
    try { order = runtime.collectPlaybackOrder(loaded) || []; } catch (_) { order = []; }
    for (const it of order) {
        if (it.kind === 'page') {
            const page = pages.get(it.page_id);
            if (page) out.push(pageEntry(loaded, page, it));
            continue;
        }
        const k = key(it.chapter_id, it.scene_id);
        const s = byKey.get(k);
        if (!s || used.has(k)) continue;
        used.add(k);
        if (withScenes) out.push(s);
    }
    if (withScenes) for (const s of scenes) if (!used.has(key(s.chapter_id, s.scene_id))) out.push(s);
    return out;
}

/** The pages of a loaded book as generation entries, in playback order. */
function pageEntries(facade, loaded) {
    return genEntries(facade, loaded, { scenes: false });
}

/** One entry by its generation pair (a scene, or a page under '_pages'). */
function findEntry(facade, loaded, chapterId, sceneId) {
    if (!loaded) return null;
    if (chapterId === PAGES_CHAPTER) return pageEntries(facade, loaded).find((e) => e.scene_id === sceneId) || null;
    return (collectOf(facade)(loaded) || []).find((s) => s.chapter_id === chapterId && s.scene_id === sceneId) || null;
}

module.exports = { PAGES_CHAPTER, PAGE_IMAGE_UNIT, pageEntry, isPageEntry, genEntries, pageEntries, findEntry };
