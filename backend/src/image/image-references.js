// ======================================================
// image/image-references — portrait references of a hero look (IMAGE_REFERENCES.md, stage 1)
// ======================================================
// A portrait of a (hero, look) is made on an explicit user command (a manual series
// from the hero card) or uploaded; it is stored in the content folder and pinned in
// the hero file. Stage 1 does NOT use it in frames (stage 2) and does not create it
// inside an image command (stage 3).
//
//   build_<book_id>/refs/images/<hero>/<look>.<candidate>.png    candidate (generated)
//   build_<book_id>/refs/images/<hero>/<look>.<candidate>.<ext>  candidate (uploaded: png|jpg|jpeg|webp)
//   build_<book_id>/refs/images/<hero>/<look>.<candidate>.json   candidate metadata (§6.1)
//   build_<book_id>/refs/images/<hero>/<look>.auto-reset.json    «Создать заново»: series count starts over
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
const { findHero } = require('@animastor/vbook-runtime/heroes.cjs');
const { joinInside } = require('@animastor/vbook-runtime/safe-paths');

const IMAGE_REFS_CHAPTER = '_image_refs';          // gen_jobs.chapter_id of image_reference jobs
const WORKFLOW_NAME = 'img-qwen-image-portrait';    // ADR §2.2, §3.2 (Р16): Qwen-Image 2512 txt2img
const PORTRAIT_MODEL = 'qwen-image-2512-Q4_K_M';
const { PORTRAIT_SUFFIX } = imageRefs;              // §3.1 — owned by the runtime port (it also reads old prompts back)
const PORTRAIT_NEGATIVE = 'blurry, low quality, artifacts';
const PORTRAIT_WIDTH = 768;
const PORTRAIT_HEIGHT = 1024;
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

// Series (Р4, Р14): ≤ 2 candidates one after another, ≤ 2 series a day per look and appearance.
const SERIES_MAX_CANDIDATES = 2;
const SERIES_PER_DAY = 2;
const SERIES_WINDOW_MS = 24 * 60 * 60 * 1000;
const MANUAL_KEY_RE = /^m-([1-9][0-9]{0,5})-([1-9])$/;
const AUTO_KEY_RE = /^auto-([1-9][0-9]{0,5})-([1-9])$/;
const SERIES_KEY_RE = /^(?:m|auto)-([1-9][0-9]{0,5})-([1-9])$/;
const UPLOAD_KEY_RE = /^u[a-z0-9]{8,40}$/;
const CANDIDATE_ID_RE = /^(?:(?:m|auto)-[1-9][0-9]{0,5}-[1-9]|u[a-z0-9]{8,40})$/;
const LOOK_ID_RE = /^[a-z0-9]+(?:_[a-z0-9]+)*$/;
const HERO_ID_RE = /^[a-z0-9]+(?:_[a-z0-9]+)*$/;
const BUILD_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const IMAGE_EXTS = Object.freeze(['png', 'jpg', 'jpeg', 'webp']);
/** file name of a candidate: <look>.<candidate>.<ext> — the look has no dot, the candidate no dot */
const CANDIDATE_NAME_RE = /^([a-z0-9]+(?:_[a-z0-9]+)*)\.((?:m|auto)-[1-9][0-9]{0,5}-[1-9]|u[a-z0-9]{8,40})\.(png|jpg|jpeg|webp)$/;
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

/** Is verdict a better than b? Rank (approved > review > retry_needed), then score; a tie keeps b. */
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

function sha256(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }

function assertId(v, re, what, code = 'bad_request') {
    if (typeof v !== 'string' || !re.test(v)) throw new ImageReferenceError(code, 400, `${what}: invalid id ${JSON.stringify(v)}`);
    return v;
}

function newUploadId() { return `u${Date.now().toString(36)}${crypto.randomBytes(4).toString('hex')}`; }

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
        /** refs/images/<hero>/<file name> — the link stored in the hero file (relative to the build folder) */
        relative: (heroId, fileName) => `refs/images/${assertId(heroId, HERO_ID_RE, 'hero_id', 'invalid_hero_id')}/${fileName}`,
        autoResetFile: (buildId, heroId, lookId) => joinInside(heroDir(buildId, heroId), `${assertId(lookId, LOOK_ID_RE, 'look', 'invalid_look_id')}.${AUTO_RESET_SUFFIX}`),
        /**
         * Absolute path of a file NAME under the hero folder (GET …/file/:name): only a
         * candidate name or a ref-<id> picture; nothing else, no separators, no "..".
         */
        servedFile: (buildId, heroId, fileName) => {
            if (typeof fileName !== 'string' || !(CANDIDATE_NAME_RE.test(fileName) || EXTRA_NAME_RE.test(fileName))) {
                throw new ImageReferenceError('invalid_name', 400, 'name: a candidate file "<look>.<candidate>.<png|jpg|jpeg|webp>"');
            }
            return joinInside(heroDir(buildId, heroId), fileName);
        },
    };
}

/** worker-side input name of a reference: content-addressed (ADR §4.1, used by stage 2) */
function inputNameFor(sha) { return `iref_${String(sha).slice(0, 32)}.png`; }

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
    function listCandidates(loadedBook, heroId, lookId = 'base') {
        const buildId = buildIdOf(loadedBook);
        assertId(lookId, LOOK_ID_RE, 'look', 'invalid_look_id');
        let names = [];
        try { names = fs.readdirSync(paths.heroDir(buildId, heroId)); } catch (_) { return []; }
        const hero = findHero(loadedBook, heroId);
        const own = hero ? imageRefs.getLookImageRef(hero, lookId) : null;
        const out = [];
        for (const n of names) {
            if (!n.startsWith(`${lookId}.`) || !n.endsWith('.json') || n.endsWith(AUTO_RESET_SUFFIX)) continue;
            const candId = n.slice(lookId.length + 1, -5);
            if (!CANDIDATE_ID_RE.test(candId)) continue;
            const c = readCandidate(buildId, heroId, lookId, candId);
            if (!c || c.look_id !== lookId || c.candidate_id !== candId) continue;
            out.push({ ...c, pinned: !!own && !!c.file && own.file === c.file && own.sha256 === c.sha256 });
        }
        return out.sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
    }

    // ── series (Р4, Р14) ──
    function readAutoReset(buildId, heroId, lookId) {
        try {
            const j = JSON.parse(fs.readFileSync(paths.autoResetFile(buildId, heroId, lookId), 'utf8'));
            const t = Date.parse(j && j.reset_at);
            return Number.isFinite(t) ? t : 0;
        } catch (_) { return 0; }
    }

    /**
     * The series of a look, from gen_jobs (the truth of what ran), on the caller's
     * connection / transaction. A series counts when it was drawn from the current
     * appearance (input.series / input.auto of stage 3 .appearance_sha256) and started after the last reset;
     * manual (m-…) and auto (auto-…) series share the limit.
     * @returns {Promise<{live:string|null, series_in_window:number, new_series:number, per_day:number}>}
     */
    async function seriesState(db, loadedBook, bookId, heroId, lookId, appearanceSha) {
        const buildId = buildIdOf(loadedBook);
        const resetAt = readAutoReset(buildId, heroId, lookId);
        const rows = (await db.query(
            `SELECT unit_key, status, created_at, COALESCE(input->'series', input->'auto') AS series
             FROM gen_jobs
             WHERE book_id = $1 AND chapter_id = $2 AND scene_id = $3 AND kind = 'image_reference'`,
            [bookId, IMAGE_REFS_CHAPTER, `${heroId}.${lookId}`])).rows;
        let maxSeries = 0;
        let names = [];
        try { names = fs.readdirSync(paths.heroDir(buildId, heroId)); } catch (_) { names = []; }
        for (const n of names) {
            const m = CANDIDATE_NAME_RE.exec(n.replace(/\.json$/, '.png'));
            const s = m && m[1] === lookId ? SERIES_KEY_RE.exec(m[2]) : null;
            if (s) maxSeries = Math.max(maxSeries, Number(s[1]));
        }
        const live = rows.find((r) => r.status === 'queued' || r.status === 'running');
        const first = new Map();
        for (const r of rows) {
            const m = SERIES_KEY_RE.exec(r.unit_key);
            if (!m) continue;
            const sNo = Number(m[1]);
            maxSeries = Math.max(maxSeries, sNo);
            const created = new Date(r.created_at).getTime();
            if (!r.series || r.series.appearance_sha256 !== appearanceSha || created <= resetAt) continue;
            const key = `${r.unit_key.startsWith('auto-') ? 'a' : 'm'}${sNo}`;
            first.set(key, Math.min(first.get(key) ?? Infinity, created));
        }
        const now = Date.now();
        let inWindow = 0;
        for (const t of first.values()) if (now - t < SERIES_WINDOW_MS) inWindow += 1;
        return { live: live ? live.unit_key : null, series_in_window: inWindow, new_series: maxSeries + 1, per_day: SERIES_PER_DAY };
    }

    function unit(buildId, info, candId, workflow, extra) {
        return {
            chapter_id: IMAGE_REFS_CHAPTER, scene_id: `${info.hero_id}.${info.look_id}`, kind: 'image_reference',
            unit_key: candId, build_id: buildId,
            input: {
                workflow_json: JSON.stringify(workflow), workflow_name: WORKFLOW_NAME,
                candidate_id: candId, hero_id: info.hero_id, look_id: info.look_id, ...extra,
            },
        };
    }

    /**
     * One candidate of a manual series (`m-<series>-<n>`): the workflow (seed, prompt,
     * file prefix) and its 'pending' metadata. A candidate already ready is never made again.
     */
    function planCandidate(loadedBook, bookId, info, { series, n }, provider) {
        const buildId = buildIdOf(loadedBook);
        const candId = `m-${series}-${n}`;
        const prev = readCandidate(buildId, info.hero_id, info.look_id, candId);
        if (prev && prev.status === 'ready') return null;
        const seed = crypto.randomBytes(6).readUIntBE(0, 6);      // < 2^48, safe integer
        const wf = provider.loadWorkflow(WORKFLOW_NAME);
        if (!wf || !provider.getConnector(WORKFLOW_NAME)) {
            throw new ImageReferenceError('workflow_missing', 500, `workflow ${WORKFLOW_NAME} (or its connector) is not loaded`);
        }
        provider.applyValue(wf, WORKFLOW_NAME, 'positivePrompt', info.prompt);
        provider.applyValue(wf, WORKFLOW_NAME, 'negativePrompt', PORTRAIT_NEGATIVE);
        provider.applyValue(wf, WORKFLOW_NAME, 'seed', seed);
        provider.applyValue(wf, WORKFLOW_NAME, 'width', PORTRAIT_WIDTH);
        provider.applyValue(wf, WORKFLOW_NAME, 'height', PORTRAIT_HEIGHT);
        provider.applyValue(wf, WORKFLOW_NAME, 'outputFilenamePrefix', `image_refs/${info.hero_id}/${info.look_id}.${candId}`);
        const seriesInfo = { series, n, appearance_sha256: info.appearance_sha256, origin: 'manual' };
        writeCandidate(buildId, info.hero_id, {
            candidate_id: candId, character_id: info.hero_id, look_id: info.look_id, book_id: bookId,
            status: 'pending', source: 'generated', origin: null, model: PORTRAIT_MODEL, workflow: WORKFLOW_NAME,
            seed, prompt: info.prompt, negative_prompt: PORTRAIT_NEGATIVE, appearance_sha256: info.appearance_sha256,
            series: seriesInfo, created_at: new Date().toISOString(),
        });
        return unit(buildId, info, candId, wf, { mode: 'manual', seed, series: seriesInfo });
    }

    /**
     * Plan of an image_reference command (scope.image = {character_id, look, series}):
     *   first call                      → candidate 1 of the series;
     *   ctx.afterUnit = m-<s>-<n> (core series stage, after the acceptance / final failure)
     *                                   → candidate n+1 when n < 2 and candidate n is not approved;
     *                                     nothing otherwise (Р14).
     * The limit and the busy check are made before the command (preflight) and again here,
     * on the command transaction (ctx.db).
     */
    async function planUnits(loadedBook, bookId, scopeImage, provider, ctx = {}) {
        const s = scopeImage || {};
        const heroId = assertId(s.character_id, HERO_ID_RE, 'character_id', 'invalid_hero_id');
        const lookId = assertId(s.look || 'base', LOOK_ID_RE, 'look', 'invalid_look_id');
        const info = lookInfo(loadedBook, heroId, lookId);
        if (ctx.afterUnit) {
            const m = MANUAL_KEY_RE.exec(ctx.afterUnit);
            if (!m || ctx.afterRef !== `${heroId}.${lookId}`) return [];
            const n = Number(m[2]);
            if (n >= SERIES_MAX_CANDIDATES || info.episodic) return [];
            const prev = readCandidate(buildIdOf(loadedBook), heroId, lookId, ctx.afterUnit);
            if (prev && prev.status === 'ready' && prev.verdict === 'approved') {
                log(`[IMAGE-REF] ${bookId}/${heroId}.${lookId}: ${ctx.afterUnit} approved — the series ends`);
                return [];
            }
            const u = planCandidate(loadedBook, bookId, info, { series: Number(m[1]), n: n + 1 }, provider);
            log(`[IMAGE-REF] ${bookId}/${heroId}.${lookId}: ${ctx.afterUnit} ${prev ? (prev.verdict || prev.status) : 'missing'} — next candidate ${u ? u.unit_key : '(already made)'}`);
            return u ? [u] : [];
        }
        const pre = await preflight(ctx.db, loadedBook, bookId, heroId, lookId);
        const series = Number.isSafeInteger(s.series) && s.series >= pre.new_series ? s.series : pre.new_series;
        const u = planCandidate(loadedBook, bookId, pre.info, { series, n: 1 }, provider);
        return u ? [u] : [];
    }

    /**
     * Whether a manual series may start now — the reasons are 409 with a clear code:
     *   image_reference_episodic {reason: no_hero_file | no_passport | appearance_empty} (Р7, Р9);
     *   image_reference_uses_base — the look keeps the base appearance (Р10): the base portrait is used;
     *   reference_locked — a usable portrait is pinned (unpin it first);
     *   image_reference_pending — a candidate of this look is being made;
     *   image_reference_series_exhausted {series_per_day} — 2 series in 24 h for this appearance.
     */
    async function preflight(db, loadedBook, bookId, heroId, lookId) {
        const info = lookInfo(loadedBook, heroId, lookId);
        if (info.episodic) {
            const why = {
                no_hero_file: 'the hero has no hero file — an episodic hero is drawn from the text only',
                no_passport: 'the hero has no passport (appearance) — an episodic hero is drawn from the text only',
                appearance_empty: 'the appearance of this look is empty — describe the appearance first',
            }[info.episodic];
            throw new ImageReferenceError('image_reference_episodic', 409, why, { character_id: heroId, look: lookId, reason: info.episodic });
        }
        if (info.ref_look !== lookId) {
            throw new ImageReferenceError('image_reference_uses_base', 409,
                `look ${lookId} keeps the base appearance (it changes only the clothes) — the base portrait is used`,
                { character_id: heroId, look: lookId, ref_look: info.ref_look });
        }
        const cur = referenceOf(loadedBook, heroId, lookId);
        if (cur.reference && cur.ref_look === lookId && cur.state === 'ok') {
            throw new ImageReferenceError('reference_locked', 409, 'a pinned portrait is present (unpin it first)', { character_id: heroId, look: lookId });
        }
        if (!db) return { info, new_series: 1 };
        const st = await seriesState(db, loadedBook, bookId, heroId, lookId, info.appearance_sha256);
        if (st.live) {
            throw new ImageReferenceError('image_reference_pending', 409, `a candidate of ${heroId}.${lookId} is being made (${st.live})`,
                { character_id: heroId, look: lookId, unit_key: st.live });
        }
        if (st.series_in_window >= SERIES_PER_DAY) {
            throw new ImageReferenceError('image_reference_series_exhausted', 409,
                `${SERIES_PER_DAY} series of portraits in 24 h for this appearance — try later, or «Создать заново»`,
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
        const v = imageCandidateVerdict(check);
        const warnings = [...v.warnings];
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
        delete out.error; delete out.error_class;
        writeCandidate(buildId, heroId, out);
        log(`[IMAGE-REF] ${job.book_id}/${heroId}.${lookId}/${candId}: ${v.verdict}${v.problems.length ? ' (' + v.problems.join(',') + ')' : ''} faces=${v.face_count} share=${v.face_share} sha=${out.sha256.slice(0, 12)}`);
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
     * Pin a candidate as the portrait of a look, in the hero object (the caller writes it
     * through the hero store). approved / review / uploaded — directly; retry_needed only
     * with override: true («Использовать всё равно»: the check is code, a person decides).
     * A manual pin has no origin / auto_verdict (§6.2).
     * @returns {{reference:object, override:boolean}}
     */
    function pinCandidate(loadedBook, hero, lookId, candId, { override = false, origin = null } = {}) {
        const buildId = buildIdOf(loadedBook);
        const heroId = hero.id;
        assertId(candId, CANDIDATE_ID_RE, 'candidate_id', 'invalid_name');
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
        return { reference: stored, override: overridden };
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
            || (Array.isArray(hero.looks) && hero.looks.some((l) => l && l.image_ref && l.image_ref.file === c.file)));
        if (pinnedSomewhere) throw new ImageReferenceError('reference_locked', 409, `candidate ${candId} is a pinned portrait — unpin it first`);
        if (c.status === 'pending') throw new ImageReferenceError('candidate_pending', 409, `candidate ${candId} is still being generated`);
        for (const ext of IMAGE_EXTS) {
            try { fs.unlinkSync(paths.candidateFile(buildId, heroId, lookId, candId, ext)); } catch (_) { /* absent */ }
        }
        try { fs.unlinkSync(paths.candidateJson(buildId, heroId, lookId, candId)); } catch (_) { /* absent */ }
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
    function resetSeries(loadedBook, heroId, lookId) {
        const buildId = buildIdOf(loadedBook);
        const p = paths.autoResetFile(buildId, heroId, lookId);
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
    };
}

module.exports = {
    createImageReferences,
    createPaths,
    ImageReferenceError,
    imageCandidateVerdict,
    verdictIsBetter,
    pngChunks,
    readPngTextChunks,
    readImageRefMeta,
    canonicalPng,
    pngSize,
    sniffImage,
    portraitPrompt,
    inputNameFor,
    sha256,
    IMAGE_MIME,
    IMAGE_REFS_CHAPTER,
    WORKFLOW_NAME,
    PORTRAIT_MODEL,
    PORTRAIT_SUFFIX,
    PORTRAIT_NEGATIVE,
    VERDICT_POLICY,
    VERDICT_POLICY_VERSION,
    VERDICTS,
    SERIES_MAX_CANDIDATES,
    SERIES_PER_DAY,
    SERIES_WINDOW_MS,
    MANUAL_KEY_RE,
    AUTO_KEY_RE,
    UPLOAD_KEY_RE,
    CANDIDATE_ID_RE,
    CANDIDATE_NAME_RE,
    EXTRA_NAME_RE,
    MAX_UPLOAD_BYTES,
    BROKEN_STATES,
    META_SCHEMA,
};
