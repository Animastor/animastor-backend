// ======================================================
// reference-freshness — does a reference still match the passport it was made from?
// ======================================================
// IMAGE_REFERENCES.md §7.1. THE one rule, shared by portraits (./image-refs.cjs) and
// voices (./voice): the ports only supply the two hashes.
//
//   fresh         — made from the text the hero has now (or nothing is known about its
//                   source text: an old reference is never broken by this check);
//   stale         — made from another text: generation does not use it, the hero is
//                   treated as a hero without a reference; the file stays;
//   user_uploaded — a person's own file: always used, never stale.
//
// `warning` = reference_passport_changed when the text differs — for stale and for an
// uploaded reference (there it is only a note in the card). Computed, never stored.

'use strict';

const fs = require('fs');

const REFERENCE_FRESHNESS = Object.freeze(['fresh', 'stale', 'user_uploaded']);
const PASSPORT_CHANGED = 'reference_passport_changed';
const SHA256_RE = /^[0-9a-f]{64}$/;

/**
 * @param {object} p
 * @param {string} [p.source]               source of the reference; 'uploaded' — a person's file
 * @param {string|null} p.sourceSha         hash of the text the reference was made from; null — unknown
 * @param {string|null|Array} p.currentSha  hash(es) of the text the hero has now (any match = unchanged)
 * @returns {{state:'fresh'|'stale'|'user_uploaded', warning:string|null}}
 */
function referenceFreshness({ source, sourceSha, currentSha }) {
    const known = typeof sourceSha === 'string' && SHA256_RE.test(sourceSha);
    const changed = known && !(Array.isArray(currentSha) ? currentSha : [currentSha]).includes(sourceSha);
    const warning = changed ? PASSPORT_CHANGED : null;
    if (source === 'uploaded') return { state: 'user_uploaded', warning };
    return { state: changed ? 'stale' : 'fresh', warning };
}

/**
 * The candidate metadata next to a reference file (<name>.json), or null: absent, not a
 * regular file, not JSON, or written for other bytes (its sha256 is not the reference's).
 */
function readSidecar(file, sha256) {
    const p = file.replace(/\.[a-z0-9]+$/i, '.json');
    try {
        if (!fs.lstatSync(p).isFile()) return null;
        const j = JSON.parse(fs.readFileSync(p, 'utf8'));
        if (!j || typeof j !== 'object' || Array.isArray(j)) return null;
        return typeof j.sha256 === 'string' && j.sha256 !== sha256 ? null : j;
    } catch (_) { return null; }
}

module.exports = { REFERENCE_FRESHNESS, PASSPORT_CHANGED, referenceFreshness, readSidecar };
