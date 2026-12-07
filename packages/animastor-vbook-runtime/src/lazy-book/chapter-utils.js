// ======================================================
// Lazy Book — Chapter Utilities
// ======================================================

const fs = require('fs');
const path = require('path');
const { extractSceneTitle, isGenericSceneTitle } = require('../scene-title-utils');

// Typography page prompts live in ../pages.cjs (VBook 5: pages are their own
// entity — cover, part title, epigraph, chapter title). Re-exported below for
// callers of the v4 names.
const pages = require('../pages.cjs');

// extractSceneTitle and isGenericSceneTitle imported from shared utils/scene-title-utils.

// ── Chapter files on disk ─────────────────────────────────────────────
// One segment_index = one chapter file (bootstrap idempotency, 2026-11-26;
// VBOOK_FORMAT_V5 §4.2: segment_index is the former chapter_index). Two files
// with the same segment_index mean two runs minted the same chapter twice
// (ba_1795695606197: two «Пролог» files in chapters_order). This is an
// error, never a silent duplicate. Chapters made in the editor have no
// segment_index and take no part in this.

class DuplicateSegmentIndexError extends Error {
    constructor(segmentIndex, files) {
        super(`chapters: два файла главы с segment_index=${segmentIndex} (${files.join(', ')}) — ` +
            'одна глава создана дважды (параллельный bootstrap?); удалите лишний файл, ' +
            'chapters_order не изменён');
        this.name = 'DuplicateSegmentIndexError';
        this.code = 'duplicate_segment_index';
        this.segmentIndex = segmentIndex;
        this.files = files;
    }
}

/**
 * Read every chapter file of chDir. Broken JSON is kept with ch=null.
 * @returns {Array<{file: string, ch: object|null}>}
 */
function readChapterFiles(chDir) {
    if (!fs.existsSync(chDir)) return [];
    return fs.readdirSync(chDir).filter(f => f.endsWith('.json')).sort().map((file) => {
        try { return { file, ch: JSON.parse(fs.readFileSync(path.join(chDir, file), 'utf8')) }; }
        catch (_) { return { file, ch: null }; }
    });
}

const hasSegmentIndex = (ch) => !!ch && Number.isInteger(ch.segment_index);

/** Throws DuplicateSegmentIndexError when two files share a segment_index. */
function assertUniqueSegmentIndex(entries) {
    const byIndex = new Map();
    for (const { file, ch } of entries) {
        if (!hasSegmentIndex(ch)) continue;
        if (!byIndex.has(ch.segment_index)) byIndex.set(ch.segment_index, []);
        byIndex.get(ch.segment_index).push(file);
    }
    for (const [idx, files] of byIndex) {
        if (files.length > 1) throw new DuplicateSegmentIndexError(idx, files);
    }
}

/**
 * The chapter file with this segment_index, or null. Throws on duplicates.
 * @returns {{file: string, ch: object}|null}
 */
function findChapterBySegmentIndex(chDir, segmentIndex) {
    const entries = readChapterFiles(chDir);
    assertUniqueSegmentIndex(entries);
    return entries.find(e => hasSegmentIndex(e.ch) && e.ch.segment_index === segmentIndex) || null;
}

/**
 * chapters_order with `file` placed by its segment_index (§4.2): right after
 * the LAST chapter of the list whose segment_index is smaller; first when
 * there is none. The order is never re-sorted — chapters made in the editor
 * (no segment_index) stay where a person put them. A file already listed
 * keeps its place.
 * @param {string[]} order current chapters_order
 * @param {string} file chapter file name (ch-XXXXXXXX.json)
 * @param {number} segmentIndex
 * @param {(file: string) => (object|null)} readChapter reads a listed chapter
 * @returns {string[]} the new order (a copy)
 */
function insertIntoChaptersOrder(order, file, segmentIndex, readChapter) {
    const list = Array.isArray(order) ? order.slice() : [];
    if (list.includes(file)) return list;
    let at = 0;
    for (let i = 0; i < list.length; i++) {
        const ch = readChapter(list[i]);
        if (hasSegmentIndex(ch) && ch.segment_index < segmentIndex) at = i + 1;
    }
    list.splice(at, 0, file);
    return list;
}

module.exports = {
    buildTypographyPagePrompt: pages.buildTypographyPagePrompt,
    typographyStyleDescriptor: pages.typographyStyleDescriptor,
    TYPOGRAPHY_LAYOUT: pages.TYPOGRAPHY_LAYOUT,
    extractSceneTitle,
    isGenericSceneTitle,
    DuplicateSegmentIndexError,
    readChapterFiles,
    assertUniqueSegmentIndex,
    findChapterBySegmentIndex,
    insertIntoChaptersOrder,
};
