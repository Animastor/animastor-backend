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
// compareTranscript, candidateVerdict, measureEdges, transcriptDiff, isOverridable,
// parseWavMeta, canonicalWav, …

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const voicePort = require('@animastor/vbook-runtime/voice');
const { joinInside } = require('@animastor/vbook-runtime/safe-paths');
const { inspectWav } = require('@animastor/orchestration').gen.media;

const PHRASES_PATH = path.resolve(__dirname, '../../ai/voice-reference-phrases.json');
const COMPARISON_POLICY_VERSION = 3;
// policy 2: largest character error rate (after normalisation) that still matches
const TRANSCRIPT_CER_MAX = 0.05;
// policy 3 (2026-12-06): the verdict of a candidate — approved | review |
// retry_needed — from CER, the sound before the first / after the last spoken
// word (Whisper word timestamps) and the format / duration problems.
// Every threshold is a parameter of candidateVerdict (VOICE_REFERENCES.md §5.6).
const VERDICT_POLICY = Object.freeze({
    cer_approved_max: TRANSCRIPT_CER_MAX,   // ≤ → approved by the transcript
    cer_review_max: 0.08,                   // ≤ → review (one word lost / repeated); above → retry_needed
    head_margin_sec: 0.4,                   // allowed before the first matched word …
    head_review_sec: 0.5,                   // … excess above the margin: > review → review
    head_retry_sec: 1.0,                    //                                 > retry → retry_needed
    tail_margin_sec: 0.4,                   // the same after the last matched word
    tail_review_sec: 0.5,
    tail_retry_sec: 1.0,
});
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
// AUTO_VOICE_REFERENCE.md (owner's decisions 06.12): an audio command that finds no
// reference makes one itself — a SERIES of at most AUTO_MAX_CANDIDATES candidates made
// one after another (В4: the 2nd only when the 1st is not approved); unit_key and
// candidate id `auto-<series>-<n>`; at most AUTO_SERIES_PER_DAY series per voice and
// description in AUTO_WINDOW_MS, then 409 auto_exhausted until a person acts (В8).
const AUTO_KEY_RE = /^auto-([1-9][0-9]{0,5})-([1-9])$/;
const AUTO_MAX_CANDIDATES = 2;
const AUTO_SERIES_PER_DAY = 2;
const AUTO_WINDOW_MS = 24 * 60 * 60 * 1000;
const AUTO_RESET_FILE = 'auto-reset.json';
/** skip reasons of the audio scenes of a voice (gen_command_skips, AUTO_VOICE_REFERENCE.md §5) */
const SKIP_AUTO_FAILED = 'skipped_voice_auto_failed';
const SKIP_REFERENCE_BROKEN = 'skipped_voice_reference_broken';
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

// ── transcript comparison (CER, since policy 2) ─────────────────────────
// The ONE comparison core of voice references: candidateVerdict (below) —
// designed candidates, the recheck of stored candidates and the future
// auto-reference — calls compareTranscript; nothing else decides whether a
// transcript matches.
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

// ── verdict (COMPARISON_POLICY_VERSION 3) ────────────────────────────────
// The idea of a three-level verdict and of measuring the sound left after the
// last recognised word comes from LocalText2Voice (MIT, transcript_similarity /
// audio_tail_review); the code here is our own. Differences: the metric stays
// CER (a weighted WER punishes «не громкая» / «негромкая» twice in Russian),
// and the sound BEFORE the first word is measured too.

const MAX_ALIGN_TOKENS = 300;
const VERDICT_RANK = Object.freeze({ retry_needed: 0, review: 1, approved: 2 });
// problems the verdict itself decides; everything else (format, too_short,
// too_long) comes from the caller and is kept as is
const VERDICT_PROBLEMS = Object.freeze(['transcript_mismatch', 'no_transcript', 'head_excess', 'tail_excess']);

function finiteOr(v, fallback) {
    const n = typeof v === 'number' ? v : Number(v);
    return Number.isFinite(n) ? n : fallback;
}
function round3(v) { return v === null ? null : Math.round(v * 1000) / 1000; }

/** Words of the node ([{w, start, end}]) → normalised tokens with times (a «где-то» gives two tokens of one word). */
function timedTokens(words) {
    const out = [];
    for (const w of Array.isArray(words) ? words : []) {
        if (!w || typeof w !== 'object') continue;
        const start = finiteOr(w.start, NaN);
        const end = finiteOr(w.end, NaN);
        if (!Number.isFinite(start) || !Number.isFinite(end) || end < start || start < 0) continue;
        for (const t of normaliseTranscript(w.w !== undefined ? w.w : w.word).split(' ')) {
            if (t) out.push({ t, start, end, word: String(w.w !== undefined ? w.w : w.word).trim() });
        }
        if (out.length >= MAX_ALIGN_TOKENS) break;
    }
    return out;
}

/** Same word for the alignment: equal, or one edit apart when both have ≥ 4 letters («фрохожие» = «прохожие»). */
function sameToken(a, b) {
    if (a === b) return true;
    if (a.length < 4 || b.length < 4 || Math.abs(a.length - b.length) > 1) return false;
    return editDistance([...a], [...b]) <= 1;
}

/** Indexes of recognised tokens that align to the expected text (LCS) — first and last, or null. */
function alignedRange(expectedTokens, recognised) {
    const e = expectedTokens.slice(0, MAX_ALIGN_TOKENS);
    const r = recognised;
    const n = e.length;
    const m = r.length;
    if (!n || !m) return null;
    const lcs = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
    for (let i = n - 1; i >= 0; i--) {
        for (let j = m - 1; j >= 0; j--) {
            lcs[i][j] = sameToken(e[i], r[j].t) ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
        }
    }
    if (!lcs[0][0]) return null;
    let first = null;
    let last = null;
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
        if (sameToken(e[i], r[j].t) && lcs[i][j] === lcs[i + 1][j + 1] + 1) {
            if (first === null) first = j;
            last = j;
            i++; j++;
        } else if (lcs[i][j + 1] >= lcs[i + 1][j]) j++;
        else i++;
    }
    return { first, last };
}

/** A transparent severity heuristic of an edge (0…100), not a probability. */
function edgeRisk(excess, review, retry) {
    if (excess <= review) return 30 * (review > 0 ? excess / review : 0);
    if (excess <= retry) return 30 + 40 * ((excess - review) / (retry - review));
    return Math.min(100, 70 + 30 * ((excess - retry) / retry));
}

function edgeStatus(rawSec, margin, review, retry, extra) {
    // timestamps are millisecond-precise: compare in ms so that 15 − 14.1 is 0.9, not 0.9000000000000004
    const raw = round3(rawSec);
    const excess = round3(Math.max(0, raw - margin));
    return {
        status: excess > retry ? 'retry_needed' : excess > review ? 'review' : 'ok',
        raw_sec: raw,
        excess_sec: excess,
        risk_percent: Math.round(edgeRisk(excess, review, retry) * 10) / 10,
        ...extra,
    };
}

/**
 * Sound before the first and after the last word of the expected text, from
 * Whisper word timestamps (the node's `words`). Words Whisper heard that are
 * not in the text (a stray «В» on the attack, a hallucination after the end)
 * count as sound outside the speech: the edge is measured to the first / last
 * ALIGNED word. Thresholds — the head_* / tail_* of the policy.
 * @returns {{head, tail}} each {status: ok|review|retry_needed|unavailable, raw_sec, excess_sec, risk_percent, word, at_sec, extra_words}
 */
function measureEdges(refText, words, durationSec, policy = VERDICT_POLICY) {
    const p = { ...VERDICT_POLICY, ...policy };
    const unavailable = { status: 'unavailable', raw_sec: null, excess_sec: null, risk_percent: null, word: null, at_sec: null, extra_words: [] };
    const duration = finiteOr(durationSec, NaN);
    const rec = timedTokens(words);
    const range = alignedRange(normaliseTranscript(refText).split(' ').filter(Boolean), rec);
    if (!range) return { head: { ...unavailable }, tail: { ...unavailable } };
    const words5 = (list) => [...new Set(list.map((x) => x.word))].slice(0, 5);
    const firstTok = rec[range.first];
    const lastTok = rec[range.last];
    const head = edgeStatus(Math.max(0, firstTok.start), p.head_margin_sec, p.head_review_sec, p.head_retry_sec,
        { word: firstTok.word, at_sec: round3(firstTok.start), extra_words: words5(rec.slice(0, range.first)) });
    const tail = Number.isFinite(duration) && duration > 0
        ? edgeStatus(Math.max(0, duration - Math.min(duration, lastTok.end)), p.tail_margin_sec, p.tail_review_sec, p.tail_retry_sec,
            { word: lastTok.word, at_sec: round3(lastTok.end), extra_words: words5(rec.slice(range.last + 1)) })
        : { ...unavailable };
    return { head, tail };
}

/**
 * THE verdict of a voice-reference candidate (policy 3) — one function for the
 * acceptance of a designed candidate, the recheck of stored ones and the
 * auto-reference; it knows nothing of where the candidate came from.
 *
 *   input:  {refText, asrTranscript, words, durationSec, problems}
 *           problems — the caller's own (format, too_short, too_long): any → retry_needed
 *   policy: thresholds (VERDICT_POLICY by default, any subset overrides)
 *
 * verdict:  approved     — CER ≤ cer_approved_max, both edges ok, no problems
 *           review       — CER ≤ cer_review_max, an edge in review, or no timestamps: a person listens
 *           retry_needed — any problem: transcript_mismatch (CER above cer_review_max), no_transcript,
 *                          head_excess / tail_excess (edge above *_retry_sec), format, too_short, too_long
 * warnings (review reasons): transcript_review | head_review | tail_review | timing_unavailable
 * score: 100·(1 − CER) − 0.35·max edge risk — for picking the best of several candidates.
 */
function candidateVerdict({ refText, asrTranscript, words, durationSec, problems = [] } = {}, policy = {}) {
    const p = { ...VERDICT_POLICY, ...(policy || {}) };
    const out = (Array.isArray(problems) ? problems : []).filter((x) => !VERDICT_PROBLEMS.includes(x));
    const warnings = [];
    const hasTranscript = typeof asrTranscript === 'string';
    const cmp = compareTranscript(refText, asrTranscript, { maxCer: p.cer_approved_max });
    let transcript;
    if (!hasTranscript) {
        out.push('no_transcript');
        transcript = 'retry_needed';
    } else if (cmp.passed) {
        transcript = 'approved';
    } else if (cmp.cer !== null && cmp.actual_normalised.length > 0 && cmp.cer <= p.cer_review_max) {
        transcript = 'review';
        warnings.push('transcript_review');
    } else {
        out.push('transcript_mismatch');
        transcript = 'retry_needed';
    }
    const edges = measureEdges(refText, words, durationSec, p);
    if (transcript !== 'retry_needed') {
        for (const [key, e] of [['head', edges.head], ['tail', edges.tail]]) {
            if (e.status === 'retry_needed') out.push(`${key}_excess`);
            else if (e.status === 'review') warnings.push(`${key}_review`);
        }
        if (edges.head.status === 'unavailable' || edges.tail.status === 'unavailable') warnings.push('timing_unavailable');
    }
    const risk = Math.max(edges.head.risk_percent || 0, edges.tail.risk_percent || 0);
    const cer = cmp.cer === null ? 1 : Math.min(1, cmp.cer);
    return {
        verdict: out.length ? 'retry_needed' : warnings.length ? 'review' : 'approved',
        problems: out,
        warnings,
        transcript: { status: transcript, cer: cmp.cer, approved_max: p.cer_approved_max, review_max: p.cer_review_max },
        head: edges.head,
        tail: edges.tail,
        score: Math.round((100 * (1 - cer) - 0.35 * risk) * 100) / 100,
        policy: p,
        policy_version: COMPARISON_POLICY_VERSION,
    };
}

/** Is verdict a better than b? Rank (approved > review > retry_needed), then score. */
function verdictIsBetter(a, b) {
    if (!b) return !!a;
    if (!a) return false;
    const ra = VERDICT_RANK[a.verdict] ?? 0;
    const rb = VERDICT_RANK[b.verdict] ?? 0;
    return ra !== rb ? ra > rb : finiteOr(a.score, -Infinity) > finiteOr(b.score, -Infinity);
}

/**
 * Apply the verdict to the metadata of a designed candidate (mutates and
 * returns `meta`). verification stays the compatibility field of policy ≤ 2:
 * approved | review → 'passed' (may be pinned; review is shown with a yellow
 * «проверьте: …»), retry_needed → 'failed'. Format / duration problems are kept.
 */
function applyVerdict(meta, policy = {}) {
    const v = candidateVerdict({
        refText: meta.ref_text,
        asrTranscript: meta.asr_transcript,
        words: meta.words,
        durationSec: meta.duration_sec,
        problems: meta.verification_problems,
    }, policy);
    meta.transcript_match = v.transcript.status === 'approved';
    meta.transcript_cer = v.transcript.cer;
    meta.transcript_cer_max = v.transcript.approved_max;
    meta.transcript_cer_review_max = v.transcript.review_max;
    meta.head_check = v.head;
    meta.tail_check = v.tail;
    meta.verdict = v.verdict;
    meta.verdict_warnings = v.warnings;
    meta.verdict_score = v.score;
    meta.verdict_policy = v.policy;
    meta.comparison_policy_version = v.policy_version;
    meta.verification = v.verdict === 'retry_needed' ? 'failed' : 'passed';
    meta.verification_problems = v.problems;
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
     * ok | missing_voice | missing | malformed | stale | unlocked | not_verified | file_missing | sha_mismatch
     *
     * stale (IMAGE_REFERENCES.md §7.1) — made from another description than the hero has now:
     * not used, whoever pinned it; an uploaded sample never is. It goes before the checks of
     * the file: a stale reference is replaced anyway, its file does not matter.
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
        const dir = paths.buildDir(buildIdOf(loadedBook));
        if (voicePort.voiceReferenceFreshness(v, { buildDir: dir }).state === 'stale') return { status: 'stale', reference: r };
        if (!r.locked) return { status: 'unlocked', reference: r };
        // designed → the automatic check passed; uploaded → passed or confirmed
        // by a person ('user'). One rule, owned by the port (В1).
        if (!voicePort.isReferenceVerified(r)) return { status: 'not_verified', reference: r };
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
     * gets the verdict again from its stored ref_text, asr_transcript, words and
     * duration_sec, and its metadata is rewritten (verdict, verification,
     * problems, transcript_cer, head_check / tail_check …,
     * rechecked_from_policy_version). Anything else is returned as is.
     */
    function recheckCandidate(buildId, voiceId, c) {
        if (!c || c.status !== 'ready' || c.source !== 'designed') return c;
        if ((Number(c.comparison_policy_version) || 0) >= COMPARISON_POLICY_VERSION) return c;
        const before = c.verification;
        const next = applyVerdict({ ...c, rechecked_from_policy_version: Number(c.comparison_policy_version) || null, rechecked_at: new Date().toISOString() });
        writeCandidate(buildId, voiceId, next);
        log(`[VOICE-REF] ${c.book_id || buildId}/${voiceId}/${c.candidate_id}: recheck policy ${next.rechecked_from_policy_version} → ${next.comparison_policy_version}: ${before} → ${next.verification} (${next.verdict}${next.verdict_warnings.length ? ': ' + next.verdict_warnings.join(',') : ''}) cer=${next.transcript_cer} head=${next.head_check.raw_sec} tail=${next.tail_check.raw_sec}`);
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
                // the description at this moment: a later edit → warning reference_passport_changed (never stale)
                source_sha256: voicePort.voiceSourceSha256(voicePort.getCharacterVoice(loadedBook, id) || { id }),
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
     * stored bytes, the verdict (designed: CER + head / tail, policy 3), metadata JSON.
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
            applyVerdict(out);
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
        log(`[VOICE-REF] ${job.book_id}/${voiceId}/${candId}: ${out.verification}${pr.length ? ' (' + pr.join(',') + ')' : ''}${out.verdict ? ' ' + out.verdict + (out.verdict_warnings.length ? '[' + out.verdict_warnings.join(',') + ']' : '') : ''}${typeof out.transcript_cer === 'number' ? ' cer=' + out.transcript_cer : ''}${out.tail_check && out.tail_check.raw_sec !== null ? ' head=' + out.head_check.raw_sec + 's tail=' + out.tail_check.raw_sec + 's' : ''} ${out.duration_sec}s sha=${out.sha256.slice(0, 12)}`);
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
    function selectCandidate(loadedBook, voiceId, candId, { refText, override = false, origin = null } = {}) {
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
        // the text it was made from, NOT the current one: an old candidate pinned after an edit
        // of the voice stays stale (IMAGE_REFERENCES.md §7.1). Unknown — the current text.
        if (typeof c.source_sha256 === 'string') reference.source_timbre_sha256 = c.source_sha256;
        else if (typeof c.description === 'string' && c.description.trim()) reference.source_timbre_sha256 = voicePort.timbreSha256(c.description);
        else reference.source_timbre_sha256 = voicePort.voiceSourceSha256(voicePort.getCharacterVoice(loadedBook, voiceId) || { id: voiceId });
        // AUTO_VOICE_REFERENCE.md: pinned by the backend itself, with the verdict of its check
        if (origin === 'auto') {
            reference.origin = 'auto';
            if (c.verdict === 'approved' || c.verdict === 'review') reference.verdict = c.verdict;
        }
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

    // ── auto reference (AUTO_VOICE_REFERENCE.md) ─────────────────────────
    /** sha256 (16 hex) of the text VoiceDesign gets for this voice: a new text = a new series (В1) */
    function descriptionHash(v) {
        return sha256(Buffer.from(voicePort.voiceDesignDescription(v) || '', 'utf8')).slice(0, 16);
    }

    /**
     * What an audio command does about one voice:
     *   ok     — a usable reference (made from the current description, or uploaded by a person)
     *   auto   — no reference, or a stale one (IMAGE_REFERENCES.md §7.1; В1 — since 2026-12-12 also
     *            one generated and pinned by a person): make one
     *   broken — a pinned reference that cannot be used (file_missing, sha_mismatch, malformed,
     *            unlocked, not_verified, missing_voice): 409, the card offers «Создать заново» (В6)
     */
    function classifyVoice(loadedBook, voiceId) {
        const st = referenceStatus(loadedBook, voiceId);
        if (st.status === 'missing' || st.status === 'stale') return { kind: 'auto', status: st.status };
        if (st.status !== 'ok') return { kind: 'broken', status: st.status };
        return { kind: 'ok', status: 'ok' };
    }

    function readAutoReset(buildId, voiceId) {
        try {
            const j = JSON.parse(fs.readFileSync(joinInside(paths.voiceDir(buildId, voiceId), AUTO_RESET_FILE), 'utf8'));
            const t = Date.parse(j && j.reset_at);
            return Number.isFinite(t) ? t : 0;
        } catch (_) { return 0; }
    }

    /**
     * «Создать заново» (В6) / the manual action after auto_exhausted (В8): a broken
     * pinned reference is unpinned by the caller; here the series counter of the voice
     * starts over (earlier auto series are not counted). The candidates stay on disk.
     */
    function resetAuto(loadedBook, voiceId) {
        const buildId = buildIdOf(loadedBook);
        const dir = paths.voiceDir(buildId, assertSafeId(voiceId, 'character_id'));
        fs.mkdirSync(dir, { recursive: true });
        const at = new Date().toISOString();
        const p = joinInside(dir, AUTO_RESET_FILE);
        const tmp = `${p}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify({ reset_at: at }, null, 2));
        fs.renameSync(tmp, p);
        return at;
    }

    /**
     * The auto series of a voice, from gen_jobs (the truth of what ran) on the caller's
     * transaction. A series counts when its description is the current one and it started
     * after the last reset; a cancelled candidate is not a result (it is made again).
     * @returns {Promise<{live:string|null, next:{series:number,n:number}|null, exhausted:boolean,
     *          series_in_window:number, new_series:number}>}
     *   live      — unit_key of a live auto job of the voice (the command joins it)
     *   next      — the candidate the current series still has to make (continuation)
     *   exhausted — the current series made all its candidates and none was pinned
     */
    async function autoState(db, loadedBook, bookId, voiceId) {
        const buildId = buildIdOf(loadedBook);
        const v = voicePort.getCharacterVoice(loadedBook, voiceId);
        const desc = descriptionHash(v);
        const resetAt = readAutoReset(buildId, voiceId);
        const rows = (await db.query(
            `SELECT DISTINCT ON (unit_key) unit_key, status, created_at, input->'auto' AS auto
             FROM gen_jobs
             WHERE book_id = $1 AND chapter_id = $2 AND scene_id = $3 AND kind = 'voice_reference' AND unit_key LIKE 'auto-%'
             ORDER BY unit_key, created_at DESC`, [bookId, VOICES_CHAPTER, voiceId])).rows;
        let maxSeries = 0;
        for (const id of (() => { try { return fs.readdirSync(paths.voiceDir(buildId, voiceId)); } catch (_) { return []; } })()) {
            const m = AUTO_KEY_RE.exec(id.replace(/\.(json|wav)$/, ''));
            if (m) maxSeries = Math.max(maxSeries, Number(m[1]));
        }
        const live = rows.find((r) => r.status === 'queued' || r.status === 'running');
        const series = new Map();          // series → {first: ms, n: {1: status, 2: status}}
        for (const r of rows) {
            const m = AUTO_KEY_RE.exec(r.unit_key);
            if (!m) continue;
            const sNo = Number(m[1]);
            maxSeries = Math.max(maxSeries, sNo);
            const created = new Date(r.created_at).getTime();
            if (!r.auto || r.auto.description_hash !== desc || created <= resetAt) continue;
            if (!series.has(sNo)) series.set(sNo, { first: created, n: {} });
            const e = series.get(sNo);
            e.first = Math.min(e.first, created);
            e.n[Number(m[2])] = r.status;
        }
        const out = { live: live ? live.unit_key : null, next: null, exhausted: false, series_in_window: 0, new_series: maxSeries + 1 };
        const now = Date.now();
        for (const e of series.values()) if (now - e.first < AUTO_WINDOW_MS) out.series_in_window += 1;
        if (out.live || !series.size) return out;
        const cur = Math.max(...series.keys());
        const finished = (st) => st === 'done' || st === 'failed';
        for (let n = 1; n <= AUTO_MAX_CANDIDATES; n += 1) {
            if (!finished(series.get(cur).n[n])) { out.next = { series: cur, n }; return out; }
        }
        out.exhausted = true;
        return out;
    }

    /**
     * The unit of one auto candidate (`auto-<series>-<n>`) and its 'pending' metadata.
     * A candidate already made (status ready) is never made again under its id: null.
     */
    function planAutoCandidate(loadedBook, bookId, voiceId, { series, n }, provider) {
        const buildId = buildIdOf(loadedBook);
        assertSafeId(voiceId, 'character_id');
        const candId = `auto-${series}-${n}`;
        const prev = readCandidate(buildId, voiceId, candId);
        if (prev && prev.status === 'ready') return null;
        const v = voicePort.getCharacterVoice(loadedBook, voiceId);
        if (!v) throw new VoiceReferenceError('voice_not_found', 404, `voice ${voiceId} not found`);
        const description = voicePort.voiceDesignDescription(v);
        if (!description) throw new VoiceReferenceError('voice_description_empty', 409, `voice ${voiceId}: timbre is empty — describe the voice first`, { character_ids: [voiceId] });
        const phrase = phraseForVoice(loadedBook, voiceId);
        const seed = crypto.randomBytes(6).readUIntBE(0, 6);
        const auto = { series, n, description_hash: descriptionHash(v) };
        const wf = provider.assembleVoiceReferenceWorkflow({
            description, phrase: phrase.text, language: phrase.language, seed, filenamePrefix: `voices/${voiceId}/${candId}`,
        });
        writeCandidate(buildId, voiceId, {
            candidate_id: candId, character_id: voiceId, book_id: bookId, source: 'designed', status: 'pending',
            origin: 'auto', auto,
            created_at: new Date().toISOString(),
            description, description_kind: voiceId === voicePort.NARRATOR_ID ? 'timbre+manner' : 'timbre',
            model: DESIGN_MODEL, seed,
            language: phrase.language, phrase_id: phrase.id, phrase_version: phrase.version, ref_text: phrase.text,
            comparison_policy_version: COMPARISON_POLICY_VERSION,
        });
        return unit(buildId, voiceId, candId, wf, provider.WORKFLOW_NAMES.voiceReference, { mode: 'auto', auto });
    }

    /**
     * After an auto candidate is placed (its verdict is in the metadata): the candidate to
     * pin, or null. The 1st is pinned only when approved; after the last one of the series
     * the best of its ready candidates (verdictIsBetter) is pinned when approved or review
     * (В5: review is pinned with the badge «прослушайте»); retry_needed is never pinned.
     */
    function autoPinChoice(buildId, voiceId, candId) {
        const m = AUTO_KEY_RE.exec(candId);
        if (!m) return null;
        const me = readCandidate(buildId, voiceId, candId);
        if (!me || me.status !== 'ready') return null;
        if (me.verdict === 'approved') return me;
        if (Number(m[2]) < AUTO_MAX_CANDIDATES) return null;
        let best = null;
        for (let n = 1; n <= AUTO_MAX_CANDIDATES; n += 1) {
            const c = readCandidate(buildId, voiceId, `auto-${m[1]}-${n}`);
            if (!c || c.status !== 'ready' || (c.verdict !== 'approved' && c.verdict !== 'review')) continue;
            if (verdictIsBetter({ verdict: c.verdict, score: c.verdict_score }, best && { verdict: best.verdict, score: best.verdict_score })) best = c;
        }
        return best;
    }

    /**
     * Pin an auto candidate through the hero store (point write of the hero, like the
     * pin route). A usable reference pinned by a person in the meantime wins: nothing is
     * written; a stale one is replaced (its file stays among the candidates).
     * @returns {{pinned:boolean, reason?:string, reference?:object}}
     */
    function pinAuto(loadedBook, heroStore, voiceId, candId) {
        let out = { pinned: false, reason: 'hero_not_found' };
        heroStore.update(voiceId, (hero) => {
            const cur = hero.voice && hero.voice.reference;
            const one = { manifest: loadedBook.manifest, book: loadedBook.book, heroes: [hero] };
            if (cur && cur.origin !== 'auto' && referenceStatus(one, voiceId).status !== 'stale') { out = { pinned: false, reason: 'pinned_by_person' }; return hero; }
            selectCandidate(one, voiceId, candId, { origin: 'auto' });
            out = { pinned: true, reference: hero.voice.reference };
            return hero;
        });
        return out;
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
        classifyVoice,
        autoState,
        planAutoCandidate,
        autoPinChoice,
        pinAuto,
        resetAuto,
        descriptionHash,
        VOICES_CHAPTER,
        SKIP_AUTO_FAILED,
        SKIP_REFERENCE_BROKEN,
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
    candidateVerdict,
    measureEdges,
    verdictIsBetter,
    applyVerdict,
    VERDICT_POLICY,
    OVERRIDABLE_PROBLEMS,
    TRANSCRIPT_CER_MAX,
    parseWavMeta,
    canonicalWav,
    phraseForVoice,
    qwenLanguage,
    inputNameFor,
    createPaths,
    AUTO_KEY_RE,
    AUTO_MAX_CANDIDATES,
    AUTO_SERIES_PER_DAY,
    AUTO_WINDOW_MS,
    SKIP_AUTO_FAILED,
    SKIP_REFERENCE_BROKEN,
    sha256,
    COMPARISON_POLICY_VERSION,
    DEFAULT_CANDIDATES,
    MIN_DURATION_SEC,
    MAX_DURATION_SEC,
    VOICES_CHAPTER,
    CLONE_MODEL,
};
