// ======================================================
// page-composite — the picture of a page with its text, cached on disk
// ======================================================
// animastor-docs architecture/VBOOK_FORMAT_V5.md §6.5: the background of an
// overlay page is the file the model drew ({book}__pages_{page_id}_page.png,
// accepted by orchestration v2). What the player, the editor, the export and
// the storyboard show is the background with the text laid over it:
//
//   {book}__pages_{page_id}_page.t<h12>.png,  h12 = sha256(background version
//                                              + page-text-render.renderKey(page))
//
// The composite is derived: no scene_assets row, never stale — a new text or
// text layer is a new name, drawn on first request (≈0.1–0.3 s) and the old
// composites of that page are removed. Page / book deletion removes them with
// the other files of the prefix (entity-cleanup `{prefix}_*.png`, book-artifacts
// `{book}_*`).

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const render = require('./page-text-render');

const COMPOSITE_RE = /\.t[0-9a-f]{12}\.png$/;
const inflight = new Map();

/** Is `name` a composite file (not a background)? */
const isComposite = (name) => COMPOSITE_RE.test(String(name || ''));

/** The composite name of a background name for a background version and a page. */
function compositeName(backgroundName, backgroundVersion, page) {
    const h = crypto.createHash('sha256').update(`${backgroundVersion || ''}\n${render.renderKey(page)}`).digest('hex').slice(0, 12);
    return String(backgroundName).replace(/\.png$/, `.t${h}.png`);
}

/** A short version of the composite (the `?v=` of the media URL): background version + text. */
function compositeVersion(backgroundVersion, page) {
    return crypto.createHash('sha256').update(`${backgroundVersion || ''}\n${render.renderKey(page)}`).digest('hex').slice(0, 16);
}

function removeSiblings(dir, backgroundName, keep) {
    const stem = String(backgroundName).replace(/\.png$/, '.t');
    let names = [];
    try { names = fs.readdirSync(dir); } catch (_) { return 0; }
    let n = 0;
    for (const f of names) {
        if (f === keep || !f.startsWith(stem) || !isComposite(f)) continue;
        try { fs.unlinkSync(path.join(dir, f)); n++; } catch (_) { /* best effort */ }
    }
    return n;
}

/**
 * The composite file of a page: drawn when it is not on disk yet.
 * @param {object} o
 * @param {string} o.background         path of the background PNG
 * @param {string} o.backgroundVersion  its content version (scene_assets sha256, else mtime)
 * @param {object} o.page               the page (kind, text, style, text_layer)
 * @param {Function} [o.log]
 * @returns {Promise<string>} path of the composite
 */
async function ensure(o) {
    const dir = path.dirname(o.background);
    const bgName = path.basename(o.background);
    const name = compositeName(bgName, o.backgroundVersion, o.page);
    const file = path.join(dir, name);
    if (fs.existsSync(file)) return file;
    if (inflight.has(file)) return inflight.get(file);
    const job = (async () => {
        const started = Date.now();
        const { png, meta } = await render.compose(o.background, o.page);
        const tmp = `${file}.part-${process.pid}`;
        fs.writeFileSync(tmp, png);
        fs.renameSync(tmp, file);
        const removed = removeSiblings(dir, bgName, name);
        if (o.log) o.log(`[PAGE-TEXT] ${name}: ${meta.font} ${meta.effect} ${meta.color} ${meta.main_px}px${meta.overflow ? ' overflow' : ''} in ${Date.now() - started} ms${removed ? `, ${removed} old removed` : ''}`);
        return file;
    })();
    inflight.set(file, job);
    try { return await job; } finally { inflight.delete(file); }
}

module.exports = { ensure, compositeName, compositeVersion, isComposite, COMPOSITE_RE };
