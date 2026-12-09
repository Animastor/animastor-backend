// Book source / snapshot routes.
//
// Split out of book-routes.cjs (Architectural Debt #3, sub-registrar pattern).
// VBook 5 (VBOOK_FORMAT_V5 §9): the lazy-parse routes (POST /lazy-parse,
// /lazy-parse-to) are gone together with the lazy-parse path; this file keeps
// the two live endpoints of the former parse-routes.cjs.
//
// ctx fields used here: { lazyBook, bookSnapshot, log }
//
// Multipart upload ingestion is POST /book/import (import-routes.cjs).
// POST /api/v1/book/import-text was removed 2026-11-28 (no callers; ORCHESTRATION_V2 §11.3).

module.exports = function registerSourceRoutes(app, ctx) {
    const { lazyBook, bookSnapshot, log } = ctx;

    // GET /api/v1/book/:bookId/source — raw source text of a draft book.
    app.get('/api/v1/book/:bookId/source', async (req, res) => {
        try {
            const { bookId } = req.params;
            const draft = lazyBook.loadDraftBook(bookId);
            if (!draft || !draft.sourceText) return res.status(404).json({ error: 'Source text not found' });
            res.setHeader('Content-Type', 'text/plain; charset=utf-8');
            return res.send(draft.sourceText);
        } catch (err) {
            console.error('SOURCE ERROR:', err);
            return res.status(400).json({ error: err.message || 'unknown error' });
        }
    });

    // POST /api/v1/book/:bookId/snapshot — persist a book snapshot to disk.
    app.post('/api/v1/book/:bookId/snapshot', async (req, res) => {
        try {
            const { bookId } = req.params;
            const result = await bookSnapshot.saveBookSnapshot(bookId);
            if (!result) return res.status(404).json({ error: 'Book not found' });
            return res.json({ saved: true, path: result });
        } catch (err) {
            console.error('SNAPSHOT ERROR:', err);
            return res.status(400).json({ error: err.message || 'unknown error' });
        }
    });

    log('[ROUTES] Book source routes loaded');
};
