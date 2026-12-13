// ======================================================
// rev — the edit counter of a scene, a page and a location (EDITOR_LAYOUT_V2 §6.3)
// ======================================================
// A stored integer `rev` in the object itself; absent (an older book) — 0. It
// answers one question: «was this changed since I read it?». PATCH takes an
// optional `if_rev` and refuses a stale one with 409 rev_conflict; without
// `if_rev` it writes as before (older clients).
//
// Nobody but stampRevs sets it. The writer compares the book on disk with the
// book about to be written: an element whose content differs gets rev + 1, any
// other keeps the rev of the disk. So every way of writing counts — PATCH, units,
// full-text, looks, PUT /book, the assistant — and a rev that came in a request
// body is never believed. A write of the same values is not a change: the diff
// compares a location as a whole object, a bare rev + 1 would make the pictures
// of all its scenes stale.
//
// Not the hero's rev: that one is a hash of the file, computed, never stored.

'use strict';

const { isDeepStrictEqual } = require('util');

const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

/** The rev of a scene, a page or a location; anything that is not a counter is 0. */
function revOf(target) {
    const rev = target && target.rev;
    return Number.isSafeInteger(rev) && rev > 0 ? rev : 0;
}

/** Every versioned element of a book: key → object. */
function targetsOf(book) {
    const out = new Map();
    if (!isObj(book)) return out;
    const page = (p) => { if (isObj(p) && p.page_id) out.set(`page:${p.page_id}`, p); };
    const meta = isObj(book.book) ? book.book : {};
    page(meta.cover);
    for (const part of (isObj(meta.structure) && Array.isArray(meta.structure.parts) ? meta.structure.parts : [])) {
        if (isObj(part)) { page(part.title_page); page(part.epigraph_page); }
    }
    for (const ch of Array.isArray(book.chapters) ? book.chapters : []) {
        if (!isObj(ch)) continue;
        page(ch.title_page);
        for (const sc of Array.isArray(ch.scenes) ? ch.scenes : []) {
            if (isObj(sc) && sc.scene_id) out.set(`scene:${ch.chapter_id}/${sc.scene_id}`, sc);
        }
    }
    for (const [id, loc] of Object.entries(isObj(book.locations) ? book.locations : {})) {
        if (isObj(loc)) out.set(`location:${id}`, loc);
    }
    return out;
}

/** The content as it lands in the file, without the counter. */
function contentOf(target) {
    const { rev, ...rest } = target;
    return JSON.parse(JSON.stringify(rest));
}

/**
 * Set `rev` of every element of `next` (in place) from the book on disk.
 * @param {object|null} before  the book as it is on disk; null — a new book, left as it is
 * @param {object} next         the book about to be written
 */
function stampRevs(before, next) {
    if (!before || !next) return next;
    const old = targetsOf(before);
    for (const [key, target] of targetsOf(next)) {
        const was = old.get(key);
        let rev = revOf(was);
        if (was && !isDeepStrictEqual(contentOf(was), contentOf(target))) rev += 1;
        if (rev > 0) target.rev = rev; else delete target.rev;
    }
    return next;
}

class IfRevError extends Error {}

/** `if_rev` of a request body: an integer, or null when the client did not send one. */
function readIfRev(body) {
    const v = isObj(body) ? body.if_rev : undefined;
    if (v === undefined || v === null) return null;
    if (!Number.isSafeInteger(v) || v < 0) throw new IfRevError('if_rev must be a non-negative integer');
    return v;
}

/**
 * Answers 400 (a bad if_rev) or 409 rev_conflict itself; true — the route stops.
 * @param {object} target   whose rev is compared
 * @param {object} current  the fields shown to the client (default: the target)
 */
function refusedByRev(req, res, target, current = target) {
    let want;
    try { want = readIfRev(req.body); } catch (err) {
        if (!(err instanceof IfRevError)) throw err;
        res.status(400).json({ error: 'bad_request', code: 'bad_request', message: err.message });
        return true;
    }
    const rev = revOf(target);
    if (want === null || want === rev) return false;
    res.status(409).json({
        error: 'rev_conflict', code: 'rev_conflict', message: 'changed elsewhere since it was read',
        rev, current: { ...current, rev },
    });
    return true;
}

module.exports = { revOf, stampRevs, targetsOf, readIfRev, refusedByRev };
