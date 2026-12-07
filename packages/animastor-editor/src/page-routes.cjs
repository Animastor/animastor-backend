// ======================================================
// page-routes — pages of a VBook 5 book (VBOOK_FORMAT_V5 §4.1, §4.4, §6.2)
// ======================================================
//   POST  /api/v1/book/:bookId/cover          «Добавить обложку» { title, author? }
//   PATCH /api/v1/book/:bookId/pages/:pageId  { fields: { text, style, image.prompt,
//                                               audio.text, audio.voice, audio, hold_seconds } }
// A page is edited by its own panel (text, text for the voice, style,
// prompt). Changing `text` or `style` re-builds `image.prompt` from the
// template unless the same request sends its own prompt. Invalidation is the
// page rule of step 3 (backend page-dirty via bookDiff): text/style/prompt →
// image, audio.text/voice → audio, hold_seconds → nothing.

'use strict';

const pages = require('@animastor/vbook-runtime/pages');

const PAGE_FIELDS = new Set(['text', 'style', 'image.prompt', 'audio.text', 'audio.voice', 'audio', 'hold_seconds']);
const TEXT_MAX = 2000;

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
    if (fields['image.prompt'] !== undefined) {
        const p = fields['image.prompt'];
        if (!str(p) || !p.trim()) throw new PageFieldError('image.prompt', 'image.prompt must be a non-empty string');
        if (promptLimit && p.length > promptLimit) throw new PageFieldError('image.prompt', `image.prompt is longer than ${promptLimit} characters`);
        page.image = { ...(page.image || {}), prompt: p };
    } else if (fields.text !== undefined || fields.style !== undefined) {
        page.image = { ...(page.image || {}), prompt: pages.pagePrompt(page.kind, page.text, page.style) };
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
    const { book: runtime, editorModel, bookDiff, storage, sceneAssetsRepo, log, promptLimit, readBook } = ctx;

    async function syncDirty(bookId, before, after, tag) {
        const diff = bookDiff.computeBookDiff(before, after);
        if (diff.dirty_scenes.length > 0) {
            try {
                await storage.bookSync.reconcileFromDiff(bookId, diff.dirty_scenes, after);
                await sceneAssetsRepo.bumpSceneVersions(bookId, diff.dirty_scenes);
            } catch (syncErr) {
                console.warn(`[${tag}] PG reconcile/bump failed: ${syncErr.message}`);
            }
        }
        return diff;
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
            editorModel.commit(book, null);
            const after = editorModel.read(bookId) || book;
            await syncDirty(bookId, before, after, 'ADD COVER');
            log(`[ADD COVER] ${bookId}: ${cover.page_id}`);
            return res.status(201).json({ saved: true, book_id: bookId, page: after.book.cover || cover });
        } catch (err) {
            console.error('[ADD COVER] Error:', err.message);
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
            const before = JSON.parse(JSON.stringify(book));
            try {
                applyPageFields(found.page, fields, promptLimit);
            } catch (e) {
                if (e instanceof PageFieldError) return res.status(400).json({ error: 'invalid_page_field', field: e.field, message: e.message });
                throw e;
            }
            editorModel.commit(book, null);
            const after = editorModel.read(bookId) || book;
            const diff = await syncDirty(bookId, before, after, 'PATCH PAGE');
            log(`[PATCH PAGE] ${bookId}/${pageId}: fields=${Object.keys(fields).join(', ')}`);
            const saved = runtime.findPage(after, pageId);
            return res.json({
                saved: true, book_id: bookId, page_id: pageId,
                page: saved ? saved.page : found.page, dirty_scenes: diff.dirty_scenes.length,
            });
        } catch (err) {
            console.error('[PATCH PAGE] Error:', err.message);
            return res.status(err.statusCode || 500).json({ error: err.message });
        }
    });
}

module.exports = { registerPageRoutes, applyPageFields, PAGE_FIELDS, PageFieldError };
