// ======================================================
// Lazy Book — Metadata
// ======================================================

const fs = require('fs');
const { getBookMetaPath } = require('./paths');

function updateBookMetadata(bookDir, updates) {
    const bp = getBookMetaPath(bookDir);
    if (!fs.existsSync(bp)) return;
    const bookMeta = JSON.parse(fs.readFileSync(bp, 'utf8'));
    let changed = false;
    if (updates.author && !bookMeta.author) {
        bookMeta.author = updates.author;
        changed = true;
    }
    if (updates.title && !bookMeta.title) {
        bookMeta.title = updates.title;
        changed = true;
    }
    if (updates.structure) {
        // VBook 5: has_prologue / has_epilogue are gone (V5 решение 10) and
        // structure.parts (with part_id and pages) is written by create.js.
        // The detector chapter map is an ANALYSIS cache, not the chapters of the
        // book (those are chapters/*.json in structure.chapters_order): it lives
        // in book.json.analysis.structure_map (V5 step 4b). Old field dropped.
        if (updates.structure.chapters) {
            bookMeta.analysis = {
                ...(bookMeta.analysis && typeof bookMeta.analysis === 'object' ? bookMeta.analysis : {}),
                structure_map: {
                    chapters: updates.structure.chapters,
                    parts: Array.isArray(updates.structure.parts) ? updates.structure.parts : [],
                    segments: Array.isArray(updates.structure.segments) ? updates.structure.segments : [],
                    detected_at: new Date().toISOString(),
                },
            };
            if (bookMeta.structure) delete bookMeta.structure.chapters;
            changed = true;
        }
    }
    if (changed) {
        bookMeta.updated_at = new Date().toISOString();
        fs.writeFileSync(bp, JSON.stringify(bookMeta, null, 2));
        console.log(`[LAZY-BOOK] Metadata updated: ${Object.keys(updates).join(', ')}`);
    }
}

/**
 * The detector chapter map of a book (book.json.analysis.structure_map), or
 * null. A book written before 0.10.2 kept it in structure.chapters — read too.
 * @returns {{ chapters: object[], parts: object[], segments: object[] }|null}
 */
function readStructureMap(bookMeta) {
    const m = bookMeta && bookMeta.analysis && bookMeta.analysis.structure_map;
    if (m && Array.isArray(m.chapters)) {
        return { chapters: m.chapters, parts: Array.isArray(m.parts) ? m.parts : [], segments: Array.isArray(m.segments) ? m.segments : [] };
    }
    const legacy = bookMeta && bookMeta.structure && bookMeta.structure.chapters;
    return Array.isArray(legacy) ? { chapters: legacy, parts: [], segments: [] } : null;
}

module.exports = {
    readStructureMap,
    updateBookMetadata,
};
