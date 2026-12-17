// ======================================================
// image-refs — the ONE port to a hero's image references (IMAGE_REFERENCES.md §3, §6)
// ======================================================
// Storage (VBOOK_FORMAT_V4 §5.3, IMAGE_REFERENCES.md §6.2): the hero file
// characters/<id>.json →
//   image_refs[]       — reference pictures; the portrait of the BASE look is the
//                        first element with kind "portrait"
//   looks[].image_ref  — the portrait of a look (same object shape)
// A reference object: { file, sha256, kind?, source?, model?, seed?, locked?, note?,
//                       origin?, auto_verdict?, appearance_sha256? }.
//   outfit_refs{look_id: ref} — the look reference A (§3.5, 0.13.0): the hero from head to toe in the
//                        clothes of the look, one per look incl. "base"; kind "full_body"; also
//                        outfit_sha256, portrait_sha256, waist {file, sha256} (the crop A-waist)
//   origin "auto"        — pinned by the backend itself (stage 3); a person's pin has none
//   auto_verdict         — the verdict it was auto-pinned with: approved | review
//   appearance_sha256    — sha256 of the normalised `appearance` the portrait was drawn
//                          from (Р10: the key «same face»; §7.1: stale after an edit); of an
//                          upload — the appearance at the moment it was uploaded / pinned
//
// The picture itself is content, not part of the .vbook: it lives in
// build_<book_id>/refs/images/<hero id>/. resolveImageRefFile is the only way a
// stored link becomes a path, and it refuses anything outside that folder.
// State (computed, never stored): ok | missing | mismatch | outdated.

'use strict';

const fs = require('fs');
const crypto = require('crypto');
const { isValidHeroId } = require('./heroes.cjs');
const { IMAGE_REF_FILE_RE } = require('./character-validator.cjs');
const { joinInside, assertInside } = require('./safe-paths');
const { referenceFreshness, readSidecar, PASSPORT_CHANGED } = require('./reference-freshness.cjs');

const BASE_LOOK_ID = 'base';
const IMAGE_REF_KINDS = Object.freeze(['portrait', 'full_body', 'other']);
const IMAGE_REF_SOURCES = Object.freeze(['generated', 'uploaded']);
const IMAGE_REF_ORIGINS = Object.freeze(['auto']);
const IMAGE_REF_AUTO_VERDICTS = Object.freeze(['approved', 'review']);
const IMAGE_REF_STATES = Object.freeze(['ok', 'missing', 'mismatch', 'outdated']);
const SHA256_RE = /^[0-9a-f]{64}$/;
/** what follows the appearance in the portrait prompt (§3.1) — also cut off to get the appearance back */
const PORTRAIT_SUFFIX = 'tight close-up portrait, the face fills most of the frame, neutral calm expression, closed mouth, '
    + 'shoulders covered by a plain dark crew-neck top, neutral grey background, soft even light';
/** suffixes of earlier prompts (Р20): portraits without appearance_sha256 still carry them in the candidate metadata */
const OLD_PORTRAIT_SUFFIXES = Object.freeze([
    'close-up portrait, head and shoulders, face fills the frame, neutral grey background, soft even light',
]);

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const str = (v) => (typeof v === 'string' ? v.trim() : '');

// ── appearance ───────────────────────────────────────────────────────────
/**
 * The `appearance` text as it is compared and as it goes into the portrait prompt
 * (IMAGE_REFERENCES.md §3.1, §3.3): NFC, whitespace collapsed, trimmed, the final
 * punctuation cut (as in the frame passport, backend 3ed349b). Not a semantic
 * normalisation: a different wording is a different face.
 */
function normaliseAppearance(text) {
    return String(text == null ? '' : text)
        .normalize('NFC')
        .replace(/\s+/gu, ' ')
        .trim()
        .replace(/[\s.,;:!?…]+$/u, '');
}

/** sha256 (64 hex) of the normalised appearance; null for an empty one. */
function appearanceSha256(text) {
    const t = normaliseAppearance(text);
    return t ? crypto.createHash('sha256').update(t, 'utf8').digest('hex') : null;
}

function findLook(hero, lookId) {
    const looks = Array.isArray(hero && hero.looks) ? hero.looks : [];
    return looks.find((l) => isPlainObject(l) && l.id === lookId) || null;
}

/**
 * The appearance of a look on its own (no scene: no look_patch, no clothes —
 * IMAGE_REFERENCES.md §3.1): base → passport.appearance; a look → its own
 * fields.appearance when not empty, else the base one (an empty value inherits,
 * VBOOK_FORMAT_V4 §4a.2).
 * @returns {null|{look_id:string, appearance:string, inherited:boolean}}
 *          null: no passport (episodic, Р9) or no such look
 */
function lookAppearance(hero, lookId = BASE_LOOK_ID) {
    if (!isPlainObject(hero) || !isPlainObject(hero.passport)) return null;
    const base = normaliseAppearance(hero.passport.appearance);
    if (!lookId || lookId === BASE_LOOK_ID) return { look_id: BASE_LOOK_ID, appearance: base, inherited: false };
    const look = findLook(hero, lookId);
    if (!look) return null;
    const own = isPlainObject(look.fields) ? normaliseAppearance(look.fields.appearance) : '';
    return own ? { look_id: lookId, appearance: own, inherited: false } : { look_id: lookId, appearance: base, inherited: true };
}

/**
 * Which portrait a look uses (Р10, IMAGE_REFERENCES.md §3.3): a look whose
 * appearance is the base one (it changes only the clothes) uses the BASE portrait
 * and gets none of its own.
 * @returns {null|{look_id:string, ref_look:string, appearance:string, appearance_sha256:string|null}}
 *          ref_look — the look whose portrait is used ('base' or lookId)
 */
function portraitLookOf(hero, lookId = BASE_LOOK_ID) {
    const a = lookAppearance(hero, lookId);
    if (!a) return null;
    const sha = appearanceSha256(a.appearance);
    if (a.look_id === BASE_LOOK_ID) return { look_id: BASE_LOOK_ID, ref_look: BASE_LOOK_ID, appearance: a.appearance, appearance_sha256: sha };
    const baseSha = appearanceSha256(lookAppearance(hero, BASE_LOOK_ID).appearance);
    return { look_id: lookId, ref_look: sha === baseSha ? BASE_LOOK_ID : lookId, appearance: a.appearance, appearance_sha256: sha };
}

// ── reference object ─────────────────────────────────────────────────────
function refDir(ref) {
    const file = isPlainObject(ref) && typeof ref.file === 'string' ? ref.file : '';
    const parts = file.split('/');
    return parts.length === 4 && parts[0] === 'refs' && parts[1] === 'images' ? parts[2] : null;
}

/** @returns {string|null} why the reference object is malformed, null when valid */
function imageRefProblem(ref, heroId) {
    if (!isPlainObject(ref)) return 'image_ref must be an object';
    if (typeof ref.file !== 'string' || !IMAGE_REF_FILE_RE.test(ref.file) || ref.file.includes('..')) {
        return 'image_ref.file must be refs/images/<hero id>/<name>.<png|jpg|jpeg|webp>';
    }
    if (heroId !== undefined && refDir(ref) !== heroId) return `image_ref.file must be inside refs/images/${heroId}/`;
    if (typeof ref.sha256 !== 'string' || !SHA256_RE.test(ref.sha256)) return 'image_ref.sha256 must be 64 lowercase hex';
    const opt = (k) => ref[k] !== undefined && ref[k] !== null;
    if (opt('kind') && !IMAGE_REF_KINDS.includes(ref.kind)) return `image_ref.kind must be ${IMAGE_REF_KINDS.join('|')}`;
    if (opt('source') && !IMAGE_REF_SOURCES.includes(ref.source)) return `image_ref.source must be ${IMAGE_REF_SOURCES.join('|')}`;
    if (opt('model') && typeof ref.model !== 'string') return 'image_ref.model must be a string';
    if (opt('seed') && !(Number.isSafeInteger(ref.seed) && ref.seed >= 0)) return 'image_ref.seed must be a non-negative integer';
    if (opt('locked') && typeof ref.locked !== 'boolean') return 'image_ref.locked must be boolean';
    if (opt('note') && (typeof ref.note !== 'string' || ref.note.length > 500)) return 'image_ref.note must be a string (≤ 500)';
    if (opt('origin') && !IMAGE_REF_ORIGINS.includes(ref.origin)) return `image_ref.origin must be ${IMAGE_REF_ORIGINS.join('|')}`;
    if (opt('auto_verdict') && !IMAGE_REF_AUTO_VERDICTS.includes(ref.auto_verdict)) {
        return `image_ref.auto_verdict must be ${IMAGE_REF_AUTO_VERDICTS.join('|')}`;
    }
    if (opt('appearance_sha256') && (typeof ref.appearance_sha256 !== 'string' || !SHA256_RE.test(ref.appearance_sha256))) {
        return 'image_ref.appearance_sha256 must be 64 lowercase hex';
    }
    for (const k of ['outfit_sha256', 'portrait_sha256']) {
        if (opt(k) && (typeof ref[k] !== 'string' || !SHA256_RE.test(ref[k]))) return `image_ref.${k} must be 64 lowercase hex`;
    }
    if (opt('waist')) {
        const p = isPlainObject(ref.waist) ? imageRefProblem({ file: ref.waist.file, sha256: ref.waist.sha256 }, refDir(ref)) : 'must be an object';
        if (p) return `image_ref.waist: ${p}`;
    }
    return null;
}

/**
 * The stored form (white list). The new fields of 0.11.0 — origin, auto_verdict,
 * appearance_sha256 — are KEPT (0.8.0 of the voice port once dropped a new field
 * silently: verification_override). "No value" is an absent key, never null.
 * origin / auto_verdict are kept only together (auto_verdict alone means nothing).
 * @returns {object|null} null for a malformed reference
 */
function normaliseImageRef(ref, heroId) {
    if (imageRefProblem(ref, heroId)) return null;
    const out = { file: ref.file, sha256: ref.sha256 };
    if (IMAGE_REF_KINDS.includes(ref.kind)) out.kind = ref.kind;
    if (IMAGE_REF_SOURCES.includes(ref.source)) out.source = ref.source;
    if (typeof ref.model === 'string' && ref.model) out.model = ref.model;
    if (Number.isSafeInteger(ref.seed) && ref.seed >= 0) out.seed = ref.seed;
    if (typeof ref.locked === 'boolean') out.locked = ref.locked;
    if (typeof ref.note === 'string' && ref.note) out.note = ref.note;
    if (ref.origin === 'auto') {
        out.origin = 'auto';
        if (IMAGE_REF_AUTO_VERDICTS.includes(ref.auto_verdict)) out.auto_verdict = ref.auto_verdict;
    }
    if (typeof ref.appearance_sha256 === 'string' && SHA256_RE.test(ref.appearance_sha256)) out.appearance_sha256 = ref.appearance_sha256;
    if (ref.kind === 'full_body') {
        for (const k of ['outfit_sha256', 'portrait_sha256']) if (typeof ref[k] === 'string' && SHA256_RE.test(ref[k])) out[k] = ref[k];
        if (isPlainObject(ref.waist)) out.waist = { file: ref.waist.file, sha256: ref.waist.sha256 };
    }
    return out;
}

// ── where a look's portrait is stored ────────────────────────────────────
/** index of the base portrait in image_refs[] (first kind "portrait"), or -1 */
function basePortraitIndex(hero) {
    const list = Array.isArray(hero && hero.image_refs) ? hero.image_refs : [];
    return list.findIndex((r) => isPlainObject(r) && r.kind === 'portrait');
}

/**
 * The stored portrait of a look itself (no Р10 fallback): base → image_refs[first
 * portrait]; a look → look.image_ref. null when none.
 */
function getLookImageRef(hero, lookId = BASE_LOOK_ID) {
    if (!isPlainObject(hero)) return null;
    if (!lookId || lookId === BASE_LOOK_ID) {
        const i = basePortraitIndex(hero);
        return i >= 0 ? hero.image_refs[i] : null;
    }
    const look = findLook(hero, lookId);
    return look && isPlainObject(look.image_ref) ? look.image_ref : null;
}

/**
 * The portrait a look USES (Р10): its own, or the base one when the look keeps the
 * base appearance and has none of its own.
 * @returns {null|{ref:object, ref_look:string}}
 */
function resolveLookImageRef(hero, lookId = BASE_LOOK_ID) {
    const own = getLookImageRef(hero, lookId);
    if (own) return { ref: own, ref_look: !lookId ? BASE_LOOK_ID : lookId };
    const p = portraitLookOf(hero, lookId);
    if (p && p.ref_look === BASE_LOOK_ID && lookId !== BASE_LOOK_ID) {
        const base = getLookImageRef(hero, BASE_LOOK_ID);
        if (base) return { ref: base, ref_look: BASE_LOOK_ID };
    }
    return null;
}

/**
 * Pin (or clear with null) the portrait of a look. Mutates the hero; the host
 * persists it (hero store). base → replaces the first image_refs[] portrait or puts
 * the new one first; null removes that element. A look → look.image_ref (null clears).
 * @returns {object|null} the stored reference
 * @throws {Error} code 'look_not_found' | 'bad_reference'
 */
function setLookImageRef(hero, lookId, ref) {
    if (!isPlainObject(hero)) throw Object.assign(new Error('hero required'), { code: 'bad_reference' });
    let stored = null;
    if (ref !== null) {
        const problem = imageRefProblem(ref, hero.id);
        if (problem) throw Object.assign(new Error(problem), { code: 'bad_reference' });
        stored = normaliseImageRef({ ...ref, kind: 'portrait' }, hero.id);
    }
    if (!lookId || lookId === BASE_LOOK_ID) {
        const list = Array.isArray(hero.image_refs) ? hero.image_refs : [];
        const i = basePortraitIndex(hero);
        if (stored === null) {
            if (i >= 0) list.splice(i, 1);
        } else if (i >= 0) {
            list[i] = stored;
        } else {
            list.unshift(stored);
        }
        if (list.length) hero.image_refs = list; else delete hero.image_refs;
        return stored;
    }
    const look = findLook(hero, lookId);
    if (!look) throw Object.assign(new Error(`look ${lookId} not found`), { code: 'look_not_found' });
    look.image_ref = stored;
    return stored;
}

// ── files ────────────────────────────────────────────────────────────────
/**
 * Absolute path of a stored image link — refuses absolute paths, "..",
 * backslashes, NUL, a name outside refs/images/<hero>/ and (when heroId is
 * given) another hero's folder. Symbolic links are refused by the state check.
 * @throws {Error} code 'bad_reference'
 */
function resolveImageRefFile(buildDir, ref, heroId) {
    const bad = (why) => Object.assign(new Error(`bad image reference link: ${why}`), { code: 'bad_reference' });
    const file = isPlainObject(ref) ? ref.file : undefined;
    if (typeof file !== 'string' || !file) throw bad('file is missing');
    if (file.includes('\\') || file.includes('\0') || file.startsWith('/') || /^[A-Za-z]:/.test(file)) throw bad('not a relative link');
    if (file.split('/').some((seg) => seg === '..' || seg === '.' || seg === '') || file.includes('..')) throw bad('path traversal');
    if (!IMAGE_REF_FILE_RE.test(file)) throw bad('must be refs/images/<hero id>/<name>.<png|jpg|jpeg|webp>');
    const [, , dir, name] = file.split('/');
    if (!isValidHeroId(dir)) throw bad('invalid hero id');
    if (heroId !== undefined && dir !== heroId) throw bad(`must be inside refs/images/${heroId}/`);
    try {
        const base = joinInside(buildDir, 'refs', 'images', dir);
        return assertInside(base, joinInside(base, name));
    } catch (_) {
        throw bad('outside the image references folder');
    }
}

/** ok | missing | mismatch of the FILE (symbolic links are not followed). */
function imageRefFileState(buildDir, ref, heroId) {
    if (!buildDir) return 'missing';
    let file;
    try { file = resolveImageRefFile(buildDir, ref, heroId); } catch (_) { return 'missing'; }
    let st = null;
    try { st = fs.lstatSync(file); } catch (_) { st = null; }
    if (!st || !st.isFile()) return 'missing';
    const sha = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    return sha === ref.sha256 ? 'ok' : 'mismatch';
}

/**
 * Hash of the appearance a portrait was made from: the one it remembers, else (an old
 * reference) from the candidate metadata on disk — its hash, or the text of its prompt.
 * null — nothing is known.
 */
function imageRefSourceSha(buildDir, ref, heroId) {
    if (!isPlainObject(ref)) return null;
    if (typeof ref.appearance_sha256 === 'string' && SHA256_RE.test(ref.appearance_sha256)) return ref.appearance_sha256;
    if (!buildDir) return null;
    let meta = null;
    try { meta = readSidecar(resolveImageRefFile(buildDir, ref, heroId), ref.sha256); } catch (_) { return null; }
    if (!meta) return null;
    if (typeof meta.appearance_sha256 === 'string' && SHA256_RE.test(meta.appearance_sha256)) return meta.appearance_sha256;
    const prompt = str(meta.prompt);
    const tail = [PORTRAIT_SUFFIX, ...OLD_PORTRAIT_SUFFIXES].map((s) => `, ${s}`).find((t) => prompt.endsWith(t));
    return tail ? appearanceSha256(prompt.slice(0, -tail.length)) : null;
}

/**
 * fresh | stale | user_uploaded of a portrait (§7.1) against the CURRENT appearance text
 * of the look it belongs to. The clothes are not compared: they are not in the prompt.
 */
function imageRefFreshness(buildDir, ref, heroId, appearance) {
    return referenceFreshness({
        source: ref && ref.source,
        sourceSha: imageRefSourceSha(buildDir, ref, heroId),
        currentSha: appearanceSha256(appearance),
    });
}

/**
 * The portrait generation may use for a look: as resolveLookImageRef, but a stale one
 * does not exist — a look back on the base appearance then takes the base portrait (Р10).
 * The file itself is not checked (imageRefFileState).
 * @returns {null|{ref:object, ref_look:string}}
 */
function usableLookImageRef(buildDir, hero, lookId = BASE_LOOK_ID) {
    const usable = (id) => {
        const ref = getLookImageRef(hero, id);
        const a = ref && lookAppearance(hero, id);
        return a && imageRefFreshness(buildDir, ref, hero.id, a.appearance).state !== 'stale' ? { ref, ref_look: id } : null;
    };
    const look = lookId || BASE_LOOK_ID;
    const own = usable(look);
    if (own || look === BASE_LOOK_ID) return own;
    const p = portraitLookOf(hero, look);
    return p && p.ref_look === BASE_LOOK_ID ? usable(BASE_LOOK_ID) : null;
}

/**
 * Computed state of a reference (never stored):
 *   ok       — the file is there and its sha256 matches;
 *   missing  — no link, a bad link, no regular file;
 *   mismatch — the file changed;
 *   outdated — the file is fine, but the portrait is stale (imageRefFreshness); an upload
 *              never is. File problems win over outdated.
 * @param {object} [opts] { appearance } — the CURRENT appearance of the look (text);
 *        omitted → outdated is not checked
 */
function imageRefState(buildDir, ref, heroId, opts = {}) {
    const fileState = imageRefFileState(buildDir, ref, heroId);
    if (fileState !== 'ok') return fileState;
    if (opts && Object.prototype.hasOwnProperty.call(opts, 'appearance')
        && imageRefFreshness(buildDir, ref, heroId, opts.appearance).state === 'stale') return 'outdated';
    return 'ok';
}

// ── the look reference A (§3.5, Р21) ─────────────────────────────────────
/**
 * What the look reference of a look is made from, without a scene (no look_patch): the appearance
 * and the clothes of the look (an empty field inherits the base one). Every look has its own A, a
 * look that only changes the clothes too (Р10 is about the portrait).
 * @returns {null|{look_id:string, appearance:string, clothes:string, outfit_sha256:string|null}}
 *          null: no passport or no such look; outfit_sha256 null: the appearance is empty
 */
function outfitOf(hero, lookId = BASE_LOOK_ID) {
    const a = lookAppearance(hero, lookId);
    if (!a) return null;
    const look = a.look_id === BASE_LOOK_ID ? null : findLook(hero, a.look_id);
    const own = look && isPlainObject(look.fields) ? normaliseAppearance(look.fields.clothes) : '';
    const clothes = own || normaliseAppearance(hero.passport.clothes);
    const sha = a.appearance
        ? crypto.createHash('sha256').update(`${a.appearance}\n${clothes}`, 'utf8').digest('hex') : null;
    return { look_id: a.look_id, appearance: a.appearance, clothes, outfit_sha256: sha };
}

/** The stored A of a look, or null. */
function getOutfitRef(hero, lookId = BASE_LOOK_ID) {
    const map = isPlainObject(hero) && isPlainObject(hero.outfit_refs) ? hero.outfit_refs : null;
    const id = lookId || BASE_LOOK_ID;
    return map && Object.prototype.hasOwnProperty.call(map, id) && isPlainObject(map[id]) ? map[id] : null;
}

/**
 * Pin (or clear with null) the A of a look. Mutates the hero.
 * @throws {Error} code 'look_not_found' | 'bad_reference'
 */
function setOutfitRef(hero, lookId, ref) {
    if (!isPlainObject(hero)) throw Object.assign(new Error('hero required'), { code: 'bad_reference' });
    const id = lookId || BASE_LOOK_ID;
    if (id !== BASE_LOOK_ID && !findLook(hero, id)) throw Object.assign(new Error(`look ${id} not found`), { code: 'look_not_found' });
    const map = isPlainObject(hero.outfit_refs) ? hero.outfit_refs : {};
    let stored = null;
    if (ref === null) {
        delete map[id];
    } else {
        const full = { ...ref, kind: 'full_body' };
        const problem = imageRefProblem(full, hero.id);
        if (problem) throw Object.assign(new Error(problem), { code: 'bad_reference' });
        stored = normaliseImageRef(full, hero.id);
        map[id] = stored;
    }
    if (Object.keys(map).length) hero.outfit_refs = map; else delete hero.outfit_refs;
    return stored;
}

/**
 * fresh | stale of the A of a look (§7.1): stale when the appearance or the clothes of the look
 * changed, or the portrait generation uses now is not the one A was made from (none — stale too).
 * A without the two hashes is not trusted: stale.
 * @returns {null|{state:'fresh'|'stale', warning:string|null, reasons:string[]}} null — no A;
 *          reasons: outfit_changed | portrait_changed
 */
function outfitRefFreshness(buildDir, hero, lookId = BASE_LOOK_ID) {
    const ref = getOutfitRef(hero, lookId);
    if (!ref) return null;
    const o = outfitOf(hero, lookId);
    const portrait = usableLookImageRef(buildDir, hero, lookId);
    const reasons = [];
    if (!o || !o.outfit_sha256 || ref.outfit_sha256 !== o.outfit_sha256) reasons.push('outfit_changed');
    if (!portrait || ref.portrait_sha256 !== portrait.ref.sha256) reasons.push('portrait_changed');
    return { state: reasons.length ? 'stale' : 'fresh', warning: reasons.length ? PASSPORT_CHANGED : null, reasons };
}

/** The A generation may use for a look (a stale one does not exist), or null. Files are not checked. */
function usableOutfitRef(buildDir, hero, lookId = BASE_LOOK_ID) {
    const f = outfitRefFreshness(buildDir, hero, lookId);
    return f && f.state === 'fresh' ? getOutfitRef(hero, lookId) : null;
}

/** ok | missing | mismatch | outdated of the stored A of a look (null — no A). File problems win. */
function outfitRefState(buildDir, hero, lookId = BASE_LOOK_ID) {
    const ref = getOutfitRef(hero, lookId);
    if (!ref) return null;
    const fileState = imageRefFileState(buildDir, ref, hero.id);
    if (fileState !== 'ok') return fileState;
    return outfitRefFreshness(buildDir, hero, lookId).state === 'stale' ? 'outdated' : 'ok';
}

module.exports = {
    OLD_PORTRAIT_SUFFIXES,
    outfitOf,
    getOutfitRef,
    setOutfitRef,
    outfitRefFreshness,
    usableOutfitRef,
    outfitRefState,
    BASE_LOOK_ID,
    IMAGE_REF_KINDS,
    IMAGE_REF_SOURCES,
    IMAGE_REF_ORIGINS,
    IMAGE_REF_AUTO_VERDICTS,
    IMAGE_REF_STATES,
    PORTRAIT_SUFFIX,
    normaliseAppearance,
    appearanceSha256,
    lookAppearance,
    portraitLookOf,
    imageRefProblem,
    normaliseImageRef,
    basePortraitIndex,
    getLookImageRef,
    resolveLookImageRef,
    setLookImageRef,
    resolveImageRefFile,
    imageRefFileState,
    imageRefState,
    imageRefSourceSha,
    imageRefFreshness,
    usableLookImageRef,
};
