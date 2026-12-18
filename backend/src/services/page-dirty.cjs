// ======================================================
// page-dirty — which page fields make which layer stale (VBook 5 §6.4)
// ======================================================
// The page counterpart of the Prompt Dependency Registry
// (@animastor/generation dirtyGrammar.SCENE_FIELDS — the scene fields):
//
//   text, style, image.prompt  → image (the picture of the page)
//   audio.text, audio.voice    → audio (the narration of the page)
//   hold_seconds               → no layer (only the book merge reads it)
//   §6.5 (18.12.2026) overlay page: text, text_layer (but its zone) → no layer —
//   the text is laid over the background on read; the zone → image (the empty
//   area of the background moves); text_rendering → image (the mode changes)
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
const pagesLib = require('@animastor/vbook-runtime/pages');
const pageTextMode = require('../image/page-text-mode');

const PAGE_FIELDS = Object.freeze([
    { key: 'page.text', layers: ['image'], extract: (p) => p?.text },
    { key: 'page.style', layers: ['image'], extract: (p) => p?.style },
    { key: 'page.image.prompt', layers: ['image'], extract: (p) => p?.image?.prompt },
    { key: 'page.audio.text', layers: ['audio'], extract: (p) => p?.audio?.text },
    { key: 'page.audio.voice', layers: ['audio'], extract: (p) => p?.audio?.voice },
    // §6.5 (18.12.2026): the text layer and the rendering mode — the layers depend on the mode (below)
    { key: 'page.text_layer', layers: [], extract: (p) => p?.text_layer ?? null },
    { key: 'page.text_rendering', layers: [], extract: (p) => p?.text_rendering ?? null },
]);

const same = (a, b) => JSON.stringify(a === undefined ? null : a) === JSON.stringify(b === undefined ? null : b);

/**
 * The layers a page edit makes stale (VBOOK_FORMAT_V5 §6.4, §6.5) — the same rule as
 * the image hash of orchestration-v2/image-ports, so an edit is dirty exactly when
 * the plan would draw the picture again:
 *   image — the mode changed; or the prompt the model gets (runtime pagePromptFor in
 *           the new mode) changed; or the style; overlay — also the zone of the text
 *           layer; model — also the text. In overlay the text and the rest of the
 *           text layer make NOTHING stale: they are laid over the background on read;
 *   audio — audio.text, audio.voice, the narration appearing / disappearing.
 * @param {object} [opts]
 * @param {(page) => 'overlay'|'model'} [opts.modeOf]  the mode of a page; absent → model (the rule of before 18.12.2026)
 * @returns {{ dirtyLayers: string[], changes: object }}
 */
function computePageDirtyLayers(oldPage, newPage, opts = {}) {
    const modeOf = typeof opts.modeOf === 'function' ? opts.modeOf : () => 'model';
    const layers = new Set();
    const changes = {};
    for (const f of PAGE_FIELDS) {
        const a = f.extract(oldPage);
        const b = f.extract(newPage);
        if (same(a, b)) continue;
        changes[f.key] = { old: a === undefined ? null : a, new: b === undefined ? null : b };
        for (const l of f.layers) if (l === 'audio') layers.add(l);
    }
    const mOld = modeOf(oldPage);
    const mNew = modeOf(newPage);
    const changed = (k) => Object.prototype.hasOwnProperty.call(changes, k);
    const zone = (p) => pagesLib.pageTextLayer(p).zone;
    if (mOld !== mNew
        || pagesLib.pagePromptFor(oldPage, mNew) !== pagesLib.pagePromptFor(newPage, mNew)
        || changed('page.style')
        || (mNew === 'overlay' && zone(oldPage) !== zone(newPage))
        || (mNew === 'model' && changed('page.text'))) {
        layers.add('image');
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
function diffPages(oldBook, newBook, opts = {}) {
    // §6.5: the mode of a page in this book (its text_rendering, else the profiles by the book language)
    const lang = pageTextMode.langOf(newBook || oldBook);
    const modeOf = typeof opts.modeOf === 'function' ? opts.modeOf : (p) => pageTextMode.modeAnyPath(p, lang);
    const before = pagesById(oldBook);
    const after = pagesById(newBook);
    const out = [];
    for (const [id, page] of after) {
        const old = before.get(id);
        if (!old) {
            out.push({ chapter_id: PAGES_CHAPTER, scene_id: id, reason: 'added', dirty_layers: page.audio ? ['image', 'audio'] : ['image'] });
            continue;
        }
        const r = computePageDirtyLayers(old, page, { modeOf });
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
