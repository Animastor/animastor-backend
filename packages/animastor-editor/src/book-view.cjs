// ======================================================
// book-view — the computed fields of GET /book (VBook 5 §5)
// ======================================================
// Fronts never build labels or numbers from array indices; the server gives
// them ready (VBOOK_FORMAT_V5 §5, owner decisions 6–8):
//   playback_order[]       collectPlaybackOrder — cover → [part title →
//                          epigraph] → chapter title → scenes; every element
//                          carries `label`
//   chapters[].display_label          «Глава первая — Утро», «Пролог»; null for `body`
//   chapters[].scenes[].display_label «Сцена N» (N = 1..M within the chapter)
//   pages (book.cover, structure.parts[].title_page / epigraph_page,
//   chapters[].title_page) get `display_label` too («Обложка», «Титул: Глава первая»)
//   chapters[].scenes[].full_text_in_sync  does audio.full_text say the same as the
//                          units (EDITOR_LAYOUT_V2 §6.6); null for a dialogue scene
// `display_label`, not `label`: chapter.label is a stored field (the word of
// the book, «Глава») and must survive a GET → PUT round trip.
// Labels are in the book language (book.language; en / ru, ru by default).
//   rev of every scene, page and location — stored (rev.cjs), 0 when the file has none
// Nothing else here is stored: PUT /book strips these fields (stripView).
// Replaces the VBook 4 fields scene_list, chapters[].is_special,
// chapters[].display_number, scenes[].display_index and the F7 fill of
// chapter_title from chapter.intro (gone with v5).

'use strict';

const labels = require('@animastor/vbook-runtime/labels');

const { fullTextInSync } = require('./full-text.cjs');
const { revOf, targetsOf } = require('./rev.cjs');

const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

/** The language the labels are written in: the book language. */
function bookLang(bookData) {
    return (bookData && bookData.book && bookData.book.language) || undefined;
}

/**
 * Add the computed view fields to a book read for GET /book (mutates and
 * returns it). `runtime` is the VBook runtime facade (deps.book).
 */
function decorateBook(runtime, bookData) {
    if (!bookData) return bookData;
    const lang = bookLang(bookData);
    const chapterLabel = labels.chapterLabels(bookData, lang);
    for (const ch of Array.isArray(bookData.chapters) ? bookData.chapters : []) {
        if (!isObj(ch)) continue;
        ch.display_label = chapterLabel.has(ch.chapter_id) ? chapterLabel.get(ch.chapter_id) : null;
        (Array.isArray(ch.scenes) ? ch.scenes : []).forEach((sc, i) => {
            if (!isObj(sc)) return;
            sc.display_label = labels.sceneLabel(i + 1, lang);
            sc.full_text_in_sync = fullTextInSync(sc);
        });
    }
    const order = runtime.collectPlaybackOrder(bookData, lang ? { lang } : undefined);
    // the label of a page lives in the order; copy it onto the page object
    const pageLabel = new Map(order.filter((it) => it.kind === 'page').map((it) => [it.page_id, it.label]));
    for (const { page } of runtime.collectPages(bookData)) {
        if (isObj(page) && pageLabel.has(page.page_id)) page.display_label = pageLabel.get(page.page_id);
    }
    bookData.playback_order = order;
    // 0.13.0: every scene, page and location carries its rev (absent in the file — 0)
    for (const target of targetsOf(bookData).values()) target.rev = revOf(target);
    return bookData;
}

/** Drop the computed view fields of one scene (PUT /book, PATCH … {scene}). */
function stripSceneView(scene) {
    if (!isObj(scene)) return scene;
    delete scene.display_label;
    delete scene.display_index;
    delete scene.full_text_in_sync;
    return scene;
}

/**
 * Drop the computed view fields from a book body before it is saved
 * (PUT /book of a body that came from GET /book).
 */
function stripView(runtime, bookData) {
    if (!bookData) return bookData;
    delete bookData.playback_order;
    delete bookData.scene_list;
    for (const ch of Array.isArray(bookData.chapters) ? bookData.chapters : []) {
        if (!isObj(ch)) continue;
        delete ch.display_label;
        delete ch.is_special;
        delete ch.display_number;
        for (const sc of Array.isArray(ch.scenes) ? ch.scenes : []) {
            stripSceneView(sc);
        }
    }
    let pages = [];
    try { pages = runtime.collectPages(bookData); } catch (_) { pages = []; }
    for (const { page } of pages) if (isObj(page)) delete page.display_label;
    return bookData;
}

module.exports = { decorateBook, stripView, stripSceneView, bookLang };
