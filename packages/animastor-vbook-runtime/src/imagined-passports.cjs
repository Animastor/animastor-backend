// ======================================================
// imagined-passports — the deterministic half of «imagined passports»
// ======================================================
// A significant hero whose appearance the text never describes gets a
// passport imagined from the book's epoch / country / style and the hero's
// role and traits (owner's decision 27.11: an imagined hero is better than a
// missing one). The LLM half (whole-text lookup, scout lookup, imagining) is
// @animastor/ai-analysis; this module holds everything that must be the same
// every time — no I/O, no model, inputs are not mutated:
//
//   • mention counting: name + aliases, Snowball stems (stemmer.cjs), whole
//     words, adjacent matches = one mention;
//   • dialogue lines: dash / quote paragraphs whose attribution names the hero;
//   • the «not an extra» threshold and the per-window limit;
//   • the scout range (window → end of chapter + next chapter, ≤ SCOUT_MAX_CHARS)
//     and the ±EXCERPT_RADIUS excerpts the model sees instead of the book;
//   • quote verification (a «found» appearance must quote the text);
//   • passport provenance entries and the cache kept in book.json.
//
// VBOOK_FORMAT_V4 §4 (passport.provenance), §4b (imagined passports).

'use strict';

const crypto = require('crypto');
const { tokenize } = require('./stemmer.cjs');
const { isGenericCharacter, isPlaceholderCharacter, normalizeForMatch } = require('./character-identity');
const { sanitizeVideoTokens } = require('./lazy-book/appearance');

// ── constants (owner's task 27.11; values chosen in stage 1) ─────────────
const SHORT_TEXT_CHARS = 40000;      // whole source ≤ this → one whole-text pass per book
const SCOUT_MAX_CHARS = 25000;       // scout range cap (window start → next chapter end)
const EXCERPT_RADIUS = 300;          // ± characters around a mention
const MAX_EXCERPT_CHARS = 3 * EXCERPT_RADIUS; // a merged excerpt never grows past this
const MAX_EXCERPTS_PER_HERO = 6;     // excerpts the scout model sees per hero (≤ ~4 200 chars)
const SCOUT_CALL_MAX_CHARS = 16000;  // excerpts per scout call; more heroes → another call
const MAX_NEW_IMAGINED_PER_WINDOW = 4; // new imagined heroes per window
const MIN_MENTIONS = 3;              // «not an extra»: mentions in the viewed text …
const MIN_DIALOGUE_LINES = 2;        // … or dialogue lines
const SIGNIFICANT_ROLES = Object.freeze(['protagonist', 'antagonist', 'supporting']);
const CACHE_VERSION = 1;

const PROVENANCE_ORIGINS = Object.freeze(['text', 'imagined', 'web', 'user']);
const PROVENANCE_BASIS = Object.freeze(['explicit', 'inferred']);
const PROVENANCE_FIELDS = Object.freeze(['appearance', 'clothes', 'video_tokens']);

const sha256 = (s) => crypto.createHash('sha256').update(String(s), 'utf8').digest('hex');
const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const text = (v) => (typeof v === 'string' ? v.trim() : '');

// ── name matching ────────────────────────────────────────────────────────

// Words that never identify a person on their own (titles, connectors).
const NON_DISTINCTIVE = new Set([
    'и', 'в', 'во', 'на', 'с', 'со', 'у', 'из', 'к', 'по', 'за', 'от', 'о', 'об',
    'господин', 'госпожа', 'гражданин', 'гражданка', 'товарищ', 'мистер', 'миссис', 'мисс', 'сэр',
    'the', 'of', 'a', 'an', 'and', 'mr', 'mrs', 'ms', 'miss', 'sir', 'lady', 'lord', 'dr', 'de', 'von', 'van',
]);
// A nominative name followed by one of these is the same name inflected
// («Коровьев» → «Коровьева»). Surname-forming -ов/-ев/-ин are NOT here:
// «Иван» must not match «Иванов».
const RU_CASE_SUFFIXES = new Set(['а', 'я', 'у', 'ю', 'ом', 'ем', 'ём', 'ой', 'ей', 'ою', 'ею', 'ую', 'е', 'и', 'ы',
    'ым', 'им', 'ам', 'ям', 'ах', 'ях']);
const LATIN_SUFFIXES = new Set(["'s", '’s', "'", '’', 's']);

/**
 * Does a word of the text name this word of a name? Surface forms first (the
 * Snowball stems of names are uneven: «Иван» → «ива», «Иванов» → «иван»):
 *   1. the same word;
 *   2. the name + a case ending («Коровьев» → «Коровьева»);
 *   3. the name without its final vowel / й / ь + a case ending
 *      («Маргарита» → «Маргарите», «Василий» → «Василия»);
 *   4. equal Snowball stems (adjective-like names: «Римский» / «Римского»),
 *      stems of 4+ letters only.
 */
function tokenMatches(token, nameTok) {
    if (nameTok.capitalized && !token.capitalized) return false;
    const wordLower = token.word.toLowerCase().replace(/ё/g, 'е');
    const nameLower = nameTok.word.toLowerCase().replace(/ё/g, 'е');
    if (wordLower === nameLower) return true;
    const suffixes = /[Ѐ-ӿ]/.test(nameLower) ? RU_CASE_SUFFIXES : LATIN_SUFFIXES;
    if (wordLower.startsWith(nameLower) && suffixes.has(wordLower.slice(nameLower.length))) return true;
    if (/[аяоейьиыу]$/.test(nameLower) && nameLower.length >= 4) {
        const root = nameLower.slice(0, -1);
        if (wordLower.startsWith(root) && RU_CASE_SUFFIXES.has(wordLower.slice(root.length))) return true;
    }
    return token.stem.length >= 4 && token.stem === nameTok.stem;
}

/**
 * Ways the text may name a candidate: phrases (name, aliases) and single
 * distinctive words (capitalized parts of the name / aliases, ≥ 3 letters).
 */
function nameVariants(candidate) {
    const spellings = [candidate && candidate.name, ...(Array.isArray(candidate && candidate.aliases) ? candidate.aliases : [])]
        .map(text).filter(Boolean);
    const phrases = [];
    const singles = [];
    const seenSingle = new Set();
    const seenPhrase = new Set();
    for (const spelling of spellings) {
        const toks = tokenize(spelling);
        if (toks.length === 0) continue;
        const key = toks.map((t) => t.word.toLowerCase()).join(' ');
        if (toks.length > 1 && !seenPhrase.has(key)) { seenPhrase.add(key); phrases.push(toks); }
        for (const t of toks) {
            const lower = t.word.toLowerCase();
            if (NON_DISTINCTIVE.has(lower) || [...lower].length < 3) continue;
            // a lower-case single word («редактор») is a role, not a name — only
            // the whole alias phrase counts for it
            if (!t.capitalized && toks.length > 1) continue;
            if (seenSingle.has(lower)) continue;
            seenSingle.add(lower);
            singles.push(t);
        }
    }
    return { phrases, singles };
}

/**
 * Word indexes of `tokens` that name the candidate.
 * @returns {Set<number>}
 */
function matchedIndexes(tokens, variants) {
    const hit = new Set();
    for (let i = 0; i < tokens.length; i++) {
        if (variants.singles.some((nt) => tokenMatches(tokens[i], nt))) hit.add(i);
    }
    for (const phrase of variants.phrases) {
        for (let i = 0; i + phrase.length <= tokens.length; i++) {
            let ok = true;
            for (let j = 0; j < phrase.length && ok; j++) ok = tokenMatches(tokens[i + j], phrase[j]);
            if (ok) for (let j = 0; j < phrase.length; j++) hit.add(i + j);
        }
    }
    return hit;
}

/**
 * Mentions of a candidate in a text: maximal runs of adjacent matched words
 * («Михаил Александрович Берлиоз» is one mention).
 * @returns {{ start: number, end: number }[]}  character offsets in `source`
 */
function findMentions(source, candidate, options = {}) {
    const tokens = options.tokens || tokenize(source);
    const variants = options.variants || nameVariants(candidate);
    if (variants.singles.length === 0 && variants.phrases.length === 0) return [];
    const hit = [...matchedIndexes(tokens, variants)].sort((a, b) => a - b);
    const out = [];
    for (let k = 0; k < hit.length; k++) {
        const startIdx = hit[k];
        let endIdx = startIdx;
        while (k + 1 < hit.length && hit[k + 1] === endIdx + 1) { endIdx = hit[++k]; }
        out.push({ start: tokens[startIdx].start, end: tokens[endIdx].end });
    }
    const base = options.offset || 0;
    return base ? out.map((m) => ({ start: m.start + base, end: m.end + base })) : out;
}

/** Does a fragment name the candidate? */
function names(fragment, variants) {
    return matchedIndexes(tokenize(fragment), variants).size > 0;
}

/**
 * Dialogue lines attributed to the candidate: a paragraph that starts with a
 * dash or a quote and whose attribution (the text outside the speech) names
 * the candidate, or that follows a narrative paragraph ending with «:» that
 * names them.
 */
function countDialogueLines(source, candidate, options = {}) {
    const variants = options.variants || nameVariants(candidate);
    if (variants.singles.length === 0 && variants.phrases.length === 0) return 0;
    const paragraphs = String(source || '').split(/\n+/).map((p) => p.trim()).filter(Boolean);
    let lines = 0;
    let prevNarrative = '';
    for (const p of paragraphs) {
        const dashStyle = /^[—–―-]/.test(p);
        const quoteStyle = /^[«“"„]/.test(p);
        if (!dashStyle && !quoteStyle) { prevNarrative = p; continue; }
        let attribution = '';
        if (dashStyle) {
            const segments = p.replace(/^[-]\s*/, '— ').split(/[—–―]/);
            attribution = segments.filter((_, i) => i >= 2 && i % 2 === 0).join(' ');
        } else {
            attribution = p.replace(/«[^»]*»|“[^”]*”|„[^“”]*[“”]|"[^"]*"/g, ' ');
        }
        const introduced = /:\s*$/.test(prevNarrative) && names(prevNarrative, variants);
        if (introduced || (attribution.trim() && names(attribution, variants))) lines++;
        prevNarrative = '';
    }
    return lines;
}

/** Whitespace-insensitive search of a quote; offset in `source` or -1. */
function locateQuote(source, quote, range) {
    const q = text(quote);
    if (q.length < 3) return -1;
    const src = String(source || '');
    const from = range ? Math.max(0, range.start) : 0;
    const to = range ? Math.min(src.length, range.end) : src.length;
    const hay = src.slice(from, to);
    const direct = hay.indexOf(q);
    if (direct >= 0) return from + direct;
    // collapse whitespace / unify quotes and dashes on both sides; map back
    const norm = (s) => s.replace(/[«»“”„"]/g, '"').replace(/[—–―]/g, '-').replace(/ё/g, 'е').replace(/Ё/g, 'Е');
    const words = norm(q).split(/\s+/).filter(Boolean).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    if (words.length === 0) return -1;
    const re = new RegExp(words.join('\\s+'), 'i');
    const m = norm(hay).match(re);
    return m ? from + m.index : -1;
}

// ── threshold ────────────────────────────────────────────────────────────

function isSignificantRole(role) {
    return SIGNIFICANT_ROLES.includes(text(role).toLowerCase());
}

/** Dialogue lines the model quoted that really are in the viewed text. */
function verifiedEvidenceLines(candidate, viewed) {
    const evidence = Array.isArray(candidate && candidate.evidence) ? candidate.evidence : [];
    const seen = new Set();
    let n = 0;
    for (const e of evidence) {
        const quote = isPlainObject(e) ? text(e.quote) : text(e);
        const kind = isPlainObject(e) ? text(e.kind).toLowerCase() : '';
        if (kind !== 'line' || !quote || seen.has(quote)) continue;
        seen.add(quote);
        if (locateQuote(viewed, quote) >= 0) n++;
    }
    return n;
}

/**
 * Counts and the verdict for one candidate.
 * @param {object} candidate  { id, name, aliases?, role?, evidence? }
 * @param {string} viewed     the text the host looked at (window + scout range, or the whole short text)
 * @returns {{ mentions: number, lines: number, significant: boolean, reason: string }}
 */
function assessCandidate(candidate, viewed, options = {}) {
    if (!candidate || (!text(candidate.id) && !text(candidate.name))) {
        return { mentions: 0, lines: 0, significant: false, reason: 'no_name' };
    }
    if (isPlaceholderCharacter(candidate)) return { mentions: 0, lines: 0, significant: false, reason: 'placeholder' };
    if (isGenericCharacter(candidate)) return { mentions: 0, lines: 0, significant: false, reason: 'generic' };
    const variants = nameVariants(candidate);
    const tokens = options.tokens || tokenize(viewed);
    const mentions = findMentions(viewed, candidate, { tokens, variants }).length;
    const lines = Math.max(countDialogueLines(viewed, candidate, { variants }), verifiedEvidenceLines(candidate, viewed));
    const byRole = isSignificantRole(candidate.role);
    const significant = byRole || mentions >= MIN_MENTIONS || lines >= MIN_DIALOGUE_LINES;
    const reason = byRole ? 'role' : mentions >= MIN_MENTIONS ? 'mentions' : lines >= MIN_DIALOGUE_LINES ? 'lines' : 'extra';
    return { mentions, lines, significant, reason };
}

const ROLE_RANK = { protagonist: 0, antagonist: 1, supporting: 2 };
const roleRank = (role) => (Object.prototype.hasOwnProperty.call(ROLE_RANK, text(role).toLowerCase()) ? ROLE_RANK[text(role).toLowerCase()] : 3);

/**
 * Threshold + per-window limit.
 * @returns {{ selected: object[], dropped: object[], deferred: object[] }}
 *   selected — { candidate, stats } in priority order (role, then mentions + lines);
 *   dropped  — { id, name, reason, stats } (extras, generic, placeholder);
 *   deferred — significant, but over the limit of this window.
 */
function selectCandidates(candidates, viewed, options = {}) {
    const limit = Number.isInteger(options.limit) ? options.limit : MAX_NEW_IMAGINED_PER_WINDOW;
    const tokens = tokenize(viewed);
    const significant = [];
    const dropped = [];
    for (const candidate of Array.isArray(candidates) ? candidates : []) {
        const stats = assessCandidate(candidate, viewed, { tokens });
        if (stats.significant) significant.push({ candidate, stats });
        else dropped.push({ id: candidate && candidate.id, name: candidate && candidate.name, reason: stats.reason, stats });
    }
    significant.sort((x, y) => roleRank(x.candidate.role) - roleRank(y.candidate.role)
        || (y.stats.mentions + y.stats.lines) - (x.stats.mentions + x.stats.lines));
    return {
        selected: significant.slice(0, Math.max(0, limit)),
        dropped,
        deferred: significant.slice(Math.max(0, limit)).map((s) => ({ id: s.candidate.id, name: s.candidate.name, reason: 'window_limit', stats: s.stats })),
    };
}

// ── ranges and excerpts ──────────────────────────────────────────────────

/** Index of the chapter segment that contains `offset` (-1 when none). */
function chapterIndexAt(chapterMap, offset, sourceLength) {
    const segs = Array.isArray(chapterMap) ? chapterMap : [];
    for (let i = 0; i < segs.length; i++) {
        const s = segs[i].startOffset || 0;
        const e = segs[i].endOffset || sourceLength;
        if (offset >= s && offset < e) return i;
    }
    return -1;
}

/**
 * Scout range of one window: from the window start to the end of the current
 * chapter plus the next chapter, at most SCOUT_MAX_CHARS.
 * @returns {{ start: number, end: number }}
 */
function scoutRange(sourceLength, chapterMap, windowStart, options = {}) {
    const maxChars = options.maxChars || SCOUT_MAX_CHARS;
    const start = Math.max(0, Math.min(sourceLength, windowStart || 0));
    const segs = Array.isArray(chapterMap) ? chapterMap : [];
    let idx = Number.isInteger(options.chapterIndex) && segs[options.chapterIndex] ? options.chapterIndex : chapterIndexAt(segs, start, sourceLength);
    let end = sourceLength;
    if (idx >= 0) {
        const next = segs[idx + 1];
        end = next ? (next.endOffset || sourceLength) : (segs[idx].endOffset || sourceLength);
    }
    end = Math.min(end, start + maxChars, sourceLength);
    if (Number.isFinite(options.windowEnd)) end = Math.max(end, Math.min(sourceLength, options.windowEnd));
    return { start, end: Math.max(start, end) };
}

/**
 * ±radius excerpts around the mentions, overlapping ones merged (a merged
 * excerpt stays ≤ MAX_EXCERPT_CHARS), at most `max`. Excerpts outside
 * `options.seen` (the window the extraction model has already read) come
 * first, each group in reading order; the result is in reading order.
 * @returns {{ start: number, end: number, text: string }[]}
 */
function collectExcerpts(source, mentions, options = {}) {
    const radius = options.radius || EXCERPT_RADIUS;
    const max = options.max || MAX_EXCERPTS_PER_HERO;
    const maxChars = options.maxChars || MAX_EXCERPT_CHARS;
    const src = String(source || '');
    const lo = options.range ? options.range.start : 0;
    const hi = options.range ? options.range.end : src.length;
    const spans = [...(mentions || [])].sort((a, b) => a.start - b.start)
        .map((m) => ({ start: Math.max(lo, m.start - radius), end: Math.min(hi, m.end + radius), mentionEnd: m.end }));
    const merged = [];
    for (const s of spans) {
        const last = merged[merged.length - 1];
        if (last && s.start <= last.end) {
            if (Math.max(last.end, s.end) - last.start <= maxChars) last.end = Math.max(last.end, s.end);
            // the excerpt is full: the mention goes into a new one starting where it ends
            else if (s.mentionEnd > last.end) merged.push({ start: last.end, end: s.end });
        } else {
            merged.push({ start: s.start, end: s.end });
        }
    }
    const seen = options.seen;
    const inSeen = (s) => !!seen && s.start >= seen.start && s.end <= seen.end;
    const picked = [...merged.filter((s) => !inSeen(s)), ...merged.filter(inSeen)].slice(0, max)
        .sort((a, b) => a.start - b.start);
    return picked.map((s) => ({ ...s, text: src.slice(s.start, s.end) }));
}

// ── provenance ───────────────────────────────────────────────────────────

/**
 * One provenance entry, sanitized (unknown values dropped, quote ≤ 1000).
 * @returns {object|null}
 */
function provenanceEntry(raw) {
    if (!isPlainObject(raw) || !PROVENANCE_ORIGINS.includes(raw.origin)) return null;
    const out = { origin: raw.origin };
    if (PROVENANCE_BASIS.includes(raw.basis)) out.basis = raw.basis;
    const quote = text(raw.quote);
    if (quote) out.quote = [...quote].slice(0, 1000).join('');
    for (const key of ['chapter_id', 'scene_id', 'unit_id']) {
        if (text(raw[key])) out[key] = text(raw[key]);
    }
    if (Number.isInteger(raw.source_offset) && raw.source_offset >= 0) out.source_offset = raw.source_offset;
    if (typeof raw.confidence === 'number' && Number.isFinite(raw.confidence)) {
        out.confidence = Math.max(0, Math.min(1, Math.round(raw.confidence * 100) / 100));
    }
    return out;
}

/**
 * passport.provenance for the fields a passport has.
 * @param {object} perField  { appearance?: entry, clothes?: entry, video_tokens?: entry }
 * @returns {object|null}
 */
function passportProvenance(perField) {
    if (!isPlainObject(perField)) return null;
    const out = {};
    for (const field of PROVENANCE_FIELDS) {
        const entry = provenanceEntry(perField[field]);
        if (entry) out[field] = entry;
    }
    return Object.keys(out).length > 0 ? out : null;
}

/** Was any field of this working character / hero imagined? */
function isImaginedPassport(character) {
    const prov = character && ((character.passport && character.passport.provenance) || character.passport_provenance);
    return isPlainObject(prov) && PROVENANCE_FIELDS.some((f) => isPlainObject(prov[f]) && prov[f].origin === 'imagined');
}

// ── cache (book.json → analysis.imagined_passports) ──────────────────────

function emptyCache() {
    return { version: CACHE_VERSION, short_text: null, scout: {} };
}

/** A usable cache object (a foreign / broken one starts over). */
function normalizeCache(raw) {
    if (!isPlainObject(raw) || raw.version !== CACHE_VERSION) return emptyCache();
    return {
        version: CACHE_VERSION,
        short_text: isPlainObject(raw.short_text) ? raw.short_text : null,
        scout: isPlainObject(raw.scout) ? { ...raw.scout } : {},
    };
}

/** The whole-text pass result, when it was made for exactly this source. */
function shortTextResult(cache, sourceText) {
    const st = cache && cache.short_text;
    if (!isPlainObject(st) || st.source_sha256 !== sha256(sourceText) || !Array.isArray(st.heroes)) return null;
    return st.heroes;
}

/**
 * A scout result for a hero that covers the current window start and whose
 * range text did not change.
 */
function cachedScout(cache, heroId, sourceText, windowStart) {
    const entry = cache && cache.scout && cache.scout[heroId];
    if (!isPlainObject(entry) || !isPlainObject(entry.range)) return null;
    const { start, end } = entry.range;
    if (!Number.isInteger(start) || !Number.isInteger(end) || windowStart < start || windowStart >= end) return null;
    if (entry.range_sha256 !== sha256(String(sourceText || '').slice(start, end))) return null;
    return entry;
}

/** Cache entry for a scout result. */
function scoutEntry(sourceText, range, result) {
    return {
        range: { start: range.start, end: range.end },
        range_sha256: sha256(String(sourceText || '').slice(range.start, range.end)),
        found: !!(result && result.found),
        ...(result && result.found ? {
            appearance: text(result.appearance) || null,
            clothes: text(result.clothes) || null,
            ...(Array.isArray(result.video_tokens) && result.video_tokens.length > 0 ? { video_tokens: result.video_tokens.slice(0, 4) } : {}),
            quote: text(result.quote) || null,
            source_offset: Number.isInteger(result.source_offset) ? result.source_offset : null,
            ...(text(result.clothes_quote) ? { clothes_quote: text(result.clothes_quote) } : {}),
        } : {}),
    };
}

/** Does a hero of the whole-text list name this candidate? */
function matchListedHero(list, candidate) {
    const keys = (c) => [c && c.id, c && c.name, ...(Array.isArray(c && c.aliases) ? c.aliases : [])]
        .map((v) => normalizeForMatch(v)).filter((k) => k && k.length >= 3);
    const mine = new Set(keys(candidate));
    if (mine.size === 0) return null;
    return (Array.isArray(list) ? list : []).find((h) => keys(h).some((k) => mine.has(k))) || null;
}

module.exports = {
    SHORT_TEXT_CHARS,
    SCOUT_MAX_CHARS,
    EXCERPT_RADIUS,
    MAX_EXCERPT_CHARS,
    MAX_EXCERPTS_PER_HERO,
    SCOUT_CALL_MAX_CHARS,
    MAX_NEW_IMAGINED_PER_WINDOW,
    MIN_MENTIONS,
    MIN_DIALOGUE_LINES,
    SIGNIFICANT_ROLES,
    PROVENANCE_ORIGINS,
    PROVENANCE_BASIS,
    PROVENANCE_FIELDS,
    CACHE_VERSION,
    sha256,
    tokenMatches,
    nameVariants,
    findMentions,
    countDialogueLines,
    locateQuote,
    isSignificantRole,
    assessCandidate,
    selectCandidates,
    chapterIndexAt,
    scoutRange,
    collectExcerpts,
    provenanceEntry,
    passportProvenance,
    isImaginedPassport,
    emptyCache,
    normalizeCache,
    shortTextResult,
    cachedScout,
    scoutEntry,
    matchListedHero,
    // the passport video_tokens rule (1–4 short strings), for the analysis
    sanitizeVideoTokens,
};
