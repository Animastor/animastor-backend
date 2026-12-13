// ======================================================
// book-events — «the book was changed» (EDITOR_LAYOUT_V2 §6.3)
// ======================================================
// Every write of a book publishes one event, so that an editor open on another
// device re-reads the book instead of showing (and overwriting) an old copy:
//
//   { type: 'book_changed', book_id, version, targets: [{kind, id, rev}], client_id? }
//
// Where the writes are caught — three seams of the composition root:
//   wrapEditorModel(model)  every commit and every hero file written through the
//                           editor model: the editor routes, pages, locations,
//                           heroes, voice and portrait references;
//   wrapPersist(persist)    writes past the editor model: the assistant, the
//                           import, the bootstrap windows of a TXT book;
//   onProgress(evt)         the end of a generation command.
//
// Redis keeps only what is temporary:
//   animastor:book-events:{bookId}    pub/sub channel
//   animastor:book-version:{bookId}   counter, +1 per write. It starts from the
//                                     clock (ms), so a lost or expired key never
//                                     makes the number go back.
// Publishing is fire-and-forget: a Redis failure never fails a write.
//
// client_id — header X-Client-Id of the request that wrote (one per browser tab
// or app process); the client ignores its own events. It travels in an
// AsyncLocalStorage, so no writer has to pass it on. Background work (import
// windows, generation) has none: its result is news to everybody.

'use strict';

const { AsyncLocalStorage } = require('async_hooks');
const { isDeepStrictEqual } = require('util');
const crypto = require('crypto');
const { serializeCharacter } = require('@animastor/vbook-runtime/character-store.cjs');

const CHANNEL_PREFIX = 'animastor:book-events:';
const channelOf = (bookId) => `animastor:book-events:${bookId}`;
const versionKey = (bookId) => `animastor:book-version:${bookId}`;
const VERSION_TTL_SEC = 30 * 24 * 3600;
/** More changed elements than this are announced as the whole book. */
const MAX_TARGETS = 100;
const CLIENT_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const GENERATION_END_DELAY_MS = 300;

const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const plain = (v) => (v === undefined ? null : JSON.parse(JSON.stringify(v)));

/** The stored hero's rev — the same hash GET /book shows (@animastor/editor hero-api). */
function heroRev(hero) {
    return crypto.createHash('sha256').update(serializeCharacter(hero), 'utf8').digest('hex').slice(0, 16);
}

/** Every element of a book a client can hold a copy of: "kind id" → { kind, id, content, rev }. */
function elementsOf(book) {
    const out = new Map();
    const put = (kind, id, content, rev = null) => out.set(`${kind} ${id}`, { kind, id, content: plain(content), rev });
    const revOf = (o) => (Number.isSafeInteger(o.rev) && o.rev > 0 ? o.rev : 0);
    const page = (p) => {
        if (!isObj(p) || !p.page_id) return null;
        const { rev, ...content } = p;
        put('page', p.page_id, content, revOf(p));
        return p.page_id;
    };
    const meta = isObj(book.book) ? book.book : {};
    const structure = isObj(meta.structure) ? meta.structure : {};
    const parts = (Array.isArray(structure.parts) ? structure.parts : [])
        .map((p) => (isObj(p) ? { ...p, title_page: page(p.title_page), epigraph_page: page(p.epigraph_page) } : p));
    const chapters = (Array.isArray(book.chapters) ? book.chapters : []).filter(isObj);
    for (const ch of chapters) {
        const scenes = (Array.isArray(ch.scenes) ? ch.scenes : []).filter(isObj);
        for (const sc of scenes) {
            const { rev, ...content } = sc;
            put('scene', `${ch.chapter_id}/${sc.scene_id}`, content, revOf(sc));
        }
        put('chapter', ch.chapter_id, { ...ch, title_page: page(ch.title_page), scenes: scenes.map((s) => s.scene_id) });
    }
    for (const [id, loc] of Object.entries(isObj(book.locations) ? book.locations : {})) {
        if (!isObj(loc)) continue;
        const { rev, ...content } = loc;
        put('location', id, content, revOf(loc));
    }
    for (const hero of Array.isArray(book.heroes) ? book.heroes : []) {
        if (isObj(hero) && hero.id) put('hero', hero.id, hero, heroRev(hero));
    }
    const bookId = (isObj(book.manifest) && book.manifest.book_id) || meta.book_id || '';
    put('book', bookId, {
        meta: { ...meta, cover: page(meta.cover), structure: { ...structure, parts } },
        bible: book.bible, behaviour: book.behaviour, chapters: chapters.map((c) => c.chapter_id),
    });
    return out;
}

/**
 * What differs between two states of a book, as event targets. A removed element
 * has rev null. `null` — no comparison is possible: the whole book.
 */
function changedTargets(bookId, before, after) {
    const whole = [{ kind: 'book', id: bookId, rev: null }];
    if (!before || !after) return whole;
    const was = elementsOf(before);
    const now = elementsOf(after);
    const out = [];
    for (const [key, el] of now) {
        const old = was.get(key);
        if (!old || !isDeepStrictEqual(old.content, el.content)) out.push({ kind: el.kind, id: el.id, rev: el.rev });
    }
    for (const [key, el] of was) if (!now.has(key)) out.push({ kind: el.kind, id: el.id, rev: null });
    return out.length > MAX_TARGETS ? whole : out;
}

/**
 * @param {object} deps
 * @param {object} deps.redis            ioredis client (duplicate() for the subscriber)
 * @param {Function} deps.loadBook       (bookId) → the book on disk | null; may throw
 * @param {Function} [deps.commandRow]   (commandId) → {book_id, status} | null — generation commands
 * @param {Function} [deps.warn]
 */
function createBookEvents({ redis, loadBook, commandRow = null, warn = (m) => console.warn(m) }) {
    const requestContext = new AsyncLocalStorage();
    const subscribers = new Map(); // bookId → Set<{onEvent, onResync}>
    const announcedCommands = new Map(); // command_id → ts
    const pendingCommands = new Map(); // command_id → timer
    let sub = null; // the one subscriber connection of the process
    let subReady = null;

    const readBook = (bookId) => { try { return loadBook(bookId); } catch (_) { return null; } };

    // ── client id ───────────────────────────────────────
    /** Remembers X-Client-Id for everything the request does. */
    function clientIdMiddleware(req, res, next) {
        const raw = req.headers['x-client-id'];
        const clientId = typeof raw === 'string' && CLIENT_ID_RE.test(raw) ? raw : null;
        requestContext.run({ clientId }, next);
    }
    const currentClientId = () => requestContext.getStore()?.clientId || null;

    // ── version ─────────────────────────────────────────
    async function bumpVersion(bookId) {
        const key = versionKey(bookId);
        await redis.set(key, String(Date.now()), 'EX', VERSION_TTL_SEC, 'NX');
        const version = await redis.incr(key);
        await redis.expire(key, VERSION_TTL_SEC);
        return Number(version);
    }

    /** The current number; the first question about a book starts its counter. */
    async function version(bookId) {
        const key = versionKey(bookId);
        await redis.set(key, String(Date.now()), 'EX', VERSION_TTL_SEC, 'NX');
        return Number(await redis.get(key));
    }

    // ── publish ─────────────────────────────────────────
    /** @returns {Promise<void>} never rejects */
    async function publish(bookId, targets, { clientId = currentClientId() } = {}) {
        try {
            const event = { type: 'book_changed', book_id: bookId, version: await bumpVersion(bookId), targets };
            if (clientId) event.client_id = clientId;
            await redis.publish(channelOf(bookId), JSON.stringify(event));
        } catch (err) {
            warn(`[BOOK-EVENTS] ${bookId}: event not published: ${err.message}`);
        }
    }

    function publishDiff(bookId, before, after, opts) {
        let targets;
        try { targets = changedTargets(bookId, before, after); } catch (err) {
            warn(`[BOOK-EVENTS] ${bookId}: targets unknown: ${err.message}`);
            targets = [{ kind: 'book', id: bookId, rev: null }];
        }
        return publish(bookId, targets, opts);
    }

    // ── the writers ─────────────────────────────────────
    /** The editor model with every write announced; results and errors are the model's own. */
    function wrapEditorModel(model) {
        return {
            ...model,
            commit(book) {
                const bookId = book && book.manifest && book.manifest.book_id;
                const before = bookId ? readBook(bookId) : null;
                const result = model.commit(book);
                // read back: a PUT body may leave out what stays as it is on disk
                if (bookId) publishDiff(bookId, before, readBook(bookId));
                return result;
            },
            heroes(bookId) {
                const store = model.heroes(bookId);
                const changed = (id, hero) => publish(bookId, [{ kind: 'hero', id, rev: hero ? heroRev(hero) : null }]);
                return {
                    ...store,
                    create(hero) { const r = store.create(hero); changed(hero.id, r || hero); return r; },
                    update(heroId, mutate) { const r = store.update(heroId, mutate); if (r) changed(heroId, r); return r; },
                    remove(heroId, options) { const r = store.remove(heroId, options); if (r) changed(heroId, null); return r; },
                    removeEntry(name) {
                        const r = store.removeEntry(name);
                        if (r) publish(bookId, [{ kind: 'book', id: bookId, rev: null }]);
                        return r;
                    },
                };
            },
        };
    }

    /**
     * book-persist for the writers that do not use the editor model. The editor
     * itself keeps the plain service: its commit has already announced the change.
     */
    function wrapPersist(persist) {
        return {
            ...persist,
            async save(bookId, next, opts = {}) {
                const before = opts.before !== undefined ? opts.before : readBook(bookId);
                const r = await persist.save(bookId, next, { ...opts, before });
                await publishDiff(bookId, before, readBook(bookId));
                return r;
            },
            async sync(bookId, before, after, opts) {
                const r = await persist.sync(bookId, before, after, opts);
                await publishDiff(bookId, before, after, { clientId: null });
                return r;
            },
            async syncNew(bookId, after, opts) {
                const r = await persist.syncNew(bookId, after, opts);
                await publishDiff(bookId, null, after, { clientId: null });
                return r;
            },
        };
    }

    // ── the end of a generation command ─────────────────
    /**
     * One PG NOTIFY of the generation ({book_id, command_id}). A command that is no
     * longer active is announced once. The burst of one command is one PG read.
     */
    function onProgress(evt) {
        const id = evt && evt.command_id;
        if (!id || !commandRow || announcedCommands.has(id) || pendingCommands.has(id)) return;
        const timer = setTimeout(async () => {
            pendingCommands.delete(id);
            try {
                const row = await commandRow(id);
                if (!row || row.status === 'active' || announcedCommands.has(id)) return;
                announcedCommands.set(id, Date.now());
                if (announcedCommands.size > 5000) announcedCommands.delete(announcedCommands.keys().next().value);
                await publish(row.book_id, [{ kind: 'generation', id, rev: null }], { clientId: null });
            } catch (err) {
                warn(`[BOOK-EVENTS] command ${id}: ${err.message}`);
            }
        }, GENERATION_END_DELAY_MS);
        timer.unref();
        pendingCommands.set(id, timer);
    }

    // ── subscribe ───────────────────────────────────────
    function ensureSubscriber() {
        if (subReady) return subReady;
        const conn = redis.duplicate();
        sub = conn;
        conn.on('error', (err) => warn(`[BOOK-EVENTS] subscriber: ${err.message}`));
        conn.on('pmessage', (_pattern, channel, message) => {
            const set = subscribers.get(channel.slice(CHANNEL_PREFIX.length));
            if (!set) return;
            let event;
            try { event = JSON.parse(message); } catch (_) { return; }
            for (const s of [...set]) s.onEvent(event);
        });
        subReady = conn.psubscribe(`${CHANNEL_PREFIX}*`).then(() => {
            // ioredis re-subscribes by itself after a lost connection; what was
            // published meanwhile is gone — every client gets the current version
            conn.on('ready', () => { for (const set of subscribers.values()) for (const s of [...set]) s.onResync(); });
        }, (err) => {
            subReady = null;
            sub = null;
            conn.disconnect();
            throw err;
        });
        return subReady;
    }

    /**
     * @param {string} bookId
     * @param {{onEvent: Function, onResync: Function}} handlers
     * @returns {Promise<() => void>} unsubscribe
     */
    async function subscribe(bookId, handlers) {
        await ensureSubscriber();
        if (!subscribers.has(bookId)) subscribers.set(bookId, new Set());
        subscribers.get(bookId).add(handlers);
        return () => {
            const set = subscribers.get(bookId);
            if (!set) return;
            set.delete(handlers);
            if (set.size === 0) subscribers.delete(bookId);
        };
    }

    function close() {
        for (const timer of pendingCommands.values()) clearTimeout(timer);
        pendingCommands.clear();
        subscribers.clear();
        if (sub) sub.disconnect();
        sub = null;
        subReady = null;
    }

    const subscriberCount = (bookId) => (subscribers.get(bookId) || new Set()).size;

    return {
        clientIdMiddleware, currentClientId, wrapEditorModel, wrapPersist, onProgress,
        publish, version, subscribe, subscriberCount, close,
    };
}

module.exports = { createBookEvents, changedTargets, channelOf, versionKey, CLIENT_ID_RE };
