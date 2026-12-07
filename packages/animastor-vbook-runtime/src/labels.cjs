// ======================================================
// Labels — VBook 5 (architecture/VBOOK_FORMAT_V5.md §5)
// ======================================================
// The ONE place that turns chapters, scenes and pages into captions. Backend,
// assistant, progress-adapter and GET /book use it (steps 3–4); fronts never
// build captions nor number by array index.
//
//   chapter   «{label} {number_text}» + « — {title}» when there is a title;
//             a chapter without a label but with a number → the number only;
//             the same «{label} {number_text}» in different parts → the part
//             prefix: «Часть вторая · Глава 1».
//   prologue, epilogue and the other service sections — the label from the
//             book («Пролог»), never a number; + « — {title}».
//   body      no caption (null).
//   scene     «Сцена N» / «Scene N», N = 1..M over chapter.scenes[] only.
//   page      «Обложка», «Титул: Глава первая», «Титул: Часть первая»,
//             «Эпиграф: Часть первая».
//
// Nothing from a dictionary replaces what the book says; the dictionary only
// fills a caption the book gives no words for (a section without a label and
// title, a part without a heading).

'use strict';

const { headingOf } = require('./pages.cjs');

const I18N = {
    ru: {
        scene: (n) => `Сцена ${n}`,
        cover: 'Обложка',
        titlePage: 'Титул',
        epigraph: 'Эпиграф',
        page: 'Страница',
        part: (n) => `Часть ${n}`,
        types: {
            chapter: 'Глава', prologue: 'Пролог', epilogue: 'Эпилог', introduction: 'Введение',
            preface: 'Предисловие', afterword: 'Послесловие', appendix: 'Приложение',
        },
    },
    en: {
        scene: (n) => `Scene ${n}`,
        cover: 'Cover',
        titlePage: 'Title page',
        epigraph: 'Epigraph',
        page: 'Page',
        part: (n) => `Part ${n}`,
        types: {
            chapter: 'Chapter', prologue: 'Prologue', epilogue: 'Epilogue', introduction: 'Introduction',
            preface: 'Preface', afterword: 'Afterword', appendix: 'Appendix',
        },
    },
};

/** 'ru' | 'en' from a language code (book.json language); anything else → en. */
function labelLang(language) {
    return String(language || '').toLowerCase().slice(0, 2) === 'ru' ? 'ru' : 'en';
}

function dict(lang) {
    return I18N[labelLang(lang)];
}

const isBody = (ch) => ch && (ch.type === 'body' || ch.type === 'poem');

/** Short caption of a part: its heading as in the book, else the header line, else «Часть N». */
function partShortLabel(part, index, lang) {
    const { head, title } = headingOf(part || {});
    if (head) return head;
    if (part && typeof part.header_line === 'string' && part.header_line.trim()) return part.header_line.trim();
    if (title) return title;
    return dict(lang).part(index + 1);
}

/** Short caption of a chapter (no title, no part prefix); null for body. */
function chapterShortLabel(chapter, lang) {
    if (!chapter || isBody(chapter)) return null;
    const { head } = headingOf(chapter);
    if (head) return head;
    return null;
}

/** «Глава 1» key that decides whether the part prefix is needed. */
function repeatKey(chapter) {
    const head = chapterShortLabel(chapter);
    if (!head || !chapter.number_text) return null;
    return `${chapter.type || 'chapter'}|${head.toLowerCase()}`;
}

/**
 * Captions of every chapter of the book.
 * @param {object} book loaded book ({ book, chapters })
 * @param {string} [lang] overrides book.json language
 * @returns {Map<string, string|null>} chapter_id → caption (null for body)
 */
function chapterLabels(book, lang) {
    const language = lang || (book && book.book && book.book.language);
    const d = dict(language);
    const chapters = (book && Array.isArray(book.chapters)) ? book.chapters : [];
    const parts = (book && book.book && book.book.structure && Array.isArray(book.book.structure.parts))
        ? book.book.structure.parts : [];
    const partIndex = new Map(parts.map((p, i) => [p.part_id, i]));

    // A «{label} {number_text}» that appears in more than one part.
    const partsByKey = new Map();
    for (const ch of chapters) {
        const key = repeatKey(ch);
        if (!key) continue;
        if (!partsByKey.has(key)) partsByKey.set(key, new Set());
        partsByKey.get(key).add(ch.part_id || null);
    }

    const out = new Map();
    for (const ch of chapters) {
        if (isBody(ch)) { out.set(ch.chapter_id, null); continue; }
        const { head, title } = headingOf(ch);
        let main = head;
        if (!main) {
            // No words for it in the book: the title alone, else the type name.
            main = title ? null : (d.types[ch.type] || d.types.chapter);
        }
        let caption = [main, title].filter(Boolean).join(' — ');
        const key = repeatKey(ch);
        if (key && partsByKey.get(key).size > 1 && ch.part_id && partIndex.has(ch.part_id)) {
            const i = partIndex.get(ch.part_id);
            caption = `${partShortLabel(parts[i], i, language)} · ${caption}`;
        }
        out.set(ch.chapter_id, caption);
    }
    return out;
}

/** «Сцена N» — N is 1-based over chapter.scenes[]. */
function sceneLabel(n, lang) {
    return dict(lang).scene(n);
}

/**
 * Caption of a page.
 * @param {object} page
 * @param {{ kind: 'book'|'part'|'chapter', chapter?: object, part?: object, partIndex?: number }} owner
 * @param {string} [lang]
 */
function pageLabel(page, owner, lang) {
    const d = dict(lang);
    const kind = page && page.kind;
    if (kind === 'cover') return d.cover;
    if (kind === 'part_title' || kind === 'epigraph') {
        const short = owner && owner.part ? partShortLabel(owner.part, owner.partIndex || 0, lang) : null;
        const word = kind === 'epigraph' ? d.epigraph : d.titlePage;
        return short ? `${word}: ${short}` : word;
    }
    if (kind === 'chapter_title') {
        const ch = owner && owner.chapter;
        const short = ch ? (chapterShortLabel(ch, lang) || headingOf(ch).title || d.types[ch.type] || null) : null;
        return short ? `${d.titlePage}: ${short}` : d.titlePage;
    }
    return d.page;
}

module.exports = {
    I18N,
    labelLang,
    partShortLabel,
    chapterShortLabel,
    chapterLabels,
    sceneLabel,
    pageLabel,
};
