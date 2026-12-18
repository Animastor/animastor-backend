// ======================================================
// page-routes — pages of a VBook 5 book (VBOOK_FORMAT_V5 §4.1, §4.4, §6.2)
// ======================================================
//   POST  /api/v1/book/:bookId/cover          «Добавить обложку» { title, author? }
//   DELETE /api/v1/book/:bookId/cover         remove the cover page + its files (as a scene)
//   PATCH /api/v1/book/:bookId/pages/:pageId  { fields: { text, style, image.prompt,
//                                               audio.text, audio.voice, audio, hold_seconds,
//                                               text_layer, text_rendering } }
//   POST  /api/v1/book/:bookId/chapters/:chapterId/title-page/rebuild
//                                             rebuild the chapter title page from the chapter
//                                             heading (label / number_text / title) — explicit:
//                                             PATCH title never rebuilds it (manual edits stay)
// A page is edited by its own panel (text, text for the voice, style,
// prompt, text layer). 0.16.0 (VBOOK_FORMAT_V5 §6.5, page text by overlay):
// the stored auto prompt is the BACKGROUND prompt (no text); the text never
// rebuilds it. `style` or the zone of `text_layer` rebuild it when it was auto
// (runtime rebuiltPagePrompt) and the request sends no prompt of its own; a
// person's prompt is kept. `text_layer` — an object of fields over the current
// layer (font, weight, italic, size, zone, align, color, effect), null — the
// defaults of the kind; `text_rendering` — null | "overlay" | "model".
// Invalidation is the backend page rule (page-dirty via bookDiff, by mode):
// overlay — style / zone / prompt → image, the text and the rest of the layer
// → nothing (laid over on read); model — text / style / prompt → image;
// audio.text/voice → audio; hold_seconds → nothing.

'use strict';

const pages = require('@animastor/vbook-runtime/pages');
const { revOf, refusedByRev } = require('./rev.cjs');

// 0.9.0 (VBook 5 step 4c): the step after every commit (host book-persist)
const { createAfterCommit } = require('./after-commit.cjs');
const PAGE_FIELDS = new Set(['text', 'style', 'image.prompt', 'audio.text', 'audio.voice', 'audio', 'hold_seconds', 'text_layer', 'text_rendering']);
const TEXT_MAX = 2000;
const PAGES_CHAPTER = '_pages';

class PageFieldError extends Error {
    constructor(field, message) { super(message); this.field = field; }
}

const str = (v) => typeof v === 'string';

/** Apply `fields` to a page in place. Throws PageFieldError on a bad value. */
function applyPageFields(page, fields, promptLimit) {
    const keys = Object.keys(fields);
    const unknown = keys.filter((k) => !PAGE_FIELDS.has(k));
    if (unknown.length) throw new PageFieldError(unknown[0], `unknown page field: ${unknown.join(', ')}`);
    if (keys.length === 0) throw new PageFieldError(null, 'no fields');
    const before = { ...page, image: page.image ? { ...page.image } : page.image };

    if (fields.text !== undefined) {
        if (!str(fields.text) || !fields.text.trim()) throw new PageFieldError('text', 'text must be a non-empty string');
        if (fields.text.length > TEXT_MAX) throw new PageFieldError('text', `text is longer than ${TEXT_MAX} characters`);
        page.text = fields.text;
    }
    if (fields.style !== undefined) {
        if (!str(fields.style) || !fields.style.trim()) throw new PageFieldError('style', 'style must be a non-empty string');
        page.style = fields.style.trim();
    }
    if (fields.audio !== undefined) {
        // only `audio: null` (a page without narration) is accepted as a whole
        if (fields.audio !== null) throw new PageFieldError('audio', 'audio accepts only null; use audio.text / audio.voice');
        page.audio = null;
    }
    if (fields['audio.text'] !== undefined || fields['audio.voice'] !== undefined) {
        const audio = page.audio && typeof page.audio === 'object' ? page.audio : { voice: 'narrator', text: '' };
        if (fields['audio.text'] !== undefined) {
            if (!str(fields['audio.text']) || !fields['audio.text'].trim()) throw new PageFieldError('audio.text', 'audio.text must be a non-empty string (audio: null removes the narration)');
            if (fields['audio.text'].length > TEXT_MAX) throw new PageFieldError('audio.text', `audio.text is longer than ${TEXT_MAX} characters`);
            // the text for the voice is what the person typed (решение 14) — no re-casing
            audio.text = fields['audio.text'];
        }
        if (fields['audio.voice'] !== undefined) {
            if (!str(fields['audio.voice']) || !fields['audio.voice'].trim()) throw new PageFieldError('audio.voice', 'audio.voice must be a non-empty string');
            audio.voice = fields['audio.voice'].trim();
        }
        if (!audio.text || !audio.text.trim()) throw new PageFieldError('audio.text', 'a page with narration needs audio.text');
        page.audio = audio;
    }
    if (fields.hold_seconds !== undefined) {
        const h = fields.hold_seconds;
        if (h !== null && !(typeof h === 'number' && Number.isFinite(h) && h > 0 && h <= 600)) {
            throw new PageFieldError('hold_seconds', 'hold_seconds must be null or a number of seconds in (0, 600]');
        }
        page.hold_seconds = h;
    }
    if (fields.text_rendering !== undefined) {
        const m = fields.text_rendering;
        if (!(m === null || pages.TEXT_RENDERINGS.includes(m))) throw new PageFieldError('text_rendering', `text_rendering must be null or one of ${pages.TEXT_RENDERINGS.join(', ')}`);
        page.text_rendering = m;
    }
    if (fields.text_layer !== undefined) {
        const r = pages.patchTextLayer(page, fields.text_layer);
        if (r.error) throw new PageFieldError(r.field ? `text_layer.${r.field}` : 'text_layer', r.error);
        page.text_layer = r.layer;
    }
    if (fields['image.prompt'] !== undefined) {
        const p = fields['image.prompt'];
        if (!str(p) || !p.trim()) throw new PageFieldError('image.prompt', 'image.prompt must be a non-empty string');
        if (promptLimit && p.length > promptLimit) throw new PageFieldError('image.prompt', `image.prompt is longer than ${promptLimit} characters`);
        page.image = { ...(page.image || {}), prompt: p };
    } else if (fields.style !== undefined || fields.text_layer !== undefined) {
        // §6.5: the background prompt follows the style and the zone — only when it was auto
        const zoneBefore = pages.pageTextLayer(before).zone;
        if (fields.style !== undefined || pages.pageTextLayer(page).zone !== zoneBefore) {
            const rebuilt = pages.rebuiltPagePrompt(before, page);
            if (rebuilt) page.image = { ...(page.image || {}), prompt: rebuilt };
        }
    }
    return page;
}

/**
 * @param {object} app express app
 * @param {object} ctx { book, editorModel, bookDiff, storage, sceneAssetsRepo, log, promptLimit, readBook }
 *   book — the VBook runtime facade (deps.book: findPage)
 *   readBook(req, res, bookId) → book | null (answers 404/409 itself)
 */
function registerPageRoutes(app, ctx) {
    const { book: runtime, editorModel, bookDiff, storage, sceneAssetsRepo, log, promptLimit, readBook, purge } = ctx;
    // 0.9.0 (VBook 5 step 4c): the host book-persist step after every commit
    const afterCommit = ctx.afterCommit
        || createAfterCommit({ editorPorts: {}, bookDiff, storage, sceneAssetsRepo });

    // purgeRemoved=false: DELETE /cover purges and reports the page itself
    function syncDirty(bookId, before, after, tag, opts = {}) {
        return afterCommit(bookId, before, after, { tag, ...opts });
    }

    // «Добавить обложку» (§4.4): the person types the title and the author.
    app.post('/api/v1/book/:bookId/cover', async (req, res) => {
        try {
            const { bookId } = req.params;
            const { title, author } = req.body || {};
            if (!str(title) || !title.trim()) return res.status(400).json({ error: 'title_required', message: 'title must be a non-empty string' });
            if (author !== undefined && author !== null && !str(author)) return res.status(400).json({ error: 'invalid_author', message: 'author must be a string' });
            const book = readBook(req, res, bookId);
            if (!book) return undefined;
            if (book.book && book.book.cover) {
                return res.status(409).json({ error: 'cover_exists', page_id: book.book.cover.page_id });
            }
            const before = JSON.parse(JSON.stringify(book));
            const cover = pages.buildCoverPage(title, author || null, book.book && book.book.language);
            book.book.cover = cover;
            editorModel.commit(book);
            const after = editorModel.read(bookId) || book;
            await syncDirty(bookId, before, after, 'ADD COVER');
            log(`[ADD COVER] ${bookId}: ${cover.page_id}`);
            return res.status(201).json({ saved: true, book_id: bookId, page: after.book.cover || cover });
        } catch (err) {
            console.error('[ADD COVER] Error:', err.message);
            return res.status(err.statusCode || 500).json({ error: err.message });
        }
    });

    // Remove the cover: book.cover = null; its generated files, Redis chunk
    // records and PG rows go the way of a deleted scene (purge.purgeScene of
    // the pair `_pages` / page_id: mp3, chunk mp3, `_page.png`, mp4).
    app.delete('/api/v1/book/:bookId/cover', async (req, res) => {
        try {
            const { bookId } = req.params;
            const book = readBook(req, res, bookId);
            if (!book) return undefined;
            const cover = book.book && book.book.cover;
            if (!cover) return res.status(404).json({ error: 'cover_not_found' });
            const before = JSON.parse(JSON.stringify(book));
            book.book.cover = null;
            editorModel.commit(book);
            // 0.9.0: versions / reconcile of the book; the page itself is purged and reported below
            await syncDirty(bookId, before, editorModel.read(bookId) || book, 'DELETE COVER', { purgeRemoved: false });
            let cleanup = { complete: true, failed_steps: [] };
            if (purge && typeof purge.purgeScene === 'function') {
                try {
                    cleanup = await purge.purgeScene(bookId, PAGES_CHAPTER, cover.page_id);
                } catch (err) {
                    console.warn(`[DELETE COVER] cleanup error for ${bookId}/${cover.page_id}: ${err.message}`);
                    cleanup = { complete: false, failed_steps: ['route_await'] };
                }
            }
            log(`[DELETE COVER] ${bookId}: ${cover.page_id}`);
            return res.json({
                saved: true, book_id: bookId, page_id: cover.page_id,
                cleanup: { complete: !!cleanup.complete, failed_steps: cleanup.failed_steps || [] },
            });
        } catch (err) {
            console.error('[DELETE COVER] Error:', err.message);
            return res.status(err.statusCode || 500).json({ error: err.message });
        }
    });

    // Rebuild the title page of a chapter from its heading by the import code
    // (pages.buildChapterTitlePage). The page keeps its id, style, voice,
    // hold_seconds and source offsets; text, audio.text and the prompt are
    // rebuilt. A chapter without a title page gets one (new id). `body` has none.
    app.post('/api/v1/book/:bookId/chapters/:chapterId/title-page/rebuild', async (req, res) => {
        try {
            const { bookId, chapterId } = req.params;
            const book = readBook(req, res, bookId);
            if (!book) return undefined;
            const ch = (book.chapters || []).find((c) => c && c.chapter_id === chapterId);
            if (!ch) return res.status(404).json({ error: 'chapter_not_found', chapter_id: chapterId });
            const old = ch.title_page && typeof ch.title_page === 'object' ? ch.title_page : null;
            const built = pages.buildChapterTitlePage(ch, { sourceStart: old && Number.isInteger(old.source_start) ? old.source_start : undefined });
            if (!built) {
                return res.status(409).json({ error: 'no_title_page', message: 'this chapter has no heading to put on a title page (type body / no label, number or title)' });
            }
            const before = JSON.parse(JSON.stringify(book));
            let page = built;
            if (old) {
                const style = old.style || built.style;
                page = {
                    ...old,
                    text: built.text,
                    style,
                    // §6.5: the background prompt of the style and of the page's zone (the text is laid over)
                    image: { ...(old.image || {}), prompt: pages.pageBackgroundPrompt(old.kind || built.kind, style, pages.pageTextLayer({ ...old, style }).zone) },
                    audio: built.audio ? { ...built.audio, voice: (old.audio && old.audio.voice) || built.audio.voice } : null,
                };
            }
            ch.title_page = page;
            editorModel.commit(book);
            const after = editorModel.read(bookId) || book;
            const diff = await syncDirty(bookId, before, after, 'REBUILD TITLE PAGE');
            const saved = (after.chapters || []).find((c) => c.chapter_id === chapterId);
            log(`[REBUILD TITLE PAGE] ${bookId}/${chapterId}: ${page.page_id}`);
            return res.json({
                saved: true, book_id: bookId, chapter_id: chapterId, created: !old,
                page: (saved && saved.title_page) || page, dirty_scenes: diff.dirty_scenes.length,
            });
        } catch (err) {
            console.error('[REBUILD TITLE PAGE] Error:', err.message);
            return res.status(err.statusCode || 500).json({ error: err.message });
        }
    });

    app.patch('/api/v1/book/:bookId/pages/:pageId', async (req, res) => {
        try {
            const { bookId, pageId } = req.params;
            const fields = req.body && req.body.fields;
            if (!fields || typeof fields !== 'object' || Array.isArray(fields)) {
                return res.status(400).json({ error: 'Provide "fields"' });
            }
            const book = readBook(req, res, bookId);
            if (!book) return undefined;
            const found = runtime.findPage(book, pageId);
            if (!found) return res.status(404).json({ error: 'page_not_found', page_id: pageId });
            if (refusedByRev(req, res, found.page)) return undefined;
            const before = JSON.parse(JSON.stringify(book));
            try {
                applyPageFields(found.page, fields, promptLimit);
            } catch (e) {
                if (e instanceof PageFieldError) return res.status(400).json({ error: 'invalid_page_field', field: e.field, message: e.message });
                throw e;
            }
            editorModel.commit(book);
            const rev = revOf(found.page);
            const after = editorModel.read(bookId) || book;
            const diff = await syncDirty(bookId, before, after, 'PATCH PAGE');
            log(`[PATCH PAGE] ${bookId}/${pageId}: fields=${Object.keys(fields).join(', ')}`);
            const saved = runtime.findPage(after, pageId);
            return res.json({
                saved: true, book_id: bookId, page_id: pageId, rev,
                page: saved ? saved.page : found.page, dirty_scenes: diff.dirty_scenes.length,
            });
        } catch (err) {
            console.error('[PATCH PAGE] Error:', err.message);
            return res.status(err.statusCode || 500).json({ error: err.message });
        }
    });
}

module.exports = { registerPageRoutes, applyPageFields, PAGE_FIELDS, PageFieldError };
