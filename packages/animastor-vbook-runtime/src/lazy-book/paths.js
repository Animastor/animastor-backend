const path = require('path');
const crypto = require('crypto');
const { getBooksRoot } = require('../books-root');

function getBooksDir() { return getBooksRoot(); }
const { assertBookId, joinInside } = require('../safe-paths');

function getBookDir(bookId) { assertBookId(bookId); return joinInside(getBooksDir(), bookId); }
function getSourcePath(bookDir) { return path.join(bookDir, 'source.txt'); }
function getManifestPath(bookDir) { return path.join(bookDir, 'manifest.json'); }
function getBookMetaPath(bookDir) { return path.join(bookDir, 'book.json'); }
function getCharactersDir(bookDir) { return joinInside(bookDir, 'characters'); }
function getBiblePath(bookDir) { return path.join(bookDir, 'bible.json'); }
function getLocationsPath(bookDir) { return path.join(bookDir, 'locations.json'); }
function getBehaviourPath(bookDir) { return path.join(bookDir, 'behaviour.json'); }
function getChapterDir(bookDir) { return path.join(bookDir, 'chapters'); }
function getChapterPath(bookDir, file) { return path.join(getChapterDir(bookDir), file); }
function getCoverPath(bookDir) { return path.join(bookDir, 'cover.json'); }

function generateId(prefix) {
    return prefix + '-' + crypto.randomBytes(4).toString('hex');
}
const chapterId = () => generateId('ch');
const sceneId = () => generateId('sc');
const unitId = () => generateId('iu');

function slugifyTitle(title) {
    return String(title || '')
        .toLowerCase()
        .replace(/[^a-z0-9\u0400-\u04FF]+/g, '_')
        .replace(/^_+|_+$/g, '')
        .substring(0, 48)
        .replace(/_+$/g, '');
}

// `<slug>_<ms>`. The id must satisfy safe-paths BOOK_ID_RE and may not start
// with `_`: a title whose slug came out empty (all separators/symbols, or a
// name that lost every letter to a bad encoding) used to yield `_<ms>`, which
// the import route refused as INVALID_BOOK_ID. Fallback `book`.
function generateBookId(title) {
    const text = typeof title === 'string' ? title.trim() : '';
    const base = text ? slugifyTitle(text) : 'imported';
    return (base || 'book') + '_' + Date.now();
}

module.exports = {
    getBooksDir, getBookDir, getSourcePath, getManifestPath, getBookMetaPath,
    getCharactersDir, getBiblePath, getLocationsPath, getBehaviourPath, getChapterDir, getChapterPath, getCoverPath,
    generateId, chapterId, sceneId, unitId, generateBookId,
};
