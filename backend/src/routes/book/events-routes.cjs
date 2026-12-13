// ======================================================
// BOOK EVENTS — GET /book/:bookId/events (SSE), GET /book/:bookId/version
// ======================================================
// Contract — animastor-docs 05-frontend/EDITOR_ENTITY_CRUD.md «События книги».
// Access: the composition root mounts the book guard on /api/v1/book/:bookId
// (no identity → 401, somebody else's book → 403); both routes also need a
// signed-in user (a guest → 401).
//
// The stream:
//   data: {"type":"ready","version":N}     on connect, and again after the Redis
//                                          subscription was lost and restored
//   data: {"type":"book_changed",…}        one per write (services/book-events)
//   : ping                                 every 25 s
// `version` lets a client that was away see that it missed something. The server
// ends a stream after an hour: the client reconnects and is authorized anew.

'use strict';

const { requireUser } = require('../../middleware/input-guard');
const { isValidBookId } = require('@animastor/vbook-runtime/safe-paths');

const HEARTBEAT_MS = 25_000;
const MAX_STREAM_MS = 60 * 60_000;
const RETRY_MS = 3000;

/**
 * @param {object} app express
 * @param {{ bookEvents: object, heartbeatMs?: number, maxStreamMs?: number }} deps
 * @returns {{ closeAll: () => void }} closeAll — graceful shutdown: open streams hold the HTTP server
 */
module.exports = function createBookEventsRoutes(app, { bookEvents, heartbeatMs = HEARTBEAT_MS, maxStreamMs = MAX_STREAM_MS }) {
    const open = new Set();

    const bookIdOnly = (req, res, next) => (isValidBookId(req.params.bookId)
        ? next() : res.status(400).json({ error: 'invalid book id', code: 'invalid_book_id' }));

    app.get('/api/v1/book/:bookId/version', requireUser, bookIdOnly, async (req, res) => {
        try {
            return res.json({ version: await bookEvents.version(req.params.bookId) });
        } catch (err) {
            console.warn(`[BOOK-EVENTS] version of ${req.params.bookId}: ${err.message}`);
            return res.status(503).json({ error: 'events_unavailable', code: 'events_unavailable' });
        }
    });

    app.get('/api/v1/book/:bookId/events', requireUser, bookIdOnly, async (req, res) => {
        const { bookId } = req.params;
        let closed = false;
        let streaming = false;
        let unsubscribe = null;
        const timers = [];
        const queue = []; // events that arrive before the first `ready`

        const write = (chunk) => { if (!closed) res.write(chunk); };
        const send = (payload) => {
            if (streaming) write(`data: ${JSON.stringify(payload)}\n\n`); else queue.push(payload);
        };
        const sendReady = async () => {
            try { send({ type: 'ready', version: await bookEvents.version(bookId) }); } catch (_) { /* Redis again: the next resync */ }
        };
        const cleanup = () => {
            if (closed) return;
            closed = true;
            timers.forEach(clearTimeout);
            open.delete(end);
            if (unsubscribe) unsubscribe();
        };
        function end() {
            cleanup();
            res.end();
        }
        res.on('close', cleanup);
        res.on('error', cleanup);

        let version;
        try {
            const off = await bookEvents.subscribe(bookId, { onEvent: send, onResync: sendReady });
            if (closed) { off(); return; }
            unsubscribe = off;
            version = await bookEvents.version(bookId);
        } catch (err) {
            console.warn(`[BOOK-EVENTS] stream of ${bookId}: ${err.message}`);
            if (!closed) res.status(503).json({ error: 'events_unavailable', code: 'events_unavailable' });
            cleanup();
            return;
        }
        if (closed) return;

        res.setHeader('Content-Type', 'text/event-stream');
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Connection', 'keep-alive');
        res.setHeader('X-Accel-Buffering', 'no'); // nginx: no buffering
        res.flushHeaders();
        open.add(end);
        write(`retry: ${RETRY_MS}\n\n`);
        streaming = true;
        send({ type: 'ready', version });
        queue.splice(0).forEach(send);
        timers.push(setInterval(() => write(': ping\n\n'), heartbeatMs));
        timers.push(setTimeout(end, maxStreamMs));
    });

    return { closeAll: () => { for (const end of [...open]) end(); } };
};

module.exports.HEARTBEAT_MS = HEARTBEAT_MS;
