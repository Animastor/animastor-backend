// ======================================================
// image/image-references — image references of a hero look (IMAGE_REFERENCES.md, stages 1–2)
// ======================================================
// Two kinds of reference per (hero, look):
//   portrait  — the face (§3.1): Qwen-Image 2512 from the appearance, or uploaded;
//   full_body — the look reference A (§3.5, Р21): Edit-2511 from the pinned portrait, the hero
//               from head to toe in the clothes of the look; with its waist crop A-waist (§4.1).
// They are made by a manual series (the hero card) or, in a book with image_profile=reference,
// inside an image command (§5: auto series, pinned by code); stored in the content folder and
// pinned in the hero file. Only A and A-waist go into frames, never the portrait.
//
//   candidate ids: portrait m-<s>-<n> / auto-<s>-<n>, A m-a<s>-<n> / auto-a<s>-<n>, upload u…
//   <look>.<a candidate>.waist.png — the waist crop of a candidate of A
//   build_<book_id>/refs/images/<hero>/<look>.<candidate>.png    candidate (generated)
//   build_<book_id>/refs/images/<hero>/<look>.<candidate>.<ext>  candidate (uploaded: png|jpg|jpeg|webp)
//   build_<book_id>/refs/images/<hero>/<look>.<candidate>.json   candidate metadata (§6.1)
//   build_<book_id>/refs/images/<hero>/<look>.auto-reset.json    «Создать заново»: series count starts over (A: <look>.outfit-auto-reset.json)
//   build_<book_id>/refs/images/<hero>/ref-<id>.<ext>            a non-portrait picture (image_refs[], kind other)
//
// The pinned file IS the candidate file: the hero file keeps the link + sha256
// (look.image_ref, or the first image_refs[] portrait for `base`), no copy (§6.1).
// Every path is built with joinInside on top of the id grammar; a stored link
// becomes a path only through the runtime port resolveImageRefFile.
//
// The check of a candidate is done by code in the output node of the portrait
// workflow (SaveImageAnimastorReference, animastor-worker animastor-image-ref
// 0.2.0): the PNG carries tEXt `animastor` (JSON, schema animastor.image_ref.v2)
// with the measurement `check`; imageCandidateVerdict below recomputes the verdict
// from it with the same policy (§5.3). An upload is NOT checked (§6.4: no auto
// check — the backend has no face detector; a person looks): verdict `review`.
//
// Pure helpers are exported for tests: imageCandidateVerdict, verdictIsBetter,
// readPngTextChunks, readImageRefMeta, canonicalPng, pngSize, portraitPrompt, …

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const imageRefs = require('@animastor/vbook-runtime/image-refs.cjs');
const referenceFrame = require('./reference-frame');
const { findHero } = require('@animastor/vbook-runtime/heroes.cjs');
const { joinInside } = require('@animastor/vbook-runtime/safe-paths');

const IMAGE_REFS_CHAPTER = '_image_refs';          // gen_jobs.chapter_id of image_reference jobs
const WORKFLOW_NAME = 'img-qwen-image-portrait';    // ADR §2.2, §3.2 (Р16): Qwen-Image 2512 txt2img
const PORTRAIT_MODEL = 'qwen-image-2512-Q4_K_M';
const { PORTRAIT_SUFFIX } = imageRefs;              // §3.1 — owned by the runtime port (it also reads old prompts back)
const PORTRAIT_NEGATIVE = 'smile, teeth, open mouth, bare shoulders, blurry, low quality, artifacts';   // §3.1 (Р20)
const PORTRAIT_WIDTH = 768;
const PORTRAIT_HEIGHT = 1024;
// the look reference A (§3.5): Qwen-Image-Edit 2511 from the portrait, 20 steps, cfg 2.0 (the template)
const OUTFIT_WORKFLOW = 'img-qwen-edit-outfit';
const OUTFIT_MODEL = 'qwen-image-edit-2511-Q4_K_M';
const OUTFIT_WIDTH = 1024;
const OUTFIT_HEIGHT = 1360;
const OUTFIT_NEGATIVE = 'other people, crowd';
const WAIST_WIDTH = 768;
const WAIST_HEIGHT = 1024;
const KIND_PORTRAIT = 'portrait';
const KIND_OUTFIT = 'full_body';
const CANDIDATE_KINDS = Object.freeze([KIND_PORTRAIT, KIND_OUTFIT]);
const META_SCHEMA = 'animastor.image_ref.v2';
const META_KEYWORD = 'animastor';

// Verdict policy 1 of the code check — the SAME numbers as facecheck.POLICY of the node
// (animastor-worker comfyui-nodes/animastor-image-ref/facecheck.py, ADR §5.3, §9.3).
const VERDICT_POLICY_VERSION = 1;
const VERDICT_POLICY = Object.freeze({
    counted_share_min: 0.005,     // smaller detections are not counted as a person
    share_approved_min: 0.30,     // largest face ≥ 30 % of the frame → approved
    share_review_min: 0.20,       // 20–30 % → review; below → retry_needed face_too_small
    blank_std_max: 3.0,           // luminance std at or below → blank
    black_mean_max: 4.0,          // luminance mean at or below → blank (black)
});
const VERDICTS = Object.freeze(['approved', 'review', 'retry_needed']);
const VERDICT_RANK = Object.freeze({ retry_needed: 0, review: 1, approved: 2 });

// Series (Р4, Р14): always 2 candidates one after another, then code picks the better one;
// ≤ 2 series a day per (look, kind) and the same source (appearance / outfit + portrait).
const SERIES_MAX_CANDIDATES = 2;
const SERIES_PER_DAY = 2;
const SERIES_WINDOW_MS = 24 * 60 * 60 * 1000;
/** [origin, kind letter, series, n]: the letter `a` marks the look reference A */
const SERIES_KEY_RE = /^(m|auto)-(a?)([1-9][0-9]{0,5})-([1-9])$/;
const MANUAL_KEY_RE = /^m-a?([1-9][0-9]{0,5})-([1-9])$/;
const AUTO_KEY_RE = /^auto-a?([1-9][0-9]{0,5})-([1-9])$/;
const UPLOAD_KEY_RE = /^u[a-z0-9]{8,40}$/;
const CANDIDATE_ID_RE = /^(?:(?:m|auto)-a?[1-9][0-9]{0,5}-[1-9]|u[a-z0-9]{8,40})$/;
const LOOK_ID_RE = /^[a-z0-9]+(?:_[a-z0-9]+)*$/;
const HERO_ID_RE = /^[a-z0-9]+(?:_[a-z0-9]+)*$/;
const BUILD_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const IMAGE_EXTS = Object.freeze(['png', 'jpg', 'jpeg', 'webp']);
/** file name of a candidate: <look>.<candidate>.<ext> — the look has no dot, the candidate no dot */
const CANDIDATE_NAME_RE = /^([a-z0-9]+(?:_[a-z0-9]+)*)\.((?:m|auto)-a?[1-9][0-9]{0,5}-[1-9]|u[a-z0-9]{8,40})\.(png|jpg|jpeg|webp)$/;
/** the waist crop of a candidate of A: <look>.<candidate>.waist.png */
const WAIST_NAME_RE = /^([a-z0-9]+(?:_[a-z0-9]+)*)\.((?:m|auto)-a[1-9][0-9]{0,5}-[1-9])\.waist\.png$/;
/** a non-portrait picture of image_refs[] (index routes): ref-<id>.<ext> */
const EXTRA_NAME_RE = /^ref-(u[a-z0-9]{8,40})\.(png|jpg|jpeg|webp)$/;
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
const AUTO_RESET_SUFFIX = 'auto-reset.json';
/** the pinned reference cannot be used: «Создать заново» unpins it (§5.2) */
const BROKEN_STATES = Object.freeze(['missing', 'mismatch']);

class ImageReferenceError extends Error {
    constructor(code, status, message, details = {}) {
        super(message);
        this.code = code;
        this.status = status;
        this.details = details;
    }
}

// ── pure: verdict (policy 1, the twin of facecheck.candidate_verdict) ────
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/**
 * THE verdict of a portrait candidate from the node's measurement `check`.
 *   approved     — one face, share ≥ share_approved_min, frame not blank
 *   review       — one face, share_review_min ≤ share < share_approved_min (warning face_share_review)
 *   retry_needed — no_check (no / failed measurement), blank, no_face, multiple_faces, face_too_small
 * score = 100 · face share (0 on retry_needed) — picks the better of two candidates.
 * The face count is recounted from check.faces when present (counted_share_min).
 */
function imageCandidateVerdict(check, policy = {}) {
    const p = { ...VERDICT_POLICY, ...(policy || {}) };
    const c = check && typeof check === 'object' ? check : {};
    const problems = [];
    const warnings = [];
    const luma = c.luma && typeof c.luma === 'object' ? c.luma : null;
    if (luma) {
        const std = num(luma.std) ?? 99;
        const mean = num(luma.mean) ?? 99;
        if (std <= p.blank_std_max || mean <= p.black_mean_max) problems.push('blank');
    }
    let count = Number.isInteger(c.face_count) ? c.face_count : null;
    let share = num(c.face_share);
    if (count !== null && Array.isArray(c.faces)) {
        const counted = c.faces.filter((f) => f && num(f.share) !== null && f.share >= p.counted_share_min)
            .sort((a, b) => b.share - a.share);
        count = counted.length;
        share = counted.length ? counted[0].share : 0;
    }
    if (c.error || count === null) {
        problems.push('no_check');
    } else if (!problems.includes('blank')) {
        if (count === 0) problems.push('no_face');
        else if (count > 1) problems.push('multiple_faces');
        else if ((share ?? 0) < p.share_review_min) problems.push('face_too_small');
        else if (share < p.share_approved_min) warnings.push('face_share_review');
    }
    const verdict = problems.length ? 'retry_needed' : warnings.length ? 'review' : 'approved';
    return {
        verdict,
        problems,
        warnings,
        face_count: count,
        face_share: share,
        score: problems.length ? 0 : Math.round(10000 * (share || 0)) / 100,
        policy: p,
        policy_version: VERDICT_POLICY_VERSION,
    };
}

/**
 * THE verdict of a candidate of A (§3.5) — the twin of facecheck.candidate_verdict(kind full_body):
 *   retry_needed — no_check, blank, no_face, multiple_faces; feet_cut without a measured likeness;
 *   review       — no_identity: the likeness to the portrait could not be measured;
 *                  feet_near_edge (owner 18.12.2026): feet_cut is the ONLY problem and the likeness is
 *                  measured — the soles reach the bottom strip (BA: 0 and 5 px of floor), the shoes are
 *                  whole; pinned like any review, the card asks «проверьте ступни»;
 *   approved     — one face, feet in the frame. score = 100 · SFace similarity to the portrait.
 * A low similarity is NOT a problem: it only orders the candidates (SFace is no judge here, §9.8).
 * The node (facecheck.candidate_verdict) still says retry_needed for feet_cut: the backend's verdict
 * is the one that counts; the twin is a known tail (IMAGE_REFERENCES §5.3).
 */
function outfitCandidateVerdict(check, policy = {}) {
    const base = imageCandidateVerdict(check, { ...policy, share_review_min: 0, share_approved_min: 0 });
    const c = check && typeof check === 'object' ? check : {};
    const problems = [...base.problems];
    if (!problems.length && !(c.bottom && c.bottom.clear === true)) problems.push('feet_cut');
    const similarity = num(c.identity && c.identity.similarity);
    const warnings = similarity === null ? ['no_identity'] : [];
    if (similarity !== null && problems.length === 1 && problems[0] === 'feet_cut') {
        problems.length = 0;
        warnings.push('feet_near_edge');
    }
    return {
        ...base, problems, warnings,
        verdict: problems.length ? 'retry_needed' : warnings.length ? 'review' : 'approved',
        similarity,
        score: problems.length || similarity === null ? 0 : Math.round(10000 * similarity) / 100,
    };
}

const verdictOf = (kind, check) => (kind === KIND_OUTFIT ? outfitCandidateVerdict(check) : imageCandidateVerdict(check));

/**
 * Is verdict a better than b? Rank (approved > review > retry_needed), then score (a portrait: the share
 * of the face; A: the likeness); a tie keeps b. `check.teeth` is data only: light skin counts as teeth.
 */
function verdictIsBetter(a, b) {
    if (!b) return !!a;
    if (!a) return false;
    const ra = VERDICT_RANK[a.verdict] ?? 0;
    const rb = VERDICT_RANK[b.verdict] ?? 0;
    if (ra !== rb) return ra > rb;
    return (num(a.score) ?? -Infinity) > (num(b.score) ?? -Infinity);
}

// ── pure: PNG ────────────────────────────────────────────────────────────
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const TEXT_CHUNKS = new Set(['tEXt', 'iTXt', 'zTXt']);

/** [{type, data, start, end}] of a PNG buffer; null when it is not a well-formed PNG. */
function pngChunks(buf) {
    if (!Buffer.isBuffer(buf) || buf.length < 8 || !buf.subarray(0, 8).equals(PNG_SIG)) return null;
    const out = [];
    let pos = 8;
    while (pos + 12 <= buf.length) {
        const n = buf.readUInt32BE(pos);
        const type = buf.toString('latin1', pos + 4, pos + 8);
        const end = pos + 12 + n;
        if (end > buf.length) return null;
        out.push({ type, data: buf.subarray(pos + 8, pos + 8 + n), start: pos, end });
        pos = end;
        if (type === 'IEND') break;
    }
    return out.length && out[0].type === 'IHDR' && out[out.length - 1].type === 'IEND' ? out : null;
}

/** {keyword: text} of the tEXt chunks (latin1). */
function readPngTextChunks(buf) {
    const chunks = pngChunks(buf);
    const out = {};
    for (const c of chunks || []) {
        if (c.type !== 'tEXt') continue;
        const z = c.data.indexOf(0);
        if (z <= 0) continue;
        const key = c.data.toString('latin1', 0, z);
        if (!(key in out)) out[key] = c.data.toString('latin1', z + 1);
    }
    return out;
}

/** The JSON the node wrote (tEXt `animastor`, schema animastor.image_ref.v2), or null. */
function readImageRefMeta(buf) {
    const t = readPngTextChunks(buf)[META_KEYWORD];
    if (typeof t !== 'string') return null;
    try {
        const j = JSON.parse(t);
        return j && typeof j === 'object' && !Array.isArray(j) ? j : null;
    } catch (_) { return null; }
}

/** {width, height} from IHDR, or null. */
function pngSize(buf) {
    const chunks = pngChunks(buf);
    if (!chunks) return null;
    const ihdr = chunks[0].data;
    return ihdr.length >= 8 ? { width: ihdr.readUInt32BE(0), height: ihdr.readUInt32BE(4) } : null;
}

/**
 * The stored form of a generated candidate: the PNG without its text chunks
 * (tEXt / iTXt / zTXt — the node's JSON and anything ComfyUI might add), so the
 * sha256 depends on the picture only (as canonicalWav of the voice). The
 * measurement is kept in the candidate metadata JSON.
 * @throws ImageReferenceError 422 bad_png
 */
function canonicalPng(buf) {
    const chunks = pngChunks(buf);
    if (!chunks) throw new ImageReferenceError('bad_png', 422, 'not a well-formed PNG');
    return Buffer.concat([PNG_SIG, ...chunks.filter((c) => !TEXT_CHUNKS.has(c.type)).map((c) => buf.subarray(c.start, c.end))]);
}

/** The media type of an uploaded picture by its magic bytes → extension, or null. */
function sniffImage(buf) {
    if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
    if (buf.subarray(0, 8).equals(PNG_SIG)) return pngSize(buf) ? 'png' : null;
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
    if (buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return 'webp';
    return null;
}

const IMAGE_MIME = Object.freeze({ png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp' });

/** Portrait prompt v2 (Р3, §3.1): the look appearance (no clothes) + the close-up suffix. */
function portraitPrompt(appearance) {
    const a = imageRefs.normaliseAppearance(appearance);
    return a ? `${a}, ${PORTRAIT_SUFFIX}` : '';
}

/** Prompt of the look reference A (§3.5, one line): Picture 1 is the pinned portrait. */
function outfitPrompt(heroId, clothes) {
    const c = imageRefs.normaliseAppearance(clothes);
    return [
        `Picture 1 — ${heroId}: identity (face, hair) of this person; keep the same face, hair and neutral expression, closed mouth, no smile.`,
        'Full-length studio photo of this one person from head to toe, standing upright, facing the camera, arms relaxed, '
            + 'the whole body inside the frame with space above the head and below the feet, both shoes fully visible.',
        c ? `Outfit: ${c}.` : '',
        'Plain neutral grey seamless background, soft even light, photorealistic.',
    ].filter(Boolean).join(' ');
}

/**
 * The waist crop of A (§4.1, spike outfit-refs): from 0.45 of the face height above the face to
 * 4.6 heights below its top, 3:4, centred on the face, inside the picture.
 * @param {number[]} box [x, y, w, h] of the face
 * @returns {null|{left:number, top:number, width:number, height:number}}
 */
function waistRect(box, W, H) {
    if (!Array.isArray(box) || box.length < 4 || box.some((v) => num(v) === null) || !(box[3] > 0)) return null;
    const [x, y, w, h] = box;
    const top = Math.max(0, y - 0.45 * h);
    const bottom = Math.min(H, y + 4.6 * h);
    const height = bottom - top;
    const width = Math.min(0.75 * height, W);
    const left = Math.min(Math.max(0, x + w / 2 - width / 2), W - width);
    const r = { left: Math.round(left), top: Math.round(top), width: Math.round(width), height: Math.round(height) };
    r.width = Math.min(r.width, W - r.left);
    r.height = Math.min(r.height, H - r.top);
    return r.width >= 64 && r.height >= 64 ? r : null;
}

function sha256(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }

function assertId(v, re, what, code = 'bad_request') {
    if (typeof v !== 'string' || !re.test(v)) throw new ImageReferenceError(code, 400, `${what}: invalid id ${JSON.stringify(v)}`);
    return v;
}

function newUploadId() { return `u${Date.now().toString(36)}${crypto.randomBytes(4).toString('hex')}`; }

/** the kind of reference a candidate id belongs to */
function kindOfId(candId) {
    const m = SERIES_KEY_RE.exec(candId);
    return m && m[2] === 'a' ? KIND_OUTFIT : KIND_PORTRAIT;
}

// ── paths ────────────────────────────────────────────────────────────────
function createPaths(outputDir) {
    const buildDir = (buildId) => joinInside(outputDir, assertId(buildId, BUILD_ID_RE, 'build_id'));
    const heroDir = (buildId, heroId) => joinInside(buildDir(buildId), 'refs', 'images', assertId(heroId, HERO_ID_RE, 'hero_id', 'invalid_hero_id'));
    const name = (lookId, candId, ext) => {
        assertId(lookId, LOOK_ID_RE, 'look', 'invalid_look_id');
        assertId(candId, CANDIDATE_ID_RE, 'candidate_id', 'invalid_name');
        if (!IMAGE_EXTS.includes(ext)) throw new ImageReferenceError('bad_request', 400, `extension ${JSON.stringify(ext)}`);
        return `${lookId}.${candId}.${ext}`;
    };
    return {
        buildDir,
        heroDir,
        candidateName: name,
        candidateFile: (buildId, heroId, lookId, candId, ext = 'png') => joinInside(heroDir(buildId, heroId), name(lookId, candId, ext)),
        candidateJson: (buildId, heroId, lookId, candId) => joinInside(heroDir(buildId, heroId), `${name(lookId, candId, 'png').slice(0, -4)}.json`),
        waistName: (lookId, candId) => `${name(lookId, candId, 'png').slice(0, -4)}.waist.png`,
        waistFile: (buildId, heroId, lookId, candId) => joinInside(heroDir(buildId, heroId), `${name(lookId, candId, 'png').slice(0, -4)}.waist.png`),
        /** refs/images/<hero>/<file name> — the link stored in the hero file (relative to the build folder) */
        relative: (heroId, fileName) => `refs/images/${assertId(heroId, HERO_ID_RE, 'hero_id', 'invalid_hero_id')}/${fileName}`,
        autoResetFile: (buildId, heroId, lookId, kind = KIND_PORTRAIT) => joinInside(heroDir(buildId, heroId),
            `${assertId(lookId, LOOK_ID_RE, 'look', 'invalid_look_id')}.${kind === KIND_OUTFIT ? 'outfit-' : ''}${AUTO_RESET_SUFFIX}`),
        /**
         * Absolute path of a file NAME under the hero folder (GET …/file/:name): only a
         * candidate name or a ref-<id> picture; nothing else, no separators, no "..".
         */
        servedFile: (buildId, heroId, fileName) => {
            if (typeof fileName !== 'string' || !(CANDIDATE_NAME_RE.test(fileName) || WAIST_NAME_RE.test(fileName) || EXTRA_NAME_RE.test(fileName))) {
                throw new ImageReferenceError('invalid_name', 400, 'name: a candidate file "<look>.<candidate>.<png|jpg|jpeg|webp>"');
            }
            return joinInside(heroDir(buildId, heroId), fileName);
        },
    };
}

/** worker-side input name of a reference: content-addressed (ADR §4.1) */
const inputNameFor = referenceFrame.inputName;

// ── service ──────────────────────────────────────────────────────────────
function createImageReferences({ outputDir, log = () => {} } = {}) {
    if (!outputDir) throw new Error('image-references: outputDir required');
    const paths = createPaths(outputDir);

    function buildIdOf(loadedBook) {
        const b = loadedBook && loadedBook.manifest && loadedBook.manifest.build_id;
        if (!b) throw new ImageReferenceError('book_without_build', 409, 'book has no manifest.build_id');
        return b;
    }

    /**
     * Who may get a portrait and from which appearance (§3.3, §3.4, Р7, Р9, Р10).
     * @returns {{hero_id, look_id, ref_look, appearance, appearance_sha256, prompt, episodic:null}
     *          |{hero_id, look_id, episodic:'no_hero_file'|'no_passport'|'appearance_empty'}}
     * @throws ImageReferenceError 404 look_not_found
     */
    function lookInfo(loadedBook, heroId, lookId = 'base') {
        assertId(lookId, LOOK_ID_RE, 'look', 'invalid_look_id');
        const hero = findHero(loadedBook, heroId);
        if (!hero) return { hero_id: heroId, look_id: lookId, episodic: 'no_hero_file' };
        if (!hero.passport || typeof hero.passport !== 'object') return { hero_id: heroId, look_id: lookId, episodic: 'no_passport' };
        if (lookId !== 'base' && !(Array.isArray(hero.looks) && hero.looks.some((l) => l && l.id === lookId))) {
            throw new ImageReferenceError('look_not_found', 404, `look ${lookId} of hero ${heroId} not found`);
        }
        const p = imageRefs.portraitLookOf(hero, lookId);
        if (!p || !p.appearance) return { hero_id: heroId, look_id: lookId, episodic: 'appearance_empty' };
        return {
            hero_id: heroId, look_id: lookId, ref_look: p.ref_look, appearance: p.appearance,
            appearance_sha256: p.appearance_sha256, prompt: portraitPrompt(p.appearance), episodic: null,
        };
    }

    /**
     * What the look reference A of a look is made from (§3.5): the clothes of the look and the
     * portrait generation may use now. `portrait` null — the portrait comes first.
     * source_sha256 — the series count and the staleness key: outfit + portrait.
     * @returns lookInfo + {kind, clothes, outfit_sha256, portrait, prompt, source_sha256} (or episodic)
     */
    function outfitInfo(loadedBook, heroId, lookId = 'base') {
        const info = lookInfo(loadedBook, heroId, lookId);
        if (info.episodic) return { ...info, kind: KIND_OUTFIT };
        const o = imageRefs.outfitOf(findHero(loadedBook, heroId), lookId);
        const portrait = usableReference(loadedBook, heroId, lookId);
        return {
            ...info, kind: KIND_OUTFIT, clothes: o.clothes, outfit_sha256: o.outfit_sha256, portrait,
            prompt: outfitPrompt(heroId, o.clothes),
            source_sha256: portrait ? sha256(Buffer.from(`${o.outfit_sha256}\n${portrait.reference.sha256}`)) : null,
        };
    }

    /** Information for a series of either kind; source_sha256 is what its count is keyed by. */
    function seriesInfo(loadedBook, heroId, lookId, kind = KIND_PORTRAIT) {
        if (kind === KIND_OUTFIT) return outfitInfo(loadedBook, heroId, lookId);
        const info = lookInfo(loadedBook, heroId, lookId);
        return { ...info, kind: KIND_PORTRAIT, source_sha256: info.appearance_sha256 || null };
    }

    // sha256 of a file by (size, mtime): readiness asks for the same files once per frame
    const shaCache = new Map();
    /** ok | missing | mismatch of a stored link ({file, sha256}) — as the runtime port, cached by size + mtime. */
    function fileState(dir, ref, heroId) {
        let p;
        try { p = imageRefs.resolveImageRefFile(dir, ref, heroId); } catch (_) { return { state: 'missing' }; }
        let st = null;
        try { st = fs.lstatSync(p); } catch (_) { st = null; }
        if (!st || !st.isFile()) return { state: 'missing' };
        const key = `${st.size}:${st.mtimeMs}:${st.ino}`;
        let c = shaCache.get(p);
        if (!c || c.key !== key) {
            c = { key, sha: sha256(fs.readFileSync(p)) };
            if (shaCache.size > 5000) shaCache.clear();
            shaCache.set(p, c);
        }
        return { state: c.sha === ref.sha256 ? 'ok' : 'mismatch', path: p, bytes: st.size };
    }

    /** The pinned A of a look and its state — the A counterpart of referenceOf. */
    function outfitReferenceOf(loadedBook, heroId, lookId = 'base') {
        const hero = findHero(loadedBook, heroId);
        const ref = hero && imageRefs.getOutfitRef(hero, lookId);
        if (!ref) return { reference: null, state: null, freshness: null, warning: null, reasons: [] };
        const dir = paths.buildDir(buildIdOf(loadedBook));
        const f = imageRefs.outfitRefFreshness(dir, hero, lookId);
        const file = fileState(dir, ref, heroId).state;
        return { reference: ref, state: file !== 'ok' ? file : f.state === 'stale' ? 'outdated' : 'ok', freshness: f.state, warning: f.warning, reasons: f.reasons };
    }

    /**
     * THE picture a frame takes for a (hero, look): A (variant full) or A-waist (§4.1, Р22).
     * @returns {{path, sha256, bytes}} | {{reason:'missing'|'broken', status?:string}}
     *          missing — no A or a stale one (it is made again); broken — pinned, but the file is not its own
     */
    function frameReference(loadedBook, heroId, lookId, variant) {
        const hero = findHero(loadedBook, heroId);
        const dir = paths.buildDir(buildIdOf(loadedBook));
        const ref = hero && imageRefs.usableOutfitRef(dir, hero, lookId);
        if (!ref) return { reason: 'missing' };
        if (!ref.waist) return { reason: 'broken', status: 'malformed' };
        // A is checked for a waist frame too: damaged data is never hidden behind its crop (§5.2)
        const a = fileState(dir, ref, heroId);
        if (a.state !== 'ok') return { reason: 'broken', status: a.state };
        const link = variant === 'full' ? ref : ref.waist;
        const f = variant === 'full' ? a : fileState(dir, link, heroId);
        return f.state === 'ok' ? { path: f.path, sha256: link.sha256, bytes: f.bytes } : { reason: 'broken', status: f.state };
    }

    /**
     * What an image command does about one (hero, look) of its frames (§5.1, §5.2):
     *   ok                       — A and A-waist are there;
     *   auto {step, look_id}     — make the portrait (step portrait, of the look that holds it) or A;
     *   broken {step, look_id, status} — a pinned reference whose file is lost or changed: 409, «Создать заново».
     */
    function classify(loadedBook, heroId, lookId) {
        const full = frameReference(loadedBook, heroId, lookId, 'full');
        const waist = frameReference(loadedBook, heroId, lookId, 'waist');
        if (!full.reason && !waist.reason) return { kind: 'ok' };
        const bad = [full, waist].find((x) => x.reason === 'broken');
        if (bad) return { kind: 'broken', step: KIND_OUTFIT, look_id: lookId, status: bad.status };
        if (usableReference(loadedBook, heroId, lookId)) return { kind: 'auto', step: KIND_OUTFIT, look_id: lookId };
        const hero = findHero(loadedBook, heroId);
        const dir = paths.buildDir(buildIdOf(loadedBook));
        const pinned = imageRefs.usableLookImageRef(dir, hero, lookId);     // usable, but its file is not
        if (pinned) return { kind: 'broken', step: KIND_PORTRAIT, look_id: pinned.ref_look, status: fileState(dir, pinned.ref, heroId).state };
        return { kind: 'auto', step: KIND_PORTRAIT, look_id: lookInfo(loadedBook, heroId, lookId).ref_look || lookId };
    }

    /**
     * The pinned portrait a look uses (own or the base one, Р10) and its state
     * (runtime port: ok | missing | mismatch | outdated against the look's appearance).
     */
    function referenceOf(loadedBook, heroId, lookId = 'base') {
        const hero = findHero(loadedBook, heroId);
        if (!hero) return { reference: null, ref_look: null, state: null, freshness: null, warning: null };
        const r = imageRefs.resolveLookImageRef(hero, lookId);
        if (!r) return { reference: null, ref_look: null, state: null, freshness: null, warning: null };
        const a = imageRefs.lookAppearance(hero, r.ref_look);
        const state = imageRefs.imageRefState(paths.buildDir(buildIdOf(loadedBook)), r.ref, heroId, a ? { appearance: a.appearance } : {});
        const f = imageRefs.imageRefFreshness(paths.buildDir(buildIdOf(loadedBook)), r.ref, heroId, a ? a.appearance : null);
        return { reference: r.ref, ref_look: r.ref_look, state, freshness: f.state, warning: f.warning };
    }

    /**
     * THE portrait generation may take for a look (§7.1), or null — the hero is a hero
     * without a reference: a stale portrait is not used, an uploaded one always is. The
     * frames of stage 2 and the auto series of stage 3 choose ONLY here.
     * @returns {null|{reference:object, ref_look:string, path:string}}
     */
    function usableReference(loadedBook, heroId, lookId = 'base') {
        const hero = findHero(loadedBook, heroId);
        if (!hero) return null;
        const dir = paths.buildDir(buildIdOf(loadedBook));
        const r = imageRefs.usableLookImageRef(dir, hero, lookId);
        if (!r || imageRefs.imageRefFileState(dir, r.ref, heroId) !== 'ok') return null;
        return { reference: r.ref, ref_look: r.ref_look, path: imageRefs.resolveImageRefFile(dir, r.ref, heroId) };
    }

    // ── candidates on disk ──
    function readCandidate(buildId, heroId, lookId, candId) {
        try { return JSON.parse(fs.readFileSync(paths.candidateJson(buildId, heroId, lookId, candId), 'utf8')); } catch (_) { return null; }
    }

    function writeCandidate(buildId, heroId, meta) {
        const p = paths.candidateJson(buildId, heroId, meta.look_id, meta.candidate_id);
        fs.mkdirSync(path.dirname(p), { recursive: true });
        const tmp = `${p}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify(meta, null, 2));
        fs.renameSync(tmp, p);
        return meta;
    }

    /** Candidates of a look (by created_at); `pinned` when it is the file the look's portrait points at. */
    function listCandidates(loadedBook, heroId, lookId = 'base', kind = KIND_PORTRAIT) {
        const buildId = buildIdOf(loadedBook);
        assertId(lookId, LOOK_ID_RE, 'look', 'invalid_look_id');
        let names = [];
        try { names = fs.readdirSync(paths.heroDir(buildId, heroId)); } catch (_) { return []; }
        const hero = findHero(loadedBook, heroId);
        const own = { [KIND_PORTRAIT]: hero && imageRefs.getLookImageRef(hero, lookId), [KIND_OUTFIT]: hero && imageRefs.getOutfitRef(hero, lookId) };
        const out = [];
        for (const n of names) {
            if (!n.startsWith(`${lookId}.`) || !n.endsWith('.json') || n.endsWith(AUTO_RESET_SUFFIX)) continue;
            const candId = n.slice(lookId.length + 1, -5);
            if (!CANDIDATE_ID_RE.test(candId)) continue;
            const c = readCandidate(buildId, heroId, lookId, candId);
            if (!c || c.look_id !== lookId || c.candidate_id !== candId || kindOfId(candId) !== kind) continue;
            const pin = own[kind];
            out.push({ ...c, pinned: !!pin && !!c.file && pin.file === c.file && pin.sha256 === c.sha256 });
        }
        return out.sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
    }

    // ── series (Р4, Р14) ──
    function readAutoReset(buildId, heroId, lookId, kind) {
        try {
            const j = JSON.parse(fs.readFileSync(paths.autoResetFile(buildId, heroId, lookId, kind), 'utf8'));
            const t = Date.parse(j && j.reset_at);
            return Number.isFinite(t) ? t : 0;
        } catch (_) { return 0; }
    }

    /**
     * The series of a (look, kind), from gen_jobs (the truth of what ran), on the caller's
     * connection / transaction. A series counts when it was made from the current source
     * (appearance of a portrait; outfit + portrait of A) and started after the last reset;
     * manual (m-…) and auto (auto-…) series share the limit. A cancelled candidate is not a result.
     * @returns {Promise<{live:string|null, live_auto:string|null, next:{series,n}|null, known:boolean,
     *           series_in_window:number, new_series:number, per_day:number}>}
     *   next  — the candidate the current AUTO series still has to make;  known — an auto series of this source ran
     */
    async function seriesState(db, loadedBook, bookId, heroId, lookId, sourceSha, kind = KIND_PORTRAIT) {
        const buildId = buildIdOf(loadedBook);
        const resetAt = readAutoReset(buildId, heroId, lookId, kind);
        const letter = kind === KIND_OUTFIT ? 'a' : '';
        const rows = (await db.query(
            `SELECT unit_key, status, created_at, COALESCE(input->'series', input->'auto') AS series
             FROM gen_jobs
             WHERE book_id = $1 AND chapter_id = $2 AND scene_id = $3 AND kind = 'image_reference'
             ORDER BY created_at`,
            [bookId, IMAGE_REFS_CHAPTER, `${heroId}.${lookId}`])).rows;
        let maxSeries = 0;
        let names = [];
        try { names = fs.readdirSync(paths.heroDir(buildId, heroId)); } catch (_) { names = []; }
        for (const n of names) {
            const m = CANDIDATE_NAME_RE.exec(n.replace(/\.json$/, '.png'));
            const k = m && m[1] === lookId ? SERIES_KEY_RE.exec(m[2]) : null;
            if (k && k[2] === letter) maxSeries = Math.max(maxSeries, Number(k[3]));
        }
        let live = null;
        let liveAuto = null;
        const first = new Map();                     // 'auto-3' → ms of its first job
        const autoRuns = new Map();                  // series → {n: last status}
        for (const r of rows) {
            const m = SERIES_KEY_RE.exec(r.unit_key);
            if (!m || m[2] !== letter) continue;
            const sNo = Number(m[3]);
            maxSeries = Math.max(maxSeries, sNo);
            if (r.status === 'queued' || r.status === 'running') {
                live = r.unit_key;
                if (m[1] === 'auto') liveAuto = r.unit_key;
            }
            const created = new Date(r.created_at).getTime();
            const src = r.series && (r.series.source_sha256 || r.series.appearance_sha256);
            if (!src || src !== sourceSha || created <= resetAt) continue;
            const key = `${m[1]}-${sNo}`;
            first.set(key, Math.min(first.get(key) ?? Infinity, created));
            if (m[1] === 'auto') autoRuns.set(sNo, { ...(autoRuns.get(sNo) || {}), [Number(m[4])]: r.status });
        }
        const now = Date.now();
        let inWindow = 0;
        for (const t of first.values()) if (now - t < SERIES_WINDOW_MS) inWindow += 1;
        let next = null;
        if (!liveAuto && autoRuns.size) {
            const cur = Math.max(...autoRuns.keys());
            for (let n = 1; n <= SERIES_MAX_CANDIDATES && !next; n += 1) {
                const st = autoRuns.get(cur)[n];
                if (st !== 'done' && st !== 'failed') next = { series: cur, n };
            }
        }
        return { live, live_auto: liveAuto, next, known: autoRuns.size > 0, series_in_window: inWindow, new_series: maxSeries + 1, per_day: SERIES_PER_DAY };
    }

    function unit(buildId, info, candId, workflow, workflowName, extra) {
        return {
            chapter_id: IMAGE_REFS_CHAPTER, scene_id: `${info.hero_id}.${info.look_id}`, kind: 'image_reference',
            unit_key: candId, build_id: buildId,
            input: {
                workflow_json: JSON.stringify(workflow), workflow_name: workflowName,
                candidate_id: candId, hero_id: info.hero_id, look_id: info.look_id, ...extra,
                // IMAGE_REFERENCES §8.1: the check node (animastor-image-ref) and Edit-2511 come with this profile
                requires_profile: 'image/qwen-image-edit',
            },
        };
    }

    /**
     * One candidate of a series (`m-<s>-<n>` | `auto-<s>-<n>`; A — `…-a<s>-<n>`): the workflow (seed,
     * prompt, file prefix; A — the portrait as its input file) and its 'pending' metadata.
     * A candidate already ready is never made again: null.
     */
    function planCandidate(loadedBook, bookId, info, { series, n, origin = 'manual' }, provider) {
        const buildId = buildIdOf(loadedBook);
        const isOutfit = info.kind === KIND_OUTFIT;
        const candId = `${origin === 'auto' ? 'auto' : 'm'}-${isOutfit ? 'a' : ''}${series}-${n}`;
        const prev = readCandidate(buildId, info.hero_id, info.look_id, candId);
        if (prev && prev.status === 'ready') return null;
        if (isOutfit && !info.portrait) throw new ImageReferenceError('image_reference_portrait_required', 409, `${info.hero_id}.${info.look_id}: no usable portrait`);
        const name = isOutfit ? OUTFIT_WORKFLOW : WORKFLOW_NAME;
        const negative = isOutfit ? OUTFIT_NEGATIVE : PORTRAIT_NEGATIVE;
        const model = isOutfit ? OUTFIT_MODEL : PORTRAIT_MODEL;
        const seed = crypto.randomBytes(6).readUIntBE(0, 6);      // < 2^48, safe integer
        const wf = provider.loadWorkflow(name);
        if (!wf || !provider.getConnector(name)) {
            throw new ImageReferenceError('workflow_missing', 500, `workflow ${name} (or its connector) is not loaded`);
        }
        const set = (key, value) => provider.applyValue(wf, name, key, value);
        set('positivePrompt', info.prompt);
        set('negativePrompt', negative);
        set('seed', seed);
        set('width', isOutfit ? OUTFIT_WIDTH : PORTRAIT_WIDTH);
        set('height', isOutfit ? OUTFIT_HEIGHT : PORTRAIT_HEIGHT);
        set('outputFilenamePrefix', `image_refs/${info.hero_id}/${info.look_id}.${candId}`);
        const inputs = [];
        if (isOutfit) {
            const ref = info.portrait.reference;
            inputs.push({ name: inputNameFor(ref.sha256), path: info.portrait.path, sha256: ref.sha256, bytes: fs.statSync(info.portrait.path).size });
            set('sourceImages', inputs.map((f) => f.name));
        }
        const seriesMeta = { series, n, kind: info.kind, appearance_sha256: info.appearance_sha256, source_sha256: info.source_sha256, origin };
        writeCandidate(buildId, info.hero_id, {
            candidate_id: candId, character_id: info.hero_id, look_id: info.look_id, book_id: bookId, kind: info.kind,
            status: 'pending', source: 'generated', origin: origin === 'auto' ? 'auto' : null, model, workflow: name,
            seed, prompt: info.prompt, negative_prompt: negative, appearance_sha256: info.appearance_sha256,
            ...(isOutfit ? { clothes: info.clothes, outfit_sha256: info.outfit_sha256, portrait_file: info.portrait.reference.file, portrait_sha256: info.portrait.reference.sha256 } : {}),
            series: seriesMeta, created_at: new Date().toISOString(),
        });
        return unit(buildId, info, candId, wf, name, {
            mode: origin, seed, series: seriesMeta, candidate_kind: info.kind, ...(inputs.length ? { inputs } : {}),
        });
    }

    // ── auto series of an image command (§5, Р4, Р14) ──
    /**
     * The next step of one (hero, look) for an image command, on its transaction.
     *   {state:'ok'}
     *   {state:'broken', step, look_id, status}
     *   {state:'wait', key}                  a live auto candidate: the command joins it
     *   {state:'plan', key, unit}            an auto candidate to make
     *   {state:'failed', step, look_id, exhausted}  the series is over without a pin (inside a command),
     *                                        or the daily limit is spent (a new command)
     * `after` — called by the stage of the core after an auto candidate finished: a new series is
     * started there only for a source that has had none (A after its portrait); a spent one is not repeated.
     */
    async function autoStep(db, loadedBook, bookId, heroId, lookId, { after = false, provider }) {
        const c = classify(loadedBook, heroId, lookId);
        if (c.kind === 'ok') return { state: 'ok' };
        if (c.kind === 'broken') return { state: 'broken', step: c.step, look_id: c.look_id, status: c.status };
        const key = `${heroId}.${c.look_id}`;
        const info = seriesInfo(loadedBook, heroId, c.look_id, c.step);
        const st = await seriesState(db, loadedBook, bookId, heroId, c.look_id, info.source_sha256, c.step);
        if (st.live_auto) return { state: 'wait', key };
        let next = st.next;
        if (!next && (after ? !st.known : st.series_in_window < SERIES_PER_DAY)) next = { series: st.new_series, n: 1 };
        if (!next) return { state: 'failed', step: c.step, look_id: c.look_id, exhausted: !after };
        const u = planCandidate(loadedBook, bookId, info, { ...next, origin: 'auto' }, provider);
        return u ? { state: 'plan', key, unit: u } : { state: 'failed', step: c.step, look_id: c.look_id, exhausted: !after };
    }

    /**
     * After the LAST candidate of an auto series (accepted, or failed for good): the one to pin —
     * the best approved / review of the series — or null (Р14: always two, code picks).
     */
    function autoPinChoice(buildId, heroId, lookId, candId) {
        const m = SERIES_KEY_RE.exec(candId);
        if (!m || m[1] !== 'auto' || Number(m[4]) < SERIES_MAX_CANDIDATES) return null;
        let best = null;
        for (let n = 1; n <= SERIES_MAX_CANDIDATES; n += 1) {
            const c = readCandidate(buildId, heroId, lookId, `auto-${m[2]}${m[3]}-${n}`);
            if (!c || c.status !== 'ready' || (c.verdict !== 'approved' && c.verdict !== 'review')) continue;
            if (verdictIsBetter(c, best)) best = c;
        }
        return best;
    }

    /**
     * Pin an auto candidate through the hero store. Nothing is written when a person pinned a usable
     * reference in the meantime (their choice wins) or the look changed since the candidate was planned.
     */
    function pinAuto(loadedBook, heroStore, heroId, lookId, candId) {
        const kind = kindOfId(candId);
        const c = readCandidate(buildIdOf(loadedBook), heroId, lookId, candId);
        let out = { pinned: false, reason: 'hero_not_found' };
        heroStore.update(heroId, (hero) => {
            const one = { manifest: loadedBook.manifest, book: loadedBook.book, heroes: [hero] };
            const cur = kind === KIND_OUTFIT ? outfitReferenceOf(one, heroId, lookId) : { ...referenceOf(one, heroId, lookId) };
            const own = kind === KIND_OUTFIT || cur.ref_look === lookId;
            if (cur.reference && own && cur.reference.origin !== 'auto' && cur.freshness !== 'stale') { out = { pinned: false, reason: 'pinned_by_person' }; return hero; }
            const info = seriesInfo(one, heroId, lookId, kind);
            const same = kind === KIND_OUTFIT
                ? info.portrait && c.outfit_sha256 === info.outfit_sha256 && c.portrait_sha256 === info.portrait.reference.sha256
                : c.appearance_sha256 === info.appearance_sha256 && info.ref_look === lookId;
            if (!same) { out = { pinned: false, reason: 'look_changed' }; return hero; }
            out = { pinned: true, reference: pinCandidate(one, hero, lookId, candId, { origin: 'auto' }).reference };
            return hero;
        });
        return out;
    }

    // ── A-waist (§4.1) ──
    async function waistBuffer(file, check, width, height) {
        const rect = waistRect(check && Array.isArray(check.faces) && check.faces[0] && check.faces[0].box, width, height);
        if (!rect) throw new Error('no face box for the waist crop');
        return require('sharp')(file).extract(rect).resize(WAIST_WIDTH, WAIST_HEIGHT, { fit: 'fill', kernel: 'lanczos3' }).png().toBuffer();
    }

    function writeFileAtomic(p, buf) {
        fs.mkdirSync(path.dirname(p), { recursive: true });
        const tmp = `${p}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, buf);
        fs.renameSync(tmp, p);
    }

    /** After a candidate of A is placed: its waist crop, recorded in the candidate. No crop → not usable (waist_failed). */
    async function makeWaist(buildId, heroId, lookId, candId) {
        const c = readCandidate(buildId, heroId, lookId, candId);
        if (!c || c.status !== 'ready' || kindOfId(candId) !== KIND_OUTFIT) return c;
        try {
            const buf = await waistBuffer(paths.candidateFile(buildId, heroId, lookId, candId), c.check, c.width, c.height);
            writeFileAtomic(paths.waistFile(buildId, heroId, lookId, candId), buf);
            return writeCandidate(buildId, heroId, { ...c, waist: { file: paths.relative(heroId, paths.waistName(lookId, candId)), sha256: sha256(buf) } });
        } catch (err) {
            log(`[IMAGE-REF] ${heroId}.${lookId}/${candId}: waist crop failed — ${err.message}`);
            return writeCandidate(buildId, heroId, { ...c, verdict: 'retry_needed', score: 0, problems: [...new Set([...(c.problems || []), 'waist_failed'])] });
        }
    }

    /**
     * The crop of a pinned A whose file is lost is made again from A (it is derived); the same bytes
     * must come out, otherwise the reference stays broken. @returns {Promise<boolean>} restored
     */
    async function restoreWaist(loadedBook, heroId, lookId) {
        const buildId = buildIdOf(loadedBook);
        const dir = paths.buildDir(buildId);
        const hero = findHero(loadedBook, heroId);
        const ref = hero && imageRefs.usableOutfitRef(dir, hero, lookId);
        if (!ref || !ref.waist || fileState(dir, ref.waist, heroId).state !== 'missing') return false;
        const a = fileState(dir, ref, heroId);
        const m = CANDIDATE_NAME_RE.exec(path.basename(ref.file));
        const c = m && a.state === 'ok' ? readCandidate(buildId, heroId, m[1], m[2]) : null;
        if (!c) return false;
        try {
            const buf = await waistBuffer(a.path, c.check, c.width, c.height);
            if (sha256(buf) !== ref.waist.sha256) return false;
            writeFileAtomic(imageRefs.resolveImageRefFile(dir, ref.waist, heroId), buf);
            log(`[IMAGE-REF] ${heroId}.${lookId}: waist crop restored`);
            return true;
        } catch (_) { return false; }
    }

    /**
     * Plan of an image_reference command (scope.image = {character_id, look, kind, series}):
     *   first call                      → candidate 1 of the series;
     *   ctx.afterUnit = m-[a]<s>-<n> (core series stage, after the acceptance / final failure)
     *                                   → candidate n+1 while n < 2 — always both (Р14).
     * The limit and the busy check are made before the command (preflight) and again here,
     * on the command transaction (ctx.db).
     */
    async function planUnits(loadedBook, bookId, scopeImage, provider, ctx = {}) {
        const s = scopeImage || {};
        const heroId = assertId(s.character_id, HERO_ID_RE, 'character_id', 'invalid_hero_id');
        const lookId = assertId(s.look || 'base', LOOK_ID_RE, 'look', 'invalid_look_id');
        const kind = s.kind || KIND_PORTRAIT;
        if (!CANDIDATE_KINDS.includes(kind)) throw new ImageReferenceError('bad_request', 400, `kind: ${CANDIDATE_KINDS.join('|')}`);
        if (ctx.afterUnit) {
            const m = SERIES_KEY_RE.exec(ctx.afterUnit);
            if (!m || m[1] !== 'm' || kindOfId(ctx.afterUnit) !== kind || ctx.afterRef !== `${heroId}.${lookId}`) return [];
            const info = seriesInfo(loadedBook, heroId, lookId, kind);
            const n = Number(m[4]);
            if (n >= SERIES_MAX_CANDIDATES || info.episodic || (kind === KIND_OUTFIT && !info.portrait)) return [];
            const u = planCandidate(loadedBook, bookId, info, { series: Number(m[3]), n: n + 1 }, provider);
            log(`[IMAGE-REF] ${bookId}/${heroId}.${lookId}: after ${ctx.afterUnit} — next candidate ${u ? u.unit_key : '(already made)'}`);
            return u ? [u] : [];
        }
        const pre = await preflight(ctx.db, loadedBook, bookId, heroId, lookId, kind);
        const series = Number.isSafeInteger(s.series) && s.series >= pre.new_series ? s.series : pre.new_series;
        const u = planCandidate(loadedBook, bookId, pre.info, { series, n: 1 }, provider);
        return u ? [u] : [];
    }

    /**
     * Whether a manual series may start now — the reasons are 409 with a clear code:
     *   image_reference_episodic {reason: no_hero_file | no_passport | appearance_empty} (Р7, Р9);
     *   image_reference_uses_base — portrait only: the look keeps the base appearance (Р10);
     *   image_reference_portrait_required — A only: there is no usable portrait to make it from;
     *   reference_locked — a usable reference pinned by a PERSON (unpin it first); one pinned by
     *   code may be made again at any time;
     *   image_reference_pending — a candidate of this look is being made;
     *   image_reference_series_exhausted {series_per_day} — 2 series in 24 h for this appearance.
     */
    async function preflight(db, loadedBook, bookId, heroId, lookId, kind = KIND_PORTRAIT) {
        const info = seriesInfo(loadedBook, heroId, lookId, kind);
        const isOutfit = kind === KIND_OUTFIT;
        if (info.episodic) {
            const why = {
                no_hero_file: 'the hero has no hero file — an episodic hero is drawn from the text only',
                no_passport: 'the hero has no passport (appearance) — an episodic hero is drawn from the text only',
                appearance_empty: 'the appearance of this look is empty — describe the appearance first',
            }[info.episodic];
            throw new ImageReferenceError('image_reference_episodic', 409, why, { character_id: heroId, look: lookId, reason: info.episodic });
        }
        if (!isOutfit && info.ref_look !== lookId) {
            throw new ImageReferenceError('image_reference_uses_base', 409,
                `look ${lookId} keeps the base appearance (it changes only the clothes) — the base portrait is used`,
                { character_id: heroId, look: lookId, ref_look: info.ref_look });
        }
        if (isOutfit && !info.portrait) {
            throw new ImageReferenceError('image_reference_portrait_required', 409,
                `look ${lookId} has no usable portrait — the full-length reference is made from it`,
                { character_id: heroId, look: lookId, ref_look: info.ref_look });
        }
        const cur = isOutfit ? { ...outfitReferenceOf(loadedBook, heroId, lookId), ref_look: lookId } : referenceOf(loadedBook, heroId, lookId);
        if (cur.reference && cur.ref_look === lookId && cur.state === 'ok' && cur.reference.origin !== 'auto') {
            throw new ImageReferenceError('reference_locked', 409, 'a pinned reference is present (unpin it first)', { character_id: heroId, look: lookId });
        }
        if (!db) return { info, new_series: 1 };
        const st = await seriesState(db, loadedBook, bookId, heroId, lookId, info.source_sha256, kind);
        if (st.live) {
            throw new ImageReferenceError('image_reference_pending', 409, `a candidate of ${heroId}.${lookId} is being made (${st.live})`,
                { character_id: heroId, look: lookId, unit_key: st.live });
        }
        if (st.series_in_window >= SERIES_PER_DAY) {
            throw new ImageReferenceError('image_reference_series_exhausted', 409,
                `${SERIES_PER_DAY} series in 24 h for this look — try later, or «Создать заново»`,
                { character_ids: [heroId], looks: [lookId], series_per_day: SERIES_PER_DAY });
        }
        return { info, new_series: st.new_series, series_in_window: st.series_in_window };
    }

    /**
     * Acceptance hook (inside the acceptance tx, after the rename to finalPath): the
     * node's JSON from tEXt, the canonical PNG in place, sha256 over the stored bytes,
     * the verdict recomputed from `check` (policy 1), the candidate metadata JSON.
     */
    function onCandidatePlaced(job, finalPath) {
        const heroId = job.input && job.input.hero_id;
        const lookId = job.input && job.input.look_id;
        const candId = job.unit_key;
        const buildId = job.build_id;
        if (job.scene_id !== `${heroId}.${lookId}` || job.input.candidate_id !== candId) {
            throw new ImageReferenceError('bad_job', 500, 'image_reference job input does not match its unit');
        }
        const raw = fs.readFileSync(finalPath);
        const meta = readImageRefMeta(raw);
        const canon = canonicalPng(raw);
        const tmp = `${finalPath}.${process.pid}.canon`;
        fs.writeFileSync(tmp, canon);
        fs.renameSync(tmp, finalPath);
        const prev = readCandidate(buildId, heroId, lookId, candId) || { candidate_id: candId, character_id: heroId, look_id: lookId, book_id: job.book_id };
        const size = pngSize(canon) || {};
        const check = meta && meta.check && typeof meta.check === 'object' ? meta.check : null;
        const kind = kindOfId(candId);
        const v = verdictOf(kind, check);
        const warnings = [...v.warnings];
        // the node of an older package measures a portrait only: A would look unchecked for no visible reason
        if (kind === KIND_OUTFIT && meta && meta.kind !== KIND_OUTFIT) warnings.push('node_outdated');
        if (!meta) warnings.push('no_node_meta');
        else if (meta.schema !== META_SCHEMA) warnings.push('unknown_meta_schema');
        const out = {
            ...prev,
            status: 'ready',
            file: paths.relative(heroId, paths.candidateName(lookId, candId, 'png')),
            sha256: sha256(canon),
            bytes: canon.length,
            width: size.width || null,
            height: size.height || null,
            source: 'generated',
            kind,
            check,
            node_suggested: meta && meta.suggested && typeof meta.suggested === 'object' ? meta.suggested.verdict || null : null,
            node_version: meta && typeof meta.node_version === 'string' ? meta.node_version : null,
            verdict: v.verdict,
            problems: v.problems,
            warnings,
            score: v.score,
            verdict_policy: v.policy_version,
            job_id: job.job_id,
            finished_at: new Date().toISOString(),
        };
        delete out.error; delete out.error_class; delete out.waist;
        writeCandidate(buildId, heroId, out);
        log(`[IMAGE-REF] ${job.book_id}/${heroId}.${lookId}/${candId}: ${v.verdict}${v.problems.length ? ' (' + v.problems.join(',') + ')' : ''} faces=${v.face_count} share=${v.face_share}${kind === KIND_OUTFIT ? ` similarity=${v.similarity}` : ''} sha=${out.sha256.slice(0, 12)}`);
        return out;
    }

    /** A failed / cancelled job leaves its candidate 'failed' (the card shows it, can delete). */
    function markCandidateFailed(buildId, heroId, lookId, candId, reason, errorClass = null) {
        const prev = readCandidate(buildId, heroId, lookId, candId);
        if (!prev || prev.status === 'ready') return;
        const next = { ...prev, status: 'failed', error: String(reason || 'failed').slice(0, 300) };
        if (typeof errorClass === 'string' && errorClass) next.error_class = errorClass.slice(0, 64);
        writeCandidate(buildId, heroId, next);
    }

    /**
     * Pin a candidate as the portrait / the A of a look (by its id), in the hero object (the caller writes it
     * through the hero store). approved / review / uploaded — directly; retry_needed only
     * with override: true («Использовать всё равно»: the check is code, a person decides).
     * A manual pin has no origin / auto_verdict (§6.2).
     * @returns {{reference:object, override:boolean}}
     */
    function pinCandidate(loadedBook, hero, lookId, candId, { override = false, origin = null } = {}) {
        const buildId = buildIdOf(loadedBook);
        const heroId = hero.id;
        assertId(candId, CANDIDATE_ID_RE, 'candidate_id', 'invalid_name');
        const kind = kindOfId(candId);
        const c = readCandidate(buildId, heroId, lookId, candId);
        if (!c) throw new ImageReferenceError('candidate_not_found', 404, `candidate ${candId} of look ${lookId} not found`);
        if (c.status !== 'ready') throw new ImageReferenceError('candidate_not_ready', 409, `candidate ${candId} is ${c.status}`);
        const ext = (/\.([a-z]+)$/.exec(c.file || '') || [])[1];
        const file = paths.candidateFile(buildId, heroId, lookId, candId, ext);
        let st = null;
        try { st = fs.lstatSync(file); } catch (_) { st = null; }
        if (!st || !st.isFile() || sha256(fs.readFileSync(file)) !== c.sha256) {
            throw new ImageReferenceError('candidate_file_changed', 409, `candidate ${candId}: file missing or sha256 mismatch`);
        }
        let overridden = false;
        if (c.verdict === 'retry_needed') {
            if (override !== true) {
                throw new ImageReferenceError('candidate_not_verified', 409, `candidate ${candId}: ${(c.problems || []).join(', ') || 'retry_needed'}`,
                    { overridable: true, problems: c.problems || [] });
            }
            overridden = true;
        }
        if (kind === KIND_OUTFIT) {
            const w = c.waist && fileState(paths.buildDir(buildId), c.waist, heroId).state;
            if (w !== 'ok') throw new ImageReferenceError('candidate_without_waist', 409, `candidate ${candId}: the waist crop is missing — make a new series`, { problems: c.problems || [] });
            const stored = imageRefs.setOutfitRef(hero, lookId, {
                file: c.file, sha256: c.sha256, kind, source: 'generated', model: c.model, seed: c.seed, locked: true,
                // what it was made from, NOT the current look: an old candidate stays stale (§7.1)
                outfit_sha256: c.outfit_sha256, portrait_sha256: c.portrait_sha256, waist: c.waist,
                ...(origin === 'auto' ? { origin: 'auto', auto_verdict: c.verdict } : {}),
            });
            if (overridden) writeCandidate(buildId, heroId, { ...c, verification_override: true, verification_override_at: new Date().toISOString() });
            return { reference: stored, override: overridden, kind };
        }
        const info = lookInfo(loadedBook, heroId, lookId);
        // §6.2, Р10: a look that keeps the base appearance uses the base portrait — no own image_ref
        if (lookId !== 'base' && !info.episodic && info.ref_look !== lookId) {
            throw new ImageReferenceError('image_reference_uses_base', 409,
                `look ${lookId} keeps the base appearance (it changes only the clothes) — the base portrait is used`,
                { character_id: heroId, look: lookId, ref_look: info.ref_look });
        }
        const reference = {
            file: paths.relative(heroId, paths.candidateName(lookId, candId, ext)),
            sha256: c.sha256, kind: 'portrait', source: c.source === 'uploaded' ? 'uploaded' : 'generated', locked: true,
        };
        // the appearance it was made from, NOT the current one: an old candidate pinned after
        // a passport edit stays stale (§7.1). An upload that remembers nothing — the current.
        if (typeof c.appearance_sha256 === 'string') reference.appearance_sha256 = c.appearance_sha256;
        else if (c.source === 'uploaded' && info.appearance_sha256) reference.appearance_sha256 = info.appearance_sha256;
        if (c.source !== 'uploaded') {
            if (typeof c.model === 'string') reference.model = c.model;
            if (Number.isSafeInteger(c.seed)) reference.seed = c.seed;
        }
        if (origin === 'auto') {
            reference.origin = 'auto';
            if (c.verdict === 'approved' || c.verdict === 'review') reference.auto_verdict = c.verdict;
        }
        const stored = imageRefs.setLookImageRef(hero, lookId, reference);
        if (overridden) writeCandidate(buildId, heroId, { ...c, verification_override: true, verification_override_at: new Date().toISOString() });
        return { reference: stored, override: overridden, kind };
    }

    /** Delete a candidate (not the pinned one, not a pending one). */
    function deleteCandidate(loadedBook, heroId, lookId, candId) {
        const buildId = buildIdOf(loadedBook);
        assertId(candId, CANDIDATE_ID_RE, 'candidate_id', 'invalid_name');
        const c = readCandidate(buildId, heroId, lookId, candId);
        if (!c) throw new ImageReferenceError('candidate_not_found', 404, `candidate ${candId} of look ${lookId} not found`);
        const hero = findHero(loadedBook, heroId);
        const pinnedSomewhere = hero && c.file && (
            (Array.isArray(hero.image_refs) && hero.image_refs.some((r) => r && r.file === c.file))
            || (Array.isArray(hero.looks) && hero.looks.some((l) => l && l.image_ref && l.image_ref.file === c.file))
            || Object.values(hero.outfit_refs || {}).some((x) => x && x.file === c.file));
        if (pinnedSomewhere) throw new ImageReferenceError('reference_locked', 409, `candidate ${candId} is a pinned reference — unpin it first`);
        if (c.status === 'pending') throw new ImageReferenceError('candidate_pending', 409, `candidate ${candId} is still being generated`);
        for (const ext of IMAGE_EXTS) {
            try { fs.unlinkSync(paths.candidateFile(buildId, heroId, lookId, candId, ext)); } catch (_) { /* absent */ }
        }
        for (const f of [paths.waistFile(buildId, heroId, lookId, candId), paths.candidateJson(buildId, heroId, lookId, candId)]) {
            try { fs.unlinkSync(f); } catch (_) { /* absent */ }
        }
        return true;
    }

    function checkUpload(buf) {
        if (!Buffer.isBuffer(buf) || buf.length === 0) throw new ImageReferenceError('bad_request', 400, 'empty upload');
        if (buf.length > MAX_UPLOAD_BYTES) throw new ImageReferenceError('too_large', 413, `upload larger than ${MAX_UPLOAD_BYTES} bytes`);
        const ext = sniffImage(buf);
        if (!ext) throw new ImageReferenceError('bad_media_type', 415, 'unsupported picture (png, jpeg, webp)');
        return ext;
    }

    /**
     * An own portrait of a look (§6.4): stored as a ready candidate `u…`, source
     * uploaded, NOT checked (verdict review — a person looks). No GPU, no command.
     */
    function storeUpload(loadedBook, heroId, lookId, buf) {
        const buildId = buildIdOf(loadedBook);
        if (!findHero(loadedBook, heroId)) throw new ImageReferenceError('hero_not_found', 404, `hero ${heroId} not found`);
        const info = lookInfo(loadedBook, heroId, lookId);
        if (lookId !== 'base' && !info.episodic && info.ref_look !== lookId) {
            throw new ImageReferenceError('image_reference_uses_base', 409,
                `look ${lookId} keeps the base appearance — upload the base portrait instead`,
                { character_id: heroId, look: lookId, ref_look: info.ref_look });
        }
        const ext = checkUpload(buf);
        const candId = newUploadId();
        const file = paths.candidateFile(buildId, heroId, lookId, candId, ext);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, buf);
        const size = ext === 'png' ? pngSize(buf) : null;
        return writeCandidate(buildId, heroId, {
            candidate_id: candId, character_id: heroId, look_id: lookId, book_id: loadedBook.manifest && loadedBook.manifest.book_id,
            status: 'ready', source: 'uploaded', origin: null,
            file: paths.relative(heroId, paths.candidateName(lookId, candId, ext)), sha256: sha256(buf), bytes: buf.length,
            width: size ? size.width : null, height: size ? size.height : null,
            // the appearance at this moment: a later edit → warning reference_passport_changed (never stale)
            ...(info.appearance_sha256 ? { appearance_sha256: info.appearance_sha256 } : {}),
            check: null, verdict: 'review', problems: [], warnings: ['uploaded_not_checked'], score: null, verdict_policy: VERDICT_POLICY_VERSION,
            created_at: new Date().toISOString(),
        });
    }

    /** A non-portrait picture of image_refs[] (POST …/image-refs with kind other / full_body): ref-<id>.<ext>. */
    function storeExtra(loadedBook, heroId, buf) {
        const buildId = buildIdOf(loadedBook);
        const ext = checkUpload(buf);
        const id = newUploadId();
        const name = `ref-${id}.${ext}`;
        const file = joinInside(paths.heroDir(buildId, heroId), name);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, buf);
        return { file: paths.relative(heroId, name), sha256: sha256(buf), bytes: buf.length, name };
    }

    /** Remove a ref-<id> picture file (never a candidate: those are listed and deleted on their own). */
    function removeExtraFile(loadedBook, heroId, link) {
        const m = typeof link === 'string' ? /^refs\/images\/([a-z0-9_]+)\/(ref-u[a-z0-9]{8,40}\.(?:png|jpg|jpeg|webp))$/.exec(link) : null;
        if (!m || m[1] !== heroId) return false;
        try { fs.unlinkSync(joinInside(paths.heroDir(buildIdOf(loadedBook), heroId), m[2])); return true; } catch (_) { return false; }
    }

    /** «Создать заново»: the series counter of the look starts over (the candidates stay). */
    function resetSeries(loadedBook, heroId, lookId, kind = KIND_PORTRAIT) {
        const buildId = buildIdOf(loadedBook);
        const p = paths.autoResetFile(buildId, heroId, lookId, kind);
        fs.mkdirSync(path.dirname(p), { recursive: true });
        const at = new Date().toISOString();
        const tmp = `${p}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify({ reset_at: at }, null, 2));
        fs.renameSync(tmp, p);
        return at;
    }

    /**
     * Absolute path of a reference link of this hero, refusing a symlink or a non-file
     * (the runtime port refuses traversal, absolute paths and another hero's folder).
     * @throws ImageReferenceError 404 not_found
     */
    function fileOfLink(loadedBook, heroId, ref) {
        let p;
        try { p = imageRefs.resolveImageRefFile(paths.buildDir(buildIdOf(loadedBook)), ref, heroId); } catch (_) {
            throw new ImageReferenceError('not_found', 404, 'image not found');
        }
        let st = null;
        try { st = fs.lstatSync(p); } catch (_) { st = null; }
        if (!st || !st.isFile()) throw new ImageReferenceError('not_found', 404, 'image not found');
        return { path: p, bytes: st.size, ext: path.extname(p).slice(1).toLowerCase() };
    }

    return {
        paths,
        buildIdOf,
        lookInfo,
        referenceOf,
        usableReference,
        outfitInfo,
        seriesInfo,
        outfitReferenceOf,
        frameReference,
        classify,
        autoStep,
        autoPinChoice,
        pinAuto,
        makeWaist,
        restoreWaist,
        listCandidates,
        readCandidate,
        seriesState,
        preflight,
        planUnits,
        onCandidatePlaced,
        markCandidateFailed,
        pinCandidate,
        deleteCandidate,
        storeUpload,
        storeExtra,
        removeExtraFile,
        resetSeries,
        fileOfLink,
        IMAGE_REFS_CHAPTER,
        SERIES_PER_DAY,
    };
}

module.exports = {
    createImageReferences,
    createPaths,
    ImageReferenceError,
    imageCandidateVerdict,
    outfitCandidateVerdict,
    verdictIsBetter,
    kindOfId,
    waistRect,
    pngChunks,
    readPngTextChunks,
    readImageRefMeta,
    canonicalPng,
    pngSize,
    sniffImage,
    portraitPrompt,
    outfitPrompt,
    inputNameFor,
    sha256,
    IMAGE_MIME,
    IMAGE_REFS_CHAPTER,
    WORKFLOW_NAME,
    PORTRAIT_MODEL,
    PORTRAIT_SUFFIX,
    PORTRAIT_NEGATIVE,
    OUTFIT_WORKFLOW,
    OUTFIT_MODEL,
    OUTFIT_NEGATIVE,
    KIND_PORTRAIT,
    KIND_OUTFIT,
    CANDIDATE_KINDS,
    VERDICT_POLICY,
    VERDICT_POLICY_VERSION,
    VERDICTS,
    SERIES_MAX_CANDIDATES,
    SERIES_PER_DAY,
    SERIES_WINDOW_MS,
    SERIES_KEY_RE,
    MANUAL_KEY_RE,
    AUTO_KEY_RE,
    UPLOAD_KEY_RE,
    CANDIDATE_ID_RE,
    CANDIDATE_NAME_RE,
    WAIST_NAME_RE,
    EXTRA_NAME_RE,
    MAX_UPLOAD_BYTES,
    BROKEN_STATES,
    META_SCHEMA,
};
