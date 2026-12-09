// Test helper (VBOOK_FORMAT_V5, step 3): the book of the step-2 runtime test
// (packages/animastor-vbook-runtime/test/vbook-v5-pages.test.js) — title,
// author, prologue, preface, two parts (the first with a title line and an
// epigraph), chapters numbered anew in each part, an epilogue; two scenes per
// chapter. Created through the real lazy-book (createDraftBook →
// createFromAnalysis → appendToBook per segment) in the books root the
// caller configured.
'use strict';

const P = 'Он шёл долго по пыльной дороге и думал о том, что будет завтра.';
const EPIGRAPH = 'Не всё то золото, что блестит.\n            Пословица';
const LINES = [
    'Повесть о дальней дороге', '', 'Иван Петров', '',
    'Пролог', '', P, '',
    'Предисловие', '', P, '',
    'ЧАСТЬ ПЕРВАЯ', 'ДОРОГА', '', EPIGRAPH, '',
    'Глава первая. Утро', '', P, '',
    'Глава вторая', '', P, '',
    'Часть вторая', '',
    'Глава первая. Вечер', '', P, '',
    'Эпилог', '', P,
];
const SOURCE = LINES.join('\n');
const at = (line) => SOURCE.indexOf(line);
const HEADERS = ['Пролог', 'Предисловие', 'Глава первая. Утро', 'Глава вторая', 'Глава первая. Вечер', 'Эпилог'];

function segments() {
    let cursor = 0;
    const out = HEADERS.map((h) => {
        const startOffset = SOURCE.indexOf(`\n${h}\n`, cursor) + 1;
        cursor = startOffset + h.length;
        return { startOffset };
    });
    out.forEach((s, i) => { s.endOffset = i + 1 < out.length ? out[i + 1].startOffset : SOURCE.length; });
    return out;
}

const STRUCTURE = {
    title: 'Повесть о дальней дороге',
    author: 'Иван Петров',
    chapters: [
        { type: 'prologue', label: 'Пролог', number_text: null, title: null, header_line: 'Пролог' },
        { type: 'preface', label: 'Предисловие', number_text: null, title: null, header_line: 'Предисловие' },
        { type: 'chapter', label: 'Глава', number_text: 'первая', title: 'Утро', header_line: 'Глава первая. Утро' },
        { type: 'chapter', label: 'Глава', number_text: 'вторая', title: null, header_line: 'Глава вторая' },
        { type: 'chapter', label: 'Глава', number_text: 'первая', title: 'Вечер', header_line: 'Глава первая. Вечер' },
        { type: 'epilogue', label: 'Эпилог', number_text: null, title: null, header_line: 'Эпилог' },
    ],
    segments: segments(),
    parts: [
        {
            name: 'ЧАСТЬ ПЕРВАЯ', order: 1, label: 'ЧАСТЬ', number_text: 'ПЕРВАЯ', title: 'ДОРОГА', header_line: 'ЧАСТЬ ПЕРВАЯ',
            start_offset: at('ЧАСТЬ ПЕРВАЯ'), first_segment_index: 2,
            epigraph: { start_offset: at(EPIGRAPH), end_offset: at(EPIGRAPH) + EPIGRAPH.length },
        },
        {
            name: 'Часть вторая', order: 2, label: 'Часть', number_text: 'вторая', title: null, header_line: 'Часть вторая',
            start_offset: at('Часть вторая'), first_segment_index: 4, epigraph: null,
        },
    ],
};

const scene = (title) => ({ title, text: P, units: [{ type: 'perception', text: P }] });
const win = (title) => ({ structure: STRUCTURE, characters: [], locations: [], scenes: [scene(`${title} А`), scene(`${title} Б`)] });

/** Create the whole book (one window per segment); returns its book id. */
function createV5Book(lazyBook) {
    const { bookId } = lazyBook.createDraftBook(SOURCE, lazyBook.SourceType.TXT, 'doroga.txt');
    lazyBook.createFromAnalysis(bookId, win('Окно 0'));
    for (let i = 1; i < STRUCTURE.chapters.length; i++) lazyBook.appendToBook(bookId, win(`Окно ${i}`), { segmentIndex: i });
    return bookId;
}

module.exports = { createV5Book, SOURCE, STRUCTURE, P };
