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

// ── Page text by overlay (VBOOK_FORMAT_V5 §6.5, 18.12.2026) ─────────────
// The image model draws the BACKGROUND of a page only — an empty area where
// the text goes; the host lays the text over it (backend page-text-render).
// The text layer of a page (`page.text_layer`) says how: a font of the fixed
// OFL set, weight, italic, size, zone, alignment, colour and effect. «auto» is
// decided by the renderer from the background (brightness, busyness of the
// zone). `page.text_rendering`: null — as the image profile of the book's
// language says; "overlay" / "model" — the person's choice for this page.

const TEXT_FONTS = Object.freeze(['pt-serif', 'pt-sans', 'old-standard', 'cormorant-garamond', 'playfair', 'lora', 'alegreya', 'ruslan']);
const TEXT_WEIGHTS = Object.freeze(['regular', 'bold']);
const TEXT_ZONES = Object.freeze(['top', 'center', 'bottom']);
const TEXT_ALIGNS = Object.freeze(['left', 'center', 'right']);
const TEXT_EFFECTS = Object.freeze(['auto', 'none', 'shadow', 'plate']);
const TEXT_RENDERINGS = Object.freeze(['overlay', 'model']);
/** size: "auto" or a share of the page height (font size of the main text). */
const TEXT_SIZE_MIN = 0.02;
const TEXT_SIZE_MAX = 0.2;
const TEXT_LAYER_FIELDS = Object.freeze(['font', 'weight', 'italic', 'size', 'zone', 'align', 'color', 'effect']);
const COLOR_RE = /^#[0-9a-f]{6}$/i;

// Stored style token → default font (owner 18.12.2026: soviet_book_page → pt-serif).
const STYLE_FONT = Object.freeze({ soviet_book_page: 'pt-serif', book_style: 'pt-serif', typography_only: 'pt-sans' });
const styleKey = (style) => String(style || '').toLowerCase().replace(/[\s_-]+/g, '_');

/** The text layer a new page of this kind gets (owner 18.12.2026: the epigraph — Cormorant Garamond Italic, right). */
function defaultTextLayer(kind, style) {
    const base = {
        font: STYLE_FONT[styleKey(style)] || 'pt-serif',
        weight: 'bold', italic: false, size: 'auto', zone: 'center', align: 'center', color: 'auto', effect: 'auto',
    };
    if (kind === 'cover') return { ...base, zone: 'top' };
    if (kind === 'epigraph') return { ...base, font: 'cormorant-garamond', weight: 'regular', italic: true, align: 'right' };
    return base;
}

/** Why `value` is not a valid `text_layer.<field>` — or null when it is. */
function textLayerFieldError(field, value) {
    switch (field) {
        case 'font': return TEXT_FONTS.includes(value) ? null : `font: one of ${TEXT_FONTS.join(', ')}`;
        case 'weight': return TEXT_WEIGHTS.includes(value) ? null : `weight: one of ${TEXT_WEIGHTS.join(', ')}`;
        case 'italic': return typeof value === 'boolean' ? null : 'italic: true or false';
        case 'size': return value === 'auto' || (typeof value === 'number' && Number.isFinite(value) && value >= TEXT_SIZE_MIN && value <= TEXT_SIZE_MAX)
            ? null : `size: "auto" or a share of the page height in [${TEXT_SIZE_MIN}, ${TEXT_SIZE_MAX}]`;
        case 'zone': return TEXT_ZONES.includes(value) ? null : `zone: one of ${TEXT_ZONES.join(', ')}`;
        case 'align': return TEXT_ALIGNS.includes(value) ? null : `align: one of ${TEXT_ALIGNS.join(', ')}`;
        case 'color': return value === 'auto' || (typeof value === 'string' && COLOR_RE.test(value)) ? null : 'color: "auto" or "#rrggbb"';
        case 'effect': return TEXT_EFFECTS.includes(value) ? null : `effect: one of ${TEXT_EFFECTS.join(', ')}`;
        default: return `unknown text_layer field ${JSON.stringify(field)} (fields: ${TEXT_LAYER_FIELDS.join(', ')})`;
    }
}

/**
 * The full text layer of a page: its own valid values over the defaults of
 * its kind and style. Invalid or unknown values fall back to the default (the
 * validator reports them); the colour is lower-cased.
 */
function normalizeTextLayer(layer, kind, style) {
    const out = defaultTextLayer(kind, style);
    if (layer && typeof layer === 'object' && !Array.isArray(layer)) {
        for (const f of TEXT_LAYER_FIELDS) {
            if (layer[f] !== undefined && textLayerFieldError(f, layer[f]) === null) out[f] = layer[f];
        }
    }
    if (out.color !== 'auto') out.color = out.color.toLowerCase();
    return out;
}

/** The text layer of a page (normalised). */
const pageTextLayer = (page) => normalizeTextLayer(page && page.text_layer, page && page.kind, page && page.style);

/**
 * A text layer after a partial edit (the editor PATCH `text_layer`, the assistant
 * `text_layer/<field>`): `patch` null → the defaults of the page's kind and style;
 * an object → its fields over the page's current layer. A bad field or value →
 * { error, field } and nothing is applied.
 * @returns {{ layer: object } | { error: string, field: string|null }}
 */
function patchTextLayer(page, patch) {
    if (patch === null) return { layer: defaultTextLayer(page && page.kind, page && page.style) };
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return { error: 'text_layer must be an object or null', field: null };
    for (const [f, v] of Object.entries(patch)) {
        const why = textLayerFieldError(f, v);
        if (why) return { error: `text_layer.${why}`, field: f };
    }
    return { layer: normalizeTextLayer({ ...pageTextLayer(page), ...patch }, page && page.kind, page && page.style) };
}

// Background bases by kind — no «typography»: that word asks the model for letters.
const KIND_BACKGROUND = {
    cover: 'book cover background illustration',
    part_title: 'part opening page background illustration',
    epigraph: 'epigraph page background, calm decorative composition',
    chapter_title: 'chapter opening page background illustration',
};
const ZONE_WORDS = Object.freeze({ top: 'the upper third', center: 'the center', bottom: 'the lower third' });
const BACKGROUND_QUALITY = 'image quality: high detail, sharp focus';

/** The style token in background words (a descriptor that speaks of typography loses that word). */
function backgroundStyleDescriptor(style) {
    const d = typographyStyleDescriptor(style).replace(/\btypograph\w*\b/gi, '').replace(/\s+/g, ' ').trim();
    return d || 'book style';
}

/** The «leave room, draw no letters» clause — in the POSITIVE prompt: cfg 1.0 (draft) ignores the negative one. */
function emptyAreaClause(zone) {
    return `empty area for title in ${ZONE_WORDS[zone] || ZONE_WORDS.center}, no text, no letters`;
}

/** The image prompt of a page background (overlay): kind, style, layout, the empty area of the zone, quality. */
function pageBackgroundPrompt(kind, style, zone) {
    const head = KIND_BACKGROUND[kind] || KIND_BACKGROUND.chapter_title;
    return `${head}, ${backgroundStyleDescriptor(style)}, vertical full-page composition, ${emptyAreaClause(zone)}, ${BACKGROUND_QUALITY}`;
}

// `. text on the page: "…"` at the end of a stored prompt (buildTypographyPagePrompt).
const TEXT_BLOCK_RE = /\.?\s*text on the page:\s*"[\s\S]*"\s*$/i;
/** A stored page prompt without its trailing `text on the page: "…"` block. */
function stripPageTextBlock(prompt) {
    return String(prompt || '').replace(TEXT_BLOCK_RE, '').trim();
}

/**
 * The stored prompt is one the code made (not a person's): empty, the v5
 * typography prompt of this kind and style (any text), or the background
 * prompt of this kind and style (any zone).
 */
function isAutoPagePrompt(page) {
    if (!page) return true;
    const p = stripPageTextBlock(page.image && page.image.prompt);
    if (!p) return true;
    // the background prompt of ANY zone: a zone edit leaves the stored prompt of the old zone behind
    return p === pagePrompt(page.kind, '', page.style)
        || TEXT_ZONES.some((z) => p === pageBackgroundPrompt(page.kind, page.style, z));
}

/**
 * The prompt the image model gets for a page in `mode`:
 *   overlay — the background: an auto prompt → pageBackgroundPrompt; a person's
 *             prompt → without its text block, plus the empty-area clause
 *             unless it already says «no text»;
 *   model   — the model writes the text: an auto prompt → the typography prompt
 *             with the current text (as before 18.12.2026); a person's prompt →
 *             without the old text block, with the current text.
 */
function pagePromptFor(page, mode) {
    const p = page || {};
    const zone = pageTextLayer(p).zone;
    if (mode === 'model') {
        if (isAutoPagePrompt(p)) return pagePrompt(p.kind, p.text, p.style);
        const own = stripPageTextBlock(p.image && p.image.prompt).replace(/[\s,.]+$/, '');
        const head = /image quality\s*:/i.test(own) ? own : `${own}, ${TYPOGRAPHY_QUALITY}`;
        const text = String(p.text || '').trim();
        return text ? `${head}. text on the page: "${text.replace(/"/g, "'")}"` : head;
    }
    if (isAutoPagePrompt(p)) return pageBackgroundPrompt(p.kind, p.style, zone);
    const own = stripPageTextBlock(p.image && p.image.prompt);
    return /\bno text\b/i.test(own) ? own : `${own}, ${emptyAreaClause(zone)}`;
}

/**
 * The stored prompt after an edit of the text, style or zone that sent no
 * prompt of its own: the background prompt of the edited page when the prompt
 * before was the code's; null — keep it (a person's prompt is never rewritten).
 */
function rebuiltPagePrompt(before, after) {
    return isAutoPagePrompt(before) ? pageBackgroundPrompt(after.kind, after.style, pageTextLayer(after).zone) : null;
}

/** The page rendering mode: the page's own choice, else the profile's (model_strict is read as overlay, 18.12.2026). */
function pageTextMode(page, profileMode) {
    const own = page && page.text_rendering;
    if (own === 'model' || own === 'overlay') return own;
    return profileMode === 'model' ? 'model' : 'overlay';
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
        // the background only: the text is laid over it (§6.5); text_rendering null — by the image profile
        image: { prompt: pageBackgroundPrompt(kind, st, defaultTextLayer(kind, st).zone) },
        text_layer: defaultTextLayer(kind, st),
        text_rendering: null,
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
    TEXT_FONTS,
    TEXT_WEIGHTS,
    TEXT_ZONES,
    TEXT_ALIGNS,
    TEXT_EFFECTS,
    TEXT_RENDERINGS,
    TEXT_SIZE_MIN,
    TEXT_SIZE_MAX,
    TEXT_LAYER_FIELDS,
    defaultTextLayer,
    textLayerFieldError,
    normalizeTextLayer,
    pageTextLayer,
    patchTextLayer,
    pageBackgroundPrompt,
    emptyAreaClause,
    stripPageTextBlock,
    isAutoPagePrompt,
    pagePromptFor,
    rebuiltPagePrompt,
    pageTextMode,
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
