// ======================================================
// Pages — VBook 5 (architecture/VBOOK_FORMAT_V5.md §4)
// ======================================================
// A page is a typography picture with optional narration: the book cover
// (book.cover), a part title and a part epigraph (structure.parts[]
// .title_page / .epigraph_page) and a chapter title (chapter.title_page).
// A page is neither a chapter nor a scene.
//
//   { page_id: "pg-1a2b3c4d", kind, text, audio: { voice, text } | null,
//     style, image: { prompt }, hold_seconds?, source_start?, source_end? }
//
// The texts are assembled by code from what the structure detector found
// (the LLM never writes them, §4.4); afterwards they are ordinary fields a
// person or the assistant may rewrite.

'use strict';

const crypto = require('crypto');

const PAGE_KINDS = Object.freeze(['cover', 'part_title', 'epigraph', 'chapter_title']);
/** Default hold of a page without narration, seconds (решение 13). The host
 *  passes its configured value in step 3; this is the global default. */
const PAGE_HOLD_SECONDS_DEFAULT = 5;
/** Generation pseudo-chapter of pages (§6.1, by the `_voices` precedent). */
const PAGES_CHAPTER = '_pages';
const PAGE_STYLE_DEFAULT = 'soviet_book_page';

const PAGE_ID_RE = /^pg-[a-f0-9]{8}$/;
const PART_ID_RE = /^pt-[a-f0-9]{8}$/;

const pageId = () => `pg-${crypto.randomBytes(4).toString('hex')}`;
const partId = () => `pt-${crypto.randomBytes(4).toString('hex')}`;

// ── Typography page prompt ───────────────────────────────────────────
// The image model must know WHAT text to typeset, not just the style:
//   <instructions, comma-separated, ALWAYS English> . text on the page: "<content>"
// The content block is the only place the page text appears.
const TYPOGRAPHY_LAYOUT = 'vertical full-page composition, centered text layout';
const TYPOGRAPHY_QUALITY = 'image quality: high detail, crisp lettering, sharp focus';

// English wording for a stored style token inside image prompts.
function typographyStyleDescriptor(style) {
    const s = String(style || '').toLowerCase().replace(/[\s_-]+/g, '_');
    const map = {
        soviet_book_page: 'soviet book style',
        book_style: 'classic book style',
        typography_only: 'minimalist typography',
        chapter_title: 'chapter title page',
        cover: 'book cover',
    };
    const fallback = String(style || '').replace(/_/g, ' ').trim();
    // Unknown tokens are used verbatim ONLY when pure ASCII — the instructions
    // block must stay English-only.
    return map[s] || (fallback && /^[\x00-\x7F]*$/.test(fallback) ? fallback : 'book style');
}

function buildTypographyPagePrompt(pageText, basePrompt) {
    const text = String(pageText || '').trim();
    const base = String(basePrompt || '').trim();
    const instructions = base ? `${base}, ${TYPOGRAPHY_QUALITY}` : TYPOGRAPHY_QUALITY;
    if (!text) return instructions;
    return `${instructions}. text on the page: "${text.replace(/"/g, "'")}"`;
}

// Page kind → the English words that open the prompt.
const KIND_PROMPT = {
    cover: 'book cover typography',
    part_title: 'part title page typography',
    epigraph: 'epigraph page typography, short quotation set in italics',
    chapter_title: 'title page typography', // the v4 locked prompt of a chapter title card, unchanged
};

function pagePrompt(kind, text, style) {
    const head = KIND_PROMPT[kind] || 'title page typography';
    const extra = kind === 'cover' ? ', prominent title' : '';
    return buildTypographyPagePrompt(text, `${head}, ${typographyStyleDescriptor(style)}, ${TYPOGRAPHY_LAYOUT}${extra}`);
}

const clean = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
const endsWithStop = (s) => /[.!?…]["»”)]*$/.test(s);
const stripStop = (s) => s.replace(/[.!?…:;,]+$/, '').trim();

// ── Speech text of a page (решения 18–19, 07.12) ─────────────────────────
// The picture (`text`) keeps the layout of the book; the narration
// (`audio.text`) is one line: indents, line breaks and repeated spaces are
// collapsed, lines are joined with a space — or with a full stop when the line
// does not end with a punctuation mark. A line set in capitals («ЧАСТЬ ПЕРВАЯ.
// ДОРОГА») is read in ordinary case («Часть первая. Дорога.»): TTS may spell
// capitals as an abbreviation. Roman numerals stay («ГЛАВА III» → «Глава III»);
// a line with lowercase letters is left as it is.

const HAS_LETTER = /\p{L}/u;
const HAS_LOWER = /\p{Ll}/u;
const ROMAN_RE = /^(?=[MDCLXVI])M{0,3}(?:CM|CD|D?C{0,3})(?:XC|XL|L?X{0,3})(?:IX|IV|V?I{0,3})$/;
const LINE_ENDS_WITH_PUNCT = /[.,;:!?…—–\-]["»”')]*$|[»”")]$/;

/** A line with letters and not one lowercase letter. */
function isAllCaps(line) {
    return HAS_LETTER.test(line) && !HAS_LOWER.test(line);
}

function lowerKeepRoman(line) {
    return line.replace(/\p{L}+/gu, (w) => (ROMAN_RE.test(w) ? w : w.toLocaleLowerCase()));
}

/** Upper-case the first letter of every sentence (after an opening quote too). */
function capitalizeSentences(line) {
    return line.replace(/(^|[.!?…]["»”)]*\s+)([«"„(\[]*)(\p{Ll})/gu, (m, pre, q, c) => `${pre}${q}${c.toLocaleUpperCase()}`);
}

/** «ЧАСТЬ ПЕРВАЯ. ДОРОГА» → «Часть первая. Дорога»; a line with lowercase letters — unchanged. */
function speechCase(line) {
    if (typeof line !== 'string' || !isAllCaps(line)) return line;
    return capitalizeSentences(lowerKeepRoman(line));
}

/** A name in capitals → every word capitalised («С.А. ХАБАРОВ» → «С.А. Хабаров»); otherwise unchanged. */
function nameCase(name) {
    if (typeof name !== 'string' || !isAllCaps(name)) return name;
    return lowerKeepRoman(name).replace(/(^|[\s\-.'’])(\p{Ll})/gu, (m, pre, c) => `${pre}${c.toLocaleUpperCase()}`);
}

/**
 * The narration of a page from its text with layout: one line, collapsed
 * whitespace, lines joined by a space or a full stop, capitals in ordinary
 * case, a final full stop when the text ends without one. Null for no text.
 */
function speechText(text) {
    if (typeof text !== 'string') return null;
    const lines = text.split(/\r?\n/).map((l) => l.replace(/\s+/g, ' ').trim()).filter(Boolean).map(speechCase);
    if (lines.length === 0) return null;
    const out = lines.map((l, i) => (i < lines.length - 1 && !LINE_ENDS_WITH_PUNCT.test(l) ? `${l}.` : l)).join(' ');
    return endsWithStop(out) ? out : `${out}.`;
}

/**
 * A page object.
 * @param {object} o { kind, text, audioText?: string|null, style?, sourceStart?, sourceEnd? }
 */
function makePage({ kind, text, audioText, style, sourceStart, sourceEnd }) {
    const st = style || PAGE_STYLE_DEFAULT;
    const page = {
        page_id: pageId(),
        kind,
        text,
        audio: audioText && speechText(audioText) ? { voice: 'narrator', text: speechText(audioText) } : null,
        style: st,
        image: { prompt: pagePrompt(kind, text, st) },
        hold_seconds: null,
    };
    if (Number.isInteger(sourceStart)) page.source_start = sourceStart;
    if (Number.isInteger(sourceEnd)) page.source_end = sourceEnd;
    return page;
}

/**
 * Narration of the cover, by the language of the book (§4.4):
 *   ru:     «{Автор}. «{Название}».»
 *   en and other languages: «{Title}, written by {Author}.»
 * Without an author — the title only.
 */
function coverAudioText(title, author, language) {
    const t = clean(title);
    if (!t) return null;
    const a = clean(author);
    const lang = String(language || '').toLowerCase().slice(0, 2);
    // Spoken forms (решения 18–19): one line, capitals in ordinary case; the
    // author's name in capitals → a name («ИВАН ПЕТРОВ» → «Иван Петров»).
    const st = speechCase(t.replace(/\s+/g, ' '));
    const sa = a ? nameCase(a.replace(/\s+/g, ' ')) : null;
    if (lang === 'ru') {
        const quoted = /^[«"„]/.test(st) ? st : `«${st}»`;
        return sa ? `${stripStop(sa)}. ${quoted}.` : `${quoted}.`;
    }
    if (sa) return `${stripStop(st)}, written by ${stripStop(sa)}.`;
    return endsWithStop(st) ? st : `${st}.`;
}

/** Cover page: title on top, the author below. Null without a title (§4.4). */
function buildCoverPage(title, author, language) {
    const t = clean(title);
    if (!t) return null;
    const a = clean(author);
    return makePage({
        kind: 'cover',
        text: a ? `${t}\n\n${a}` : t,
        audioText: coverAudioText(t, a, language),
    });
}

/**
 * The heading of a chapter or part as in the book: «{label} {number_text}»
 * (either may be missing — a chapter «III» has no label) and the title on its
 * own line. No dictionary (SEGMENT_LABELS is gone): only what the book says.
 * @returns {{ head: string|null, title: string|null }}
 */
function headingOf(info) {
    const label = clean(info && info.label);
    const num = clean(info && info.number_text);
    const head = [label, num].filter(Boolean).join(' ') || null;
    let title = clean(info && info.title);
    // LLM artefact (import_1786345731767): the title is the bare number repeated —
    // «Глава 1\n1» must stay «Глава 1».
    if (title && head && (title === head || title === num)) title = null;
    return { head, title };
}

/** «Глава первая\nЗемля» / «Глава первая. Земля.» — null when there is nothing to show. */
function headingTexts(info) {
    const { head, title } = headingOf(info);
    const parts = [head, title].filter(Boolean);
    if (parts.length === 0) {
        const line = clean(info && info.header_line);
        if (!line) return null;
        return { text: line, audio: line };
    }
    // each part on its own line: speechText joins them with a full stop and
    // reads a line in capitals in ordinary case (решения 18–19)
    return {
        text: parts.join('\n'),
        audio: parts.map(stripStop).filter(Boolean).join('\n'),
    };
}

/**
 * Title page of a chapter — every type except `body` (решение 8).
 * @param {object} info { type, label, number_text, title, header_line }
 * @param {{ sourceStart?: number }} [opts]
 */
function buildChapterTitlePage(info, opts = {}) {
    if (!info || info.type === 'body' || info.type === 'poem') return null;
    const texts = headingTexts(info);
    if (!texts) return null;
    const line = clean(info.header_line);
    const start = Number.isInteger(opts.sourceStart) ? opts.sourceStart : undefined;
    return makePage({
        kind: 'chapter_title',
        text: texts.text,
        audioText: texts.audio,
        sourceStart: start,
        sourceEnd: start !== undefined && line ? start + line.length : undefined,
    });
}

/**
 * End offset of a heading in source.txt: the header line, and the title when
 * it stands on its own (next non-empty) line — «ЧАСТЬ ПЕРВАЯ\nДОРОГА» covers
 * both lines (V5 step 4b: the title is not a coverage gap).
 */
function headingSourceEnd(sourceText, start, headerLine, title) {
    if (!Number.isInteger(start) || !headerLine) return undefined;
    let end = start + headerLine.length;
    if (typeof sourceText === 'string' && title && !headerLine.includes(title)) {
        const rest = sourceText.slice(end);
        const m = rest.match(/^[^\S\n]*\n(?:[^\S\n]*\n)*[^\S\n]*/);
        if (m && rest.slice(m[0].length, m[0].length + title.length) === title) {
            end += m[0].length + title.length;
        }
    }
    return end;
}

/** Title page of a part. */
function buildPartTitlePage(part, sourceText) {
    const texts = headingTexts(part);
    if (!texts) return null;
    const start = Number.isInteger(part.start_offset) ? part.start_offset : undefined;
    const line = clean(part.header_line);
    return makePage({
        kind: 'part_title',
        text: texts.text,
        audioText: texts.audio,
        sourceStart: start,
        sourceEnd: start !== undefined && line ? headingSourceEnd(sourceText, start, line, clean(part.title)) : undefined,
    });
}

/**
 * Epigraph page of a part (решение 17): the text of the detected range,
 * verbatim; the narrator reads it whole. Null without a range or text.
 * @param {{start_offset:number,end_offset:number}|null} range
 * @param {string} sourceText
 */
function buildEpigraphPage(range, sourceText) {
    if (!range || typeof sourceText !== 'string') return null;
    const { start_offset: a, end_offset: b } = range;
    if (!Number.isInteger(a) || !Number.isInteger(b) || a < 0 || b > sourceText.length || b <= a) return null;
    const text = sourceText.slice(a, b);
    if (!text.trim()) return null;
    return makePage({ kind: 'epigraph', text, audioText: text, sourceStart: a, sourceEnd: b });
}

/**
 * Detector parts → book.json structure.parts[] (§4.3):
 *   { part_id, label, number_text, title, header_line, title_page, epigraph_page }
 * plus first_segment_index / start_offset kept for bootstrap (which chapter
 * belongs to which part).
 */
function buildBookParts(detectorParts, sourceText) {
    return (Array.isArray(detectorParts) ? detectorParts : [])
        .filter(p => p && typeof p === 'object')
        .map((p) => {
            const part = {
                part_id: partId(),
                label: clean(p.label),
                number_text: clean(p.number_text),
                title: clean(p.title),
                header_line: clean(p.header_line) || clean(p.name),
                first_segment_index: Number.isInteger(p.first_segment_index) ? p.first_segment_index : null,
                start_offset: Number.isInteger(p.start_offset) ? p.start_offset : null,
            };
            part.title_page = buildPartTitlePage(part, sourceText);
            part.epigraph_page = buildEpigraphPage(p.epigraph || null, sourceText);
            return part;
        });
}

/**
 * The part a segment belongs to: the last part (with a known first segment)
 * that starts at or before the segment. Null when none.
 */
function partForSegment(parts, segmentIndex) {
    if (!Number.isInteger(segmentIndex)) return null;
    let found = null;
    for (const p of Array.isArray(parts) ? parts : []) {
        if (!Number.isInteger(p.first_segment_index) || p.first_segment_index > segmentIndex) continue;
        if (!found || p.first_segment_index >= found.first_segment_index) found = p;
    }
    return found;
}

module.exports = {
    speechText,
    speechCase,
    nameCase,
    PAGE_KINDS,
    PAGE_HOLD_SECONDS_DEFAULT,
    PAGES_CHAPTER,
    PAGE_STYLE_DEFAULT,
    PAGE_ID_RE,
    PART_ID_RE,
    pageId,
    partId,
    TYPOGRAPHY_LAYOUT,
    typographyStyleDescriptor,
    buildTypographyPagePrompt,
    pagePrompt,
    makePage,
    coverAudioText,
    buildCoverPage,
    headingOf,
    buildChapterTitlePage,
    buildPartTitlePage,
    headingSourceEnd,
    buildEpigraphPage,
    buildBookParts,
    partForSegment,
};
