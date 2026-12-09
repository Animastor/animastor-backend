// ======================================================
// chapter-labels — display_label of chapters for the import / bootstrap
// summaries (VBOOK_FORMAT_V5 §5)
// ======================================================
// The same caption GET /book gives in chapters[].display_label («Глава
// первая — Утро», «Пролог»; null for `body`), from the one runtime helper
// `labels` in the book language. The summary field set is the GET /book one:
// chapter_id, title, segment_index, display_label.

'use strict';

const labels = require('@animastor/vbook-runtime/labels');

/** chapter_id → display_label of a loaded book (empty map when it cannot be computed). */
function chapterDisplayLabels(bookData) {
    try {
        return labels.chapterLabels(bookData, bookData && bookData.book && bookData.book.language);
    } catch (_) {
        return new Map();
    }
}

/** display_label of one chapter of a book on disk (null when unknown). */
function chapterDisplayLabel(loadBook, bookId, chapterId) {
    if (!chapterId || typeof loadBook !== 'function') return null;
    let data = null;
    try { data = loadBook(bookId); } catch (_) { data = null; }
    if (!data) return null;
    const map = chapterDisplayLabels(data);
    return map.has(chapterId) ? map.get(chapterId) : null;
}

module.exports = { chapterDisplayLabels, chapterDisplayLabel };
