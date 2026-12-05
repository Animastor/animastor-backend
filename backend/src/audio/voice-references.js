// ======================================================
// audio/voice-references — character voice references (VOICE_REFERENCES.md)
// ======================================================
// A character's voice is created ONCE (explicit user command), verified,
// stored as a WAV in the content folder and every chunk is cloned from it:
//
//   build_<book_id>/voices/<character_id>/<candidate_id>.wav   canonical WAV
//   build_<book_id>/voices/<character_id>/<candidate_id>.json  candidate metadata
//   build_<book_id>/voices/<character_id>/uploads/<candidate_id>.<ext>  user upload (source)
//
// The .vbook keeps only the text link + metadata (characters/<id>.json →
// voice.reference, through the @animastor/vbook-runtime voice port). sha256 of a
// NEW candidate is computed HERE, over the stored file — exactly the bytes
// LoadAudio receives on the worker. The state of a LOCKED reference (file
// there, sha256 matches) is the port's referenceState — one layer of statuses
// (VBook 4, owner's decision В9): referenceStatus below maps it, it reads no
// reference file and compares no sha256 itself.
//
// Pure helpers (no I/O) are exported for tests: normaliseTranscript,
// compareTranscript, transcriptDiff, isOverridable, parseWavMeta, canonicalWav, …

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const voicePort = require('@animastor/vbook-runtime/voice');
const { joinInside } = require('@animastor/vbook-runtime/safe-paths');
const { inspectWav } = require('@animastor/orchestration').gen.media;

const PHRASES_PATH = path.resolve(__dirname, '../../ai/voice-reference-phrases.json');
const COMPARISON_POLICY_VERSION = 2;
// policy 2: largest character error rate (after normalisation) that still matches
const TRANSCRIPT_CER_MAX = 0.05;
const DEFAULT_CANDIDATES = 3;
const MAX_CANDIDATES = 5;
const MIN_DURATION_SEC = 4;
const MAX_DURATION_SEC = 20;
const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;
const SAFE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const VOICES_CHAPTER = '_voices';          // gen_jobs.chapter_id of voice_reference jobs
const UPLOAD_EXTENSIONS = Object.freeze(['wav', 'mp3', 'ogg', 'flac']);
const UPLOAD_LINK_RE = /^voices\/([A-Za-z0-9_-]{1,128})\/uploads\/([A-Za-z0-9_-]{1,128})\.(wav|mp3|ogg|flac)$/;
const UPLOAD_EXT = Object.freeze({ 'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/wave': 'wav', 'audio/mpeg': 'mp3', 'audio/mp3': 'mp3', 'audio/ogg': 'ogg', 'audio/flac': 'flac', 'audio/x-flac': 'flac' });
const DESIGN_MODEL = 'Qwen/Qwen3-TTS-12Hz-1.7B-VoiceDesign';
const CLONE_MODEL = 'Qwen/Qwen3-TTS-12Hz-1.7B-Base';

class VoiceReferenceError extends Error {
    constructor(code, status, message, details = {}) {
        super(message);
        this.code = code;
        this.status = status;
        this.details = details;
    }
}

// ── template phrases ─────────────────────────────────────────────────────
let phrasesCache = null;
function loadPhrases() {
    if (!phrasesCache) phrasesCache = JSON.parse(fs.readFileSync(PHRASES_PATH, 'utf8'));
    return phrasesCache;
}

/** ISO code of the book language ('ru' | 'en' | 'de' …) → phrases block, or null */
function phrasesFor(isoLang) {
    const p = loadPhrases();
    const key = String(isoLang || '').toLowerCase().slice(0, 2);
    return key && p[key] && typeof p[key] === 'object' && p[key].language ? { iso: key, ...p[key] } : null;
}

function bookLanguage(loadedBook) {
    return (loadedBook && loadedBook.book && loadedBook.book.language) || null;
}

/**
 * The Qwen language name + phrase for a voice. Narrator → narrative phrase,
 * characters → conversational phrase.
 * @throws VoiceReferenceError 409 voice_reference_language_unsupported
 */
function phraseForVoice(loadedBook, voiceId) {
    const lang = bookLanguage(loadedBook);
    const block = phrasesFor(lang);
    if (!block) {
        throw new VoiceReferenceError('voice_reference_language_unsupported', 409,
            `no template phrase for book language ${JSON.stringify(lang)} (supported: ${Object.keys(loadPhrases()).filter((k) => !k.startsWith('_')).join(', ')})`,
            { language: lang });
    }
    const style = voiceId === voicePort.NARRATOR_ID ? 'narrative' : 'conversational';
    return { iso: block.iso, language: block.language, style, ...block[style] };
}

/** Qwen language name of the book (VoiceClone target_language, ASR language). */
function qwenLanguage(loadedBook) {
    const block = phrasesFor(bookLanguage(loadedBook));
    return block ? block.language : null;
}

// ── transcript comparison (COMPARISON_POLICY_VERSION 2) ──────────────────
// The ONE comparison core of voice references: designed candidates, the
// recheck of stored candidates, and the future auto-reference all call
// compareTranscript — nothing else decides whether a transcript matches.
//
// policy 1 (до 2026-12-05): equality after normalisation.
// policy 2 (2026-12-05): CER after normalisation ≤ TRANSCRIPT_CER_MAX. Whisper
//   small (CPU int8) writes «негромкая» as «не громкая» and once put a stray
//   «В» before the first word on clips the owner heard as exact (CER 0.007 and
//   0.021, VOICE_REFERENCES.md §5.2) — equality rejected both.
/**
 * NFC → casefold (lower + ß→ss) → ё→е → punctuation / symbols → space →
 * collapsed whitespace. Digits are NOT spelled out: template phrases contain none.
 */
function normaliseTranscript(text) {
    return String(text || '')
        .normalize('NFC')
        .toLowerCase()
        .replace(/ß/g, 'ss')
        .replace(/ё/g, 'е')
        .replace(/[\p{P}\p{S}]+/gu, ' ')
        .replace(/\s+/gu, ' ')
        .trim();
}

/** Levenshtein distance of two arrays (code points / words). */
function editDistance(a, b) {
    let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
    for (let i = 1; i <= a.length; i++) {
        const cur = [i];
        for (let j = 1; j <= b.length; j++) {
            cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
        }
        prev = cur;
    }
    return prev[b.length];
}

/** Character error rate of `actual` against `expected`, both normalised; null when expected is empty. */
function transcriptCer(expected, actual) {
    const e = [...normaliseTranscript(expected)];
    if (!e.length) return null;
    return editDistance(e, [...normaliseTranscript(actual)]) / e.length;
}

/**
 * Match = CER after normalisation ≤ maxCer (policy 2). `cer` is rounded to 4
 * digits for the metadata; the decision uses the exact value.
 */
function compareTranscript(expected, actual, { maxCer = TRANSCRIPT_CER_MAX } = {}) {
    const e = normaliseTranscript(expected);
    const a = normaliseTranscript(actual);
    const cer = transcriptCer(expected, actual);
    return {
        passed: cer !== null && a.length > 0 && cer <= maxCer,
        cer: cer === null ? null : Math.round(cer * 10000) / 10000,
        max_cer: maxCer,
        expected_normalised: e,
        actual_normalised: a,
        policy_version: COMPARISON_POLICY_VERSION,
    };
}

const MAX_DIFF_WORDS = 300;
function diffTokens(text) {
    return String(text || '').split(/\s+/u).slice(0, MAX_DIFF_WORDS)
        // a word is compared by its normalised letters without inner spaces
        // («где-то» = «где то»); the original spelling is what is shown
        .map((raw) => ({ text: raw, key: normaliseTranscript(raw).replace(/ /g, '') }))
        .filter((t) => t.key);
}

/**
 * Word diff of the recognised text against the expected one, for the UI:
 * [{op: 'equal'|'insert'|'delete', text}] in reading order. `insert` — heard
 * but not expected (shown highlighted), `delete` — expected but not heard
 * (shown struck out). Words are matched after normalisation, so ё/е, case and
 * punctuation are never a difference; the text keeps the original spelling
 * (equal / insert — as recognised, delete — as expected).
 */
function transcriptDiff(expected, actual) {
    const e = diffTokens(expected);
    const a = diffTokens(actual);
    const n = e.length;
    const m = a.length;
    const lcs = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
    for (let i = n - 1; i >= 0; i--) {
        for (let j = m - 1; j >= 0; j--) {
            lcs[i][j] = e[i].key === a[j].key ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
        }
    }
    const out = [];
    const push = (op, text) => {
        const last = out[out.length - 1];
        if (last && last.op === op) last.text += ` ${text}`;
        else out.push({ op, text });
    };
    let i = 0;
    let j = 0;
    while (i < n || j < m) {
        if (i < n && j < m && e[i].key === a[j].key) { push('equal', a[j].text); i++; j++; }
        else if (j < m && (i >= n || lcs[i][j + 1] >= lcs[i + 1][j])) { push('insert', a[j].text); j++; }
        else { push('delete', e[i].text); i++; }
    }
    return out;
}

// Problems a person may accept with «Использовать всё равно» (POST /reference
// {override: true}): the transcript disagrees or is absent. Format and duration
// problems spoil the clone itself and are never overridden.
const OVERRIDABLE_PROBLEMS = Object.freeze(['transcript_mismatch', 'no_transcript']);

/** May this candidate be pinned with an explicit override? (designed, ready, failed only on the transcript) */
function isOverridable(c) {
    if (!c || c.status !== 'ready' || c.source !== 'designed' || c.verification === 'passed') return false;
    const problems = Array.isArray(c.verification_problems) ? c.verification_problems : [];
    return problems.length > 0 && problems.every((p) => OVERRIDABLE_PROBLEMS.includes(p));
}

/**
 * Apply the transcript comparison to the metadata of a designed candidate
 * (mutates and returns `meta`): transcript_* fields, comparison_policy_version,
 * verification + verification_problems. Problems other than the transcript
 * ones (format, too_short, too_long, no_transcript) are kept as they are.
 */
function applyTranscriptCheck(meta) {
    const cmp = compareTranscript(meta.ref_text, meta.asr_transcript);
    const problems = (Array.isArray(meta.verification_problems) ? meta.verification_problems : []).filter((p) => p !== 'transcript_mismatch');
    if (!cmp.passed) problems.push('transcript_mismatch');
    meta.transcript_match = cmp.passed;
    meta.transcript_cer = cmp.cer;
    meta.transcript_cer_max = cmp.max_cer;
    meta.comparison_policy_version = cmp.policy_version;
    meta.verification = problems.length ? 'failed' : 'passed';
    meta.verification_problems = problems;
    return meta;
}

// ── WAV: RIFF JSON metadata + canonical form ────────────────────────────
/** JSON written by SaveAudioAnimastorReference into LIST/INFO/ICMT, or null. */
function parseWavMeta(buf) {
    const w = inspectWav(buf);
    if (!w.ok) return null;
    for (const c of w.chunks) {
        if (c.id !== 'LIST' || c.size < 4 || buf.toString('latin1', c.offset, c.offset + 4) !== 'INFO') continue;
        let pos = c.offset + 4;
        const end = c.offset + c.size;
        while (pos + 8 <= end) {
            const id = buf.toString('latin1', pos, pos + 4);
            const size = buf.readUInt32LE(pos + 4);
            if (id === 'ICMT') {
                const raw = buf.toString('utf8', pos + 8, pos + 8 + size).replace(/\u0000+$/u, '');
                try { return JSON.parse(raw); } catch (_) { return null; }
            }
            pos += 8 + size + (size & 1);
        }
    }
    return null;
}

/**
 * The canonical stored form: RIFF/WAVE with ONLY `fmt ` and `data`. The LIST
 * chunk is cut so that (1) LoadAudio reads a plain PCM file and (2) sha256
 * depends on the audio only. @throws on a non-PCM-s16 file.
 */
function canonicalWav(buf) {
    const w = inspectWav(buf);
    if (!w.ok) throw new VoiceReferenceError('bad_wav', 422, `not a PCM WAV: ${w.reason}`);
    const fmtC = w.chunks.find((c) => c.id === 'fmt ');
    const part = (id, c) => {
        const head = Buffer.alloc(8);
        head.write(id, 0, 'latin1');
        head.writeUInt32LE(c.size, 4);
        const body = buf.subarray(c.offset, c.offset + c.size);
        return Buffer.concat([head, body, c.size & 1 ? Buffer.alloc(1) : Buffer.alloc(0)]);
    };
    const body = Buffer.concat([Buffer.from('WAVE', 'latin1'), part('fmt ', fmtC), part('data', w.data)]);
    const riff = Buffer.alloc(8);
    riff.write('RIFF', 0, 'latin1');
    riff.writeUInt32LE(body.length, 4);
    return { buffer: Buffer.concat([riff, body]), fmt: w.fmt, durationSec: w.durationSec };
}

function sha256(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }
function sha256File(p) { return sha256(fs.readFileSync(p)); }

// ── paths ────────────────────────────────────────────────────────────────
function assertSafeId(id, what) {
    if (typeof id !== 'string' || !SAFE_ID_RE.test(id)) throw new VoiceReferenceError('bad_request', 400, `${what}: invalid id ${JSON.stringify(id)}`);
    return id;
}

// Every path is built with joinInside on top of the id grammar: an id is one
// safe segment, and the joined path is re-checked to stay inside its folder
// (build_<book_id>/voices/<character_id>/). A stored reference link becomes a
// path only through the voice port's resolveReferenceFile, which refuses
// absolute paths, "..", backslashes and links into another hero's folder.
function createPaths(outputDir) {
    const buildDir = (buildId) => joinInside(outputDir, assertSafeId(buildId, 'build_id'));
    const voicesDir = (buildId) => joinInside(buildDir(buildId), 'voices');
    const voiceDir = (buildId, voiceId) => joinInside(voicesDir(buildId), assertSafeId(voiceId, 'character_id'));
    return {
        /** build_<book_id>/ — the base of every reference link */
        buildDir,
        voicesDir,
        voiceDir,
        candidateWav: (buildId, voiceId, candId) => joinInside(voiceDir(buildId, voiceId), `${assertSafeId(candId, 'candidate_id')}.wav`),
        candidateJson: (buildId, voiceId, candId) => joinInside(voiceDir(buildId, voiceId), `${assertSafeId(candId, 'candidate_id')}.json`),
        uploadDir: (buildId, voiceId) => joinInside(voiceDir(buildId, voiceId), 'uploads'),
        /** absolute path of a stored upload: <build>/voices/<id>/uploads/<cand>.<wav|mp3|ogg|flac> */
        uploadFile: (buildId, voiceId, candId, ext) => {
            if (!UPLOAD_EXTENSIONS.includes(ext)) throw new VoiceReferenceError('bad_request', 400, `upload: unsupported extension ${JSON.stringify(ext)}`);
            return joinInside(joinInside(voiceDir(buildId, voiceId), 'uploads'), `${assertSafeId(candId, 'candidate_id')}.${ext}`);
        },
        /** voices/<id>/uploads/<cand>.<ext> — the link kept in the candidate metadata and the job input */
        relativeUpload: (voiceId, candId, ext) => {
            if (!UPLOAD_EXTENSIONS.includes(ext)) throw new VoiceReferenceError('bad_request', 400, `upload: unsupported extension ${JSON.stringify(ext)}`);
            return `voices/${assertSafeId(voiceId, 'character_id')}/uploads/${assertSafeId(candId, 'candidate_id')}.${ext}`;
        },
        /**
         * Absolute path of an upload link. The link is data that came back from
         * storage (gen_jobs.input, candidate metadata JSON), so it is checked
         * again where it is used: exactly voices/<id>/uploads/<cand>.<ext>, no
         * "..", no backslash, not absolute, and — when the caller knows them —
         * the same voice and candidate.
         */
        resolveUpload: (buildId, link, { voiceId, candId } = {}) => {
            const m = typeof link === 'string' ? UPLOAD_LINK_RE.exec(link) : null;
            if (!m) throw new VoiceReferenceError('bad_upload_link', 409, `bad upload link ${JSON.stringify(link)}`);
            if ((voiceId !== undefined && m[1] !== voiceId) || (candId !== undefined && m[2] !== candId)) {
                throw new VoiceReferenceError('bad_upload_link', 409, `upload link ${JSON.stringify(link)} does not belong to this candidate`);
            }
            return joinInside(joinInside(voiceDir(buildId, m[1]), 'uploads'), `${m[2]}.${m[3]}`);
        },
        /** voices/<id>/<cand>.wav — the link stored in the hero file (relative to the build folder) */
        relativeFile: (voiceId, candId) => `voices/${assertSafeId(voiceId, 'character_id')}/${assertSafeId(candId, 'candidate_id')}.wav`,
        /** absolute path of a reference link (rejects anything outside voices/<id>/) */
        resolveLink: (buildId, link) => {
            if (typeof link !== 'string' || !/^voices\/[A-Za-z0-9_-]{1,128}\/[A-Za-z0-9_-]{1,128}\.wav$/.test(link)) {
                throw new VoiceReferenceError('bad_reference', 409, `bad reference link ${JSON.stringify(link)}`);
            }
            try {
                return voicePort.resolveReferenceFile(buildDir(buildId), { file: link });
            } catch (err) {
                if (err instanceof VoiceReferenceError) throw err;
                throw new VoiceReferenceError('bad_reference', 409, `bad reference link ${JSON.stringify(link)}`);
            }
        },
    };
}

function newCandidateId() {
    return `c${Date.now().toString(36)}${crypto.randomBytes(3).toString('hex')}`;
}

/** worker-side input name of a reference: content-addressed, LoadAudio-safe */
function inputNameFor(sha) { return `vref_${String(sha).slice(0, 32)}.wav`; }

// ── service ──────────────────────────────────────────────────────────────
function createVoiceReferences({ outputDir, log = () => {} } = {}) {
    if (!outputDir) throw new Error('voice-references: outputDir required');
    const paths = createPaths(outputDir);

    function buildIdOf(loadedBook) {
        const b = loadedBook && loadedBook.manifest && loadedBook.manifest.build_id;
        if (!b) throw new VoiceReferenceError('book_without_build', 409, 'book has no manifest.build_id');
        return b;
    }

    /**
     * Status of the locked reference of a voice:
     * ok | missing_voice | missing | malformed | unlocked | not_verified | file_missing | sha_mismatch
     *
     * One layer (VBook 4, В9): the port decides whether the reference is
     * verified (isReferenceVerified) and what state its file is in
     * (referenceState: ok | missing | mismatch — the link is checked to stay
     * inside build_<id>/voices/<id>/, symbolic links are not followed). This
     * function only maps them; missing_voice / malformed / unlocked /
     * not_verified stay as the reasons synthesis is refused.
     */
    function referenceStatus(loadedBook, voiceId) {
        const v = voicePort.getCharacterVoice(loadedBook, voiceId);
        if (!v) return { status: 'missing_voice' };
        if (v.reference_problem) return { status: 'malformed', problem: v.reference_problem };
        const r = v.reference;
        if (!r) return { status: 'missing' };
        if (!r.locked) return { status: 'unlocked', reference: r };
        // designed → the automatic check passed; uploaded → passed or confirmed
        // by a person ('user'). One rule, owned by the port (В1).
        if (!voicePort.isReferenceVerified(r)) return { status: 'not_verified', reference: r };
        const dir = paths.buildDir(buildIdOf(loadedBook));
        const state = voicePort.referenceState(dir, r, voiceId);
        if (state === 'missing') return { status: 'file_missing', reference: r };
        if (state === 'mismatch') return { status: 'sha_mismatch', reference: r };
        const file = voicePort.resolveReferenceFile(dir, r, voiceId);
        return { status: 'ok', reference: r, path: file, bytes: fs.statSync(file).size };
    }

    /**
     * The worker input + ref_text of a voice's locked reference.
     * @throws VoiceReferenceError 409 voice_reference_required {character_ids:[id], reasons}
     */
    function referenceInput(loadedBook, voiceId) {
        const st = referenceStatus(loadedBook, voiceId);
        if (st.status !== 'ok') {
            throw new VoiceReferenceError('voice_reference_required', 409, `voice ${voiceId}: reference ${st.status}`,
                { character_ids: [voiceId], reasons: { [voiceId]: st.status } });
        }
        return {
            voice_id: voiceId,
            name: inputNameFor(st.reference.sha256),
            path: st.path,
            sha256: st.reference.sha256,
            bytes: st.bytes,
            ref_text: st.reference.ref_text,
        };
    }

    /** Every voice id in `ids` without a usable locked reference → one 409 listing them all. */
    function requireReferences(loadedBook, ids) {
        const reasons = {};
        for (const id of [...new Set(ids)]) {
            const st = referenceStatus(loadedBook, id);
            if (st.status !== 'ok') reasons[id] = st.status;
        }
        const missing = Object.keys(reasons);
        if (missing.length) {
            throw new VoiceReferenceError('voice_reference_required', 409,
                `voice reference required for: ${missing.join(', ')}`, { character_ids: missing, reasons });
        }
    }

    // ── candidates on disk ──
    function readCandidate(buildId, voiceId, candId) {
        try { return JSON.parse(fs.readFileSync(paths.candidateJson(buildId, voiceId, candId), 'utf8')); } catch (_) { return null; }
    }

    function writeCandidate(buildId, voiceId, meta) {
        const p = paths.candidateJson(buildId, voiceId, meta.candidate_id);
        fs.mkdirSync(path.dirname(p), { recursive: true });
        const tmp = `${p}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify(meta, null, 2));
        fs.renameSync(tmp, p);
        return meta;
    }

    /**
     * Recheck of a stored candidate under the current comparison policy —
     * WITHOUT synthesis: a ready designed candidate checked by an older policy
     * is compared again from its stored ref_text + asr_transcript, and its
     * metadata is rewritten (verification, problems, transcript_cer …,
     * rechecked_from_policy_version). Anything else is returned as is.
     */
    function recheckCandidate(buildId, voiceId, c) {
        if (!c || c.status !== 'ready' || c.source !== 'designed') return c;
        if ((Number(c.comparison_policy_version) || 0) >= COMPARISON_POLICY_VERSION) return c;
        const before = c.verification;
        const next = applyTranscriptCheck({ ...c, rechecked_from_policy_version: Number(c.comparison_policy_version) || null, rechecked_at: new Date().toISOString() });
        writeCandidate(buildId, voiceId, next);
        log(`[VOICE-REF] ${c.book_id || buildId}/${voiceId}/${c.candidate_id}: recheck policy ${next.rechecked_from_policy_version} → ${next.comparison_policy_version}: ${before} → ${next.verification} cer=${next.transcript_cer}`);
        return next;
    }

    function listCandidates(loadedBook, voiceId) {
        const buildId = buildIdOf(loadedBook);
        const dir = paths.voiceDir(buildId, voiceId);
        let names = [];
        try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.json')); } catch (_) { return []; }
        const v = voicePort.getCharacterVoice(loadedBook, voiceId);
        const lockedId = v && v.reference ? v.reference.candidate_id : null;
        return names
            .map((n) => recheckCandidate(buildId, voiceId, readCandidate(buildId, voiceId, n.slice(0, -5))))
            .filter(Boolean)
            .map((c) => ({ ...c, selected: c.candidate_id === lockedId, words: undefined }))
            .sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
    }

    /**
     * Plan the units of a voice_reference command (scope.voice):
     *   {mode:'design', character_ids:[…], count}  → `count` candidates per voice, distinct seeds
     *   {mode:'upload', character_id, candidate_id, upload:{file, sha256, bytes, ext}} → one transcribe job
     * Each candidate gets a 'pending' metadata file at once (the UI lists it).
     */
    function planCandidates(loadedBook, bookId, voiceScope, provider) {
        const buildId = buildIdOf(loadedBook);
        const language = qwenLanguage(loadedBook);
        const units = [];
        if (voiceScope.mode === 'upload') {
            const id = assertSafeId(voiceScope.character_id, 'character_id');
            const candId = assertSafeId(voiceScope.candidate_id, 'candidate_id');
            const up = voiceScope.upload || {};
            // scope.voice is opaque to the orchestration package; the host
            // checks it here before anything is planned or written: the upload
            // must be THIS candidate's file in THIS voice's uploads folder.
            if (typeof up.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(up.sha256)) throw new VoiceReferenceError('bad_request', 400, 'upload: sha256 required');
            if (!UPLOAD_EXTENSIONS.includes(up.ext)) throw new VoiceReferenceError('bad_request', 400, `upload: unsupported extension ${JSON.stringify(up.ext)}`);
            if (up.file !== paths.relativeUpload(id, candId, up.ext)) throw new VoiceReferenceError('bad_upload_link', 409, `bad upload link ${JSON.stringify(up.file)}`);
            paths.resolveUpload(buildId, up.file, { voiceId: id, candId });
            const inputName = `vupl_${String(up.sha256).slice(0, 32)}.${up.ext}`;
            const wf = provider.assembleVoiceTranscribeWorkflow({ inputFile: inputName, language: language || 'auto', filenamePrefix: `voices/${id}/${candId}` });
            units.push(unit(buildId, id, candId, wf, provider.WORKFLOW_NAMES.voiceTranscribe, {
                mode: 'upload',
                input_files: [{ name: inputName, rel: up.file, sha256: up.sha256, bytes: up.bytes }],
            }));
            const userText = typeof voiceScope.ref_text === 'string' && voiceScope.ref_text.trim()
                ? voiceScope.ref_text.trim().slice(0, 2000) : null;
            writeCandidate(buildId, id, {
                candidate_id: candId, character_id: id, book_id: bookId, source: 'uploaded', status: 'pending',
                created_at: new Date().toISOString(), upload: { file: up.file, sha256: up.sha256, bytes: up.bytes },
                // the text said in the sample, typed by the person at upload (HERO_CARD §6)
                ...(userText ? { ref_text_user: userText } : {}),
            });
            return units;
        }
        const count = Math.min(MAX_CANDIDATES, Math.max(1, Number(voiceScope.count) || DEFAULT_CANDIDATES));
        for (const id of voiceScope.character_ids || []) {
            assertSafeId(id, 'character_id');
            const v = voicePort.getCharacterVoice(loadedBook, id);
            if (!v) throw new VoiceReferenceError('voice_not_found', 404, `voice ${id} not found`);
            const description = voicePort.voiceDesignDescription(v);
            if (!description) throw new VoiceReferenceError('voice_description_empty', 409, `voice ${id}: timbre is empty — describe the voice first`, { character_ids: [id] });
            const phrase = phraseForVoice(loadedBook, id);
            for (let i = 0; i < count; i++) {
                const candId = newCandidateId() + i;
                const seed = crypto.randomBytes(6).readUIntBE(0, 6);      // < 2^48, safe integer
                const wf = provider.assembleVoiceReferenceWorkflow({
                    description, phrase: phrase.text, language: phrase.language, seed,
                    filenamePrefix: `voices/${id}/${candId}`,
                });
                units.push(unit(buildId, id, candId, wf, provider.WORKFLOW_NAMES.voiceReference, { mode: 'design' }));
                writeCandidate(buildId, id, {
                    candidate_id: candId, character_id: id, book_id: bookId, source: 'designed', status: 'pending',
                    created_at: new Date().toISOString(),
                    description, description_kind: id === voicePort.NARRATOR_ID ? 'timbre+manner' : 'timbre',
                    model: DESIGN_MODEL, seed,
                    language: phrase.language, phrase_id: phrase.id, phrase_version: phrase.version, ref_text: phrase.text,
                    comparison_policy_version: COMPARISON_POLICY_VERSION,
                });
            }
        }
        return units;
    }

    function unit(buildId, voiceId, candId, workflow, workflowName, extra) {
        return {
            chapter_id: VOICES_CHAPTER, scene_id: voiceId, kind: 'voice_reference', unit_key: candId, build_id: buildId,
            input: { workflow_json: JSON.stringify(workflow), workflow_name: workflowName, candidate_id: candId, voice_id: voiceId, ...extra },
        };
    }

    /** Input files of a voice_reference job (uploaded sample) — absolute paths for the claim port. */
    function jobInputFiles(job) {
        const list = (job.input && job.input.input_files) || [];
        // job.build_id and f.rel come back from gen_jobs: both are re-validated
        // here (id grammar, upload-link shape, joinInside) — the worker is
        // handed nothing but a file of this job's voice.
        return list.map((f) => ({
            name: f.name,
            path: paths.resolveUpload(job.build_id, f.rel, { voiceId: job.scene_id, candId: job.unit_key }),
            sha256: f.sha256,
            bytes: f.bytes,
        }));
    }

    /**
     * Acceptance hook (inside the acceptance tx, after the rename to finalPath):
     * parse the RIFF JSON, store the canonical WAV in place, sha256 over the
     * stored bytes, strict transcript check (designed), metadata JSON.
     */
    function onCandidatePlaced(job, finalPath) {
        const voiceId = job.scene_id;
        const candId = job.unit_key;
        const buildId = job.build_id;
        const raw = fs.readFileSync(finalPath);
        const meta = parseWavMeta(raw) || {};
        const canon = canonicalWav(raw);
        const tmp = `${finalPath}.${process.pid}.canon`;
        fs.writeFileSync(tmp, canon.buffer);
        fs.renameSync(tmp, finalPath);
        const prev = readCandidate(buildId, voiceId, candId) || { candidate_id: candId, character_id: voiceId };
        const duration = canon.durationSec;
        const out = {
            ...prev,
            status: 'ready',
            file: paths.relativeFile(voiceId, candId),
            sha256: sha256(canon.buffer),
            bytes: canon.buffer.length,
            duration_sec: Math.round(duration * 1000) / 1000,
            format: `wav pcm_s16le ${canon.fmt.channels === 1 ? 'mono' : canon.fmt.channels + 'ch'} ${canon.fmt.sampleRate}hz`,
            asr_transcript: typeof meta.asr_transcript === 'string' ? meta.asr_transcript : null,
            asr_language: meta.asr_language || null,
            words: Array.isArray(meta.words) ? meta.words : [],
            verification_model: meta.verification_model || null,
            whisper_device: meta.whisper_device || null,
            whisper_compute_type: meta.compute_type || null,
            // node 1.1.0: env | node_input | default (CPU int8 unless asked for the GPU)
            whisper_device_source: meta.whisper_device_source || null,
            faster_whisper_version: meta.faster_whisper_version || null,
            comparison_policy_version: COMPARISON_POLICY_VERSION,
            job_id: job.job_id,
            finished_at: new Date().toISOString(),
        };
        const problems = [];
        if (canon.fmt.sampleRate !== 24000 || canon.fmt.channels !== 1) problems.push('format');
        if (duration < MIN_DURATION_SEC) problems.push('too_short');
        if (duration > MAX_DURATION_SEC) problems.push('too_long');
        if (out.asr_transcript === null) problems.push('no_transcript');
        out.verification_problems = problems;
        if (prev.source === 'designed') {
            applyTranscriptCheck(out);
        } else {
            // uploaded: the text the person typed at upload wins; otherwise Whisper
            // proposes ref_text and the person confirms / edits it when pinning
            if (typeof prev.ref_text_user === 'string' && prev.ref_text_user.trim()) {
                out.ref_text = prev.ref_text_user.trim();
                out.ref_text_source = 'user';
            } else {
                out.ref_text = out.asr_transcript || '';
                out.ref_text_source = 'asr';
            }
            out.verification = problems.length ? 'failed' : 'passed';
        }
        writeCandidate(buildId, voiceId, out);
        const pr = out.verification_problems;
        log(`[VOICE-REF] ${job.book_id}/${voiceId}/${candId}: ${out.verification}${pr.length ? ' (' + pr.join(',') + ')' : ''}${typeof out.transcript_cer === 'number' ? ' cer=' + out.transcript_cer : ''} ${out.duration_sec}s sha=${out.sha256.slice(0, 12)}`);
        return out;
    }

    /** A failed / cancelled job leaves a candidate in 'failed' (UI shows it, can delete). */
    function markCandidateFailed(buildId, voiceId, candId, reason, errorClass = null) {
        const prev = readCandidate(buildId, voiceId, candId);
        if (!prev || prev.status === 'ready') return;
        const next = { ...prev, status: 'failed', error: String(reason || 'failed').slice(0, 300) };
        if (typeof errorClass === 'string' && errorClass) next.error_class = errorClass.slice(0, 64);
        writeCandidate(buildId, voiceId, next);
    }

    /**
     * Select + lock a candidate as the voice reference (mutates the book object;
     * the caller commits it). Designed: verification must be 'passed', or the
     * person overrides a transcript-only failure explicitly (`override: true`,
     * «Использовать всё равно»). Uploaded: ref_text = the user's text (or the
     * ASR proposal) — the user confirms it.
     *
     * An override is recorded in the candidate metadata (verification_override,
     * verification_override_at, verification_override_problems) and passed to the
     * port as reference.verification_override = true. The reference keeps
     * verification 'passed' (the port allows only passed | failed for designed,
     * and failed is not usable): «passed + verification_override» = the check
     * failed and a person accepted the voice. vbook-runtime ≥ 0.8.1 stores the
     * flag in the hero file; 0.8.0 drops it (normaliseReference whitelist).
     *
     * @returns {{reference: object, override: boolean}}
     */
    function selectCandidate(loadedBook, voiceId, candId, { refText, override = false } = {}) {
        const buildId = buildIdOf(loadedBook);
        const c = recheckCandidate(buildId, voiceId, readCandidate(buildId, voiceId, assertSafeId(candId, 'candidate_id')));
        if (!c) throw new VoiceReferenceError('candidate_not_found', 404, `candidate ${candId} not found`);
        if (c.status !== 'ready') throw new VoiceReferenceError('candidate_not_ready', 409, `candidate ${candId} is ${c.status}`);
        const file = paths.candidateWav(buildId, voiceId, candId);
        if (!fs.existsSync(file) || sha256File(file) !== c.sha256) throw new VoiceReferenceError('candidate_file_changed', 409, `candidate ${candId}: file missing or sha256 mismatch`);
        let refTextFinal = c.ref_text;
        if (c.source === 'uploaded') {
            const t = typeof refText === 'string' && refText.trim() ? refText.trim() : (c.ref_text || '').trim();
            if (!t) throw new VoiceReferenceError('ref_text_required', 409, 'uploaded sample: ref_text is empty — type what is said in the sample');
            const problems = (c.verification_problems || []).filter((p) => p !== 'no_transcript');
            if (problems.length) throw new VoiceReferenceError('candidate_not_verified', 409, `candidate ${candId}: ${problems.join(', ')}`);
            refTextFinal = t;
            if (t !== c.ref_text) writeCandidate(buildId, voiceId, { ...c, ref_text: t, ref_text_source: 'user' });
        }
        let overridden = false;
        if (c.source !== 'uploaded' && c.verification !== 'passed') {
            const problems = c.verification_problems || [];
            if (override !== true) {
                throw new VoiceReferenceError('candidate_not_verified', 409, `candidate ${candId}: verification ${c.verification} (${problems.join(', ')})`,
                    { overridable: isOverridable(c), verification_problems: problems });
            }
            if (!isOverridable(c)) {
                throw new VoiceReferenceError('candidate_not_overridable', 409, `candidate ${candId}: ${problems.join(', ') || c.verification} cannot be overridden (only ${OVERRIDABLE_PROBLEMS.join(', ')})`,
                    { overridable: false, verification_problems: problems });
            }
            overridden = true;
        }
        const reference = {
            file: paths.relativeFile(voiceId, candId),
            ref_text: refTextFinal,
            source: c.source,
            model: c.source === 'designed' ? c.model : null,
            seed: c.source === 'designed' ? c.seed : null,
            sha256: c.sha256,
            verification: 'passed',
            locked: true,
            candidate_id: candId,
            language: c.language || qwenLanguage(loadedBook),
        };
        if (overridden) reference.verification_override = true;
        const stored = voicePort.setCharacterVoiceReference(loadedBook, voiceId, reference);
        if (overridden) {
            writeCandidate(buildId, voiceId, {
                ...c,
                verification_override: true,
                verification_override_at: new Date().toISOString(),
                verification_override_problems: [...(c.verification_problems || [])],
            });
        }
        return { reference: stored, override: overridden };
    }

    function deleteCandidate(loadedBook, voiceId, candId) {
        const buildId = buildIdOf(loadedBook);
        const v = voicePort.getCharacterVoice(loadedBook, voiceId);
        if (v && v.reference && v.reference.candidate_id === candId) {
            throw new VoiceReferenceError('candidate_locked', 409, `candidate ${candId} is the locked reference — unlock it first`);
        }
        const c = readCandidate(buildId, voiceId, assertSafeId(candId, 'candidate_id'));
        if (!c) throw new VoiceReferenceError('candidate_not_found', 404, `candidate ${candId} not found`);
        if (c.status === 'pending') throw new VoiceReferenceError('candidate_pending', 409, `candidate ${candId} is still being generated`);
        for (const p of [paths.candidateWav(buildId, voiceId, candId), paths.candidateJson(buildId, voiceId, candId)]) {
            try { fs.unlinkSync(p); } catch (_) { /* absent */ }
        }
        if (c.upload && c.upload.file) {
            // c.upload.file was read from the candidate's metadata file: a link
            // that is not this candidate's own upload is never unlinked.
            let uploadPath = null;
            try { uploadPath = paths.resolveUpload(buildId, c.upload.file, { voiceId, candId }); } catch (_) { uploadPath = null; }
            if (uploadPath) { try { fs.unlinkSync(uploadPath); } catch (_) { /* absent */ } }
        }
        return true;
    }

    /** Store an uploaded sample (raw bytes) — returns the scope.voice of the transcribe command. */
    function storeUpload(loadedBook, voiceId, buf, contentType) {
        const buildId = buildIdOf(loadedBook);
        assertSafeId(voiceId, 'character_id');
        if (!voicePort.getCharacterVoice(loadedBook, voiceId)) throw new VoiceReferenceError('voice_not_found', 404, `voice ${voiceId} not found`);
        const ext = UPLOAD_EXT[String(contentType || '').split(';')[0].trim().toLowerCase()];
        if (!ext) throw new VoiceReferenceError('bad_media_type', 415, `unsupported audio type ${contentType} (wav, mp3, ogg, flac)`);
        if (!Buffer.isBuffer(buf) || buf.length === 0) throw new VoiceReferenceError('bad_request', 400, 'empty upload');
        if (buf.length > MAX_UPLOAD_BYTES) throw new VoiceReferenceError('too_large', 413, `upload larger than ${MAX_UPLOAD_BYTES} bytes`);
        const candId = newCandidateId();
        const dir = paths.uploadDir(buildId, voiceId);
        fs.mkdirSync(dir, { recursive: true });
        const abs = paths.uploadFile(buildId, voiceId, candId, ext);
        fs.writeFileSync(abs, buf);
        return {
            mode: 'upload', character_id: voiceId, candidate_id: candId,
            upload: { file: paths.relativeUpload(voiceId, candId, ext), sha256: sha256(buf), bytes: buf.length, ext },
        };
    }

    return {
        paths,
        referenceStatus,
        referenceInput,
        requireReferences,
        listCandidates,
        recheckCandidate,
        planCandidates,
        jobInputFiles,
        onCandidatePlaced,
        markCandidateFailed,
        selectCandidate,
        deleteCandidate,
        storeUpload,
        buildIdOf,
    };
}

module.exports = {
    createVoiceReferences,
    VoiceReferenceError,
    normaliseTranscript,
    compareTranscript,
    transcriptCer,
    transcriptDiff,
    isOverridable,
    applyTranscriptCheck,
    OVERRIDABLE_PROBLEMS,
    TRANSCRIPT_CER_MAX,
    parseWavMeta,
    canonicalWav,
    phraseForVoice,
    qwenLanguage,
    inputNameFor,
    createPaths,
    sha256,
    COMPARISON_POLICY_VERSION,
    DEFAULT_CANDIDATES,
    MIN_DURATION_SEC,
    MAX_DURATION_SEC,
    VOICES_CHAPTER,
    CLONE_MODEL,
};
