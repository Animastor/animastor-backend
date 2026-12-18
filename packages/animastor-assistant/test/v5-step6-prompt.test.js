// ======================================================
// @animastor/assistant 0.6.0 — VBook 5 step 6: the prompt and the book map
// ======================================================
// VBOOK_FORMAT_V5 §5, §8: the model never makes title pages or a cover — the
// import does; it edits a page by id (/pages/<page_id>/<field>), a scene by
// its real index (no shift for a cover chapter or a title scene); captions
// are the server's (display_label / label); playback_order and display_label
// are never patched.

const { expect } = require('chai');
const { createChatEngine } = require('../src/index.cjs');

// A tiny v5 book: a cover, a prologue with a title page, chapter one in a part
// with a title page and an epigraph.
const BOOK = {
    manifest: { vbook_version: 5 },
    book: {
        title: 'Дорога', author: 'Иван Петров', language: 'ru',
        cover: { page_id: 'pg-0000c0de', kind: 'cover', text: 'Дорога\n\nИван Петров', audio: { voice: 'narrator', text: 'Иван Петров. «Дорога».' }, style: 'soviet_book_page', image: { prompt: 'p' }, hold_seconds: null },
        structure: {
            chapters_order: ['ch-00000001.json', 'ch-00000002.json'],
            parts: [{ part_id: 'pt-00000001', label: 'Часть', number_text: 'первая', title: null, header_line: 'Часть первая',
                title_page: { page_id: 'pg-00000a01', kind: 'part_title', text: 'Часть первая', audio: { voice: 'narrator', text: 'Часть первая.' }, style: 'soviet_book_page', image: { prompt: 'p' }, hold_seconds: null },
                epigraph_page: { page_id: 'pg-00000e01', kind: 'epigraph', text: 'Эпиграф', audio: { voice: 'narrator', text: 'Эпиграф.' }, style: 'soviet_book_page', image: { prompt: 'p' }, hold_seconds: null } }],
        },
    },
    heroes: [{ id: 'narrator', name: 'Рассказчик' }],
    chapters: [
        { chapter_id: 'ch-00000001', type: 'prologue', label: 'Пролог', title: null,
            title_page: { page_id: 'pg-00000b01', kind: 'chapter_title', text: 'Пролог', audio: { voice: 'narrator', text: 'Пролог.' }, style: 'soviet_book_page', image: { prompt: 'p' }, hold_seconds: null },
            scenes: [{ scene_id: 'sc-00000011', scene_title: 'У окна', type: 'narration', units: [{ id: 'iu-00000011', type: 'narration', text: 'Он стоял у окна.' }] }] },
        { chapter_id: 'ch-00000002', type: 'chapter', label: 'Глава', number_text: 'первая', title: 'Утро', part_id: 'pt-00000001',
            title_page: { page_id: 'pg-00000b02', kind: 'chapter_title', text: 'Глава первая\nУтро', audio: { voice: 'narrator', text: 'Глава первая. Утро.' }, style: 'soviet_book_page', image: { prompt: 'p' }, hold_seconds: null },
            scenes: [
                { scene_id: 'sc-00000021', scene_title: 'Дорога', type: 'narration', units: [{ id: 'iu-00000021', type: 'narration', text: 'Он шёл.' }] },
                { scene_id: 'sc-00000022', scene_title: 'Привал', type: 'narration', units: [{ id: 'iu-00000022', type: 'narration', text: 'Он сел.' }] },
            ] },
    ],
};

// The host's helpers (vbook-runtime collectPlaybackOrder / labels), stubbed
// with the shape VBOOK_FORMAT_V5 §5 gives them.
function collectPlaybackOrder(book) {
    const out = [{ kind: 'page', page_id: book.book.cover.page_id, chapter_id: null, gen_chapter_id: '_pages', gen_scene_id: book.book.cover.page_id, label: 'Обложка' }];
    const part = book.book.structure.parts[0];
    for (const ch of book.chapters) {
        if (ch.part_id === part.part_id) {
            out.push({ kind: 'page', page_id: part.title_page.page_id, chapter_id: ch.chapter_id, gen_chapter_id: '_pages', gen_scene_id: part.title_page.page_id, label: 'Титул: Часть первая' });
            out.push({ kind: 'page', page_id: part.epigraph_page.page_id, chapter_id: ch.chapter_id, gen_chapter_id: '_pages', gen_scene_id: part.epigraph_page.page_id, label: 'Эпиграф: Часть первая' });
        }
        out.push({ kind: 'page', page_id: ch.title_page.page_id, chapter_id: ch.chapter_id, gen_chapter_id: '_pages', gen_scene_id: ch.title_page.page_id, label: `Титул: ${ch.label}${ch.number_text ? ` ${ch.number_text}` : ''}` });
        ch.scenes.forEach((sc, j) => out.push({ kind: 'scene', scene_id: sc.scene_id, chapter_id: ch.chapter_id, gen_chapter_id: ch.chapter_id, gen_scene_id: sc.scene_id, label: `Сцена ${j + 1}` }));
    }
    return out;
}
const chapterLabels = () => new Map([['ch-00000001', 'Пролог'], ['ch-00000002', 'Глава первая — Утро']]);

const engine = createChatEngine({}, {
    validateBundleObject: () => ({ valid: true, errors: [] }), aiProfile: null,
    collectPlaybackOrder, chapterLabels, pages: require('../../animastor-vbook-runtime/src/pages.cjs'),
});
const bare = createChatEngine({}, { validateBundleObject: () => ({ valid: true, errors: [] }), aiProfile: null });

describe('V5-6.1: the edit prompt is VBook 5', () => {
    const p = engine.buildChatSystemPrompt({ mode: 'edit', topic: 'book', lang: 'ru' });
    it('pages by id, the editable fields, never added/removed by a patch', () => {
        expect(p).to.include('/pages/<page_id>/<field>');
        expect(p).to.match(/`text`.*`audio\/text`.*`audio\/voice`.*`audio` = null.*`style`.*`image\/prompt`.*`hold_seconds`/s);
        expect(p).to.match(/never added or removed by a patch/);
        expect(p).to.match(/A path into the stored page .* is read as the same page/);
        expect(p).to.match(/The import makes them from the text — you never create them/);
    });
    it('scene paths without a shift: chapters are real chapters, scene 0 is the first scene of the text', () => {
        expect(p).to.match(/There is no cover chapter and no title scene: scene 0 of a chapter is the first scene of its text/);
        expect(p).to.include('/chapters/<chapter_index>/scenes/<scene_index>/units/<unit_index>/<field>');
    });
    it('captions are the server ones; display_label / playback_order are never patched', () => {
        expect(p).to.match(/`label` in the book map and `display_label`/);
        expect(p).to.match(/`display_label` and `playback_order` are computed — never patch them/);
    });
    it('no v4 model is taught: no instruction to make chapter_intro / typography / cover scenes', () => {
        expect(p).to.match(/Never create title scenes or cover chapters, scenes of type `chapter_intro` or `cover`, units of type `typography`/);
        expect(p).to.not.match(/Heroes \(VBook 4\)/);
    });
    it('edit_book tool: a page path example', () => {
        const t = engine.toolDefinitions.EDIT_BOOK_TOOL.function;
        expect(t.parameters.properties.patches.items.properties.path.description).to.include('/pages/pg-1a2b3c4d/audio/text');
        expect(t.description).to.match(/pages .* by id: \/pages\/\{page_id\}\/\{field\}/);
    });
});

describe('V5-6.2: the book map — captions and real paths', () => {
    it('every element of the playback order with its path; pages by id, scenes by real index', () => {
        const map = engine.buildBookMap(BOOK);
        expect(map.split('\n')).to.deep.equal([
            'Book map (playback order: caption — path):',
            '  - Обложка — /pages/pg-0000c0de',
            '- Пролог — /chapters/0',
            '  - Титул: Пролог — /pages/pg-00000b01',
            '  - Сцена 1 — /chapters/0/scenes/0',
            '- Глава первая — Утро — /chapters/1',
            '  - Титул: Часть первая — /pages/pg-00000a01',
            '  - Эпиграф: Часть первая — /pages/pg-00000e01',
            '  - Титул: Глава первая — /pages/pg-00000b02',
            '  - Сцена 1 — /chapters/1/scenes/0',
            '  - Сцена 2 — /chapters/1/scenes/1',
        ]);
    });
    it('the full context carries the map after the JSON; the compact one carries it instead of «Chapter N»', () => {
        expect(engine.buildBookContext(BOOK, { canEdit: true })).to.include('- Глава первая — Утро — /chapters/1');
        const c = engine.buildCompactBookContext(BOOK, { canEdit: true });
        expect(c).to.include('  - Сцена 2 — /chapters/1/scenes/1');
        expect(c).to.not.match(/Chapter \d/);
    });
    it('no order helper injected: no map, the compact context lists stored titles with paths', () => {
        expect(bare.buildBookMap(BOOK)).to.equal('');
        const c = bare.buildCompactBookContext(BOOK, { canEdit: true });
        expect(c).to.include('"Утро" [ch-00000002] — /chapters/1: 2 scene(s)');
        expect(c).to.include('[sc-00000022] "Привал" (narration) — /chapters/1/scenes/1');
    });
});

describe('V5-6.3: a page path by storage is read as its id path', () => {
    const cases = [
        ['/book/cover/text', ['book', 'cover']],
        ['/book/structure/parts/0/title_page/text', ['book', 'structure', 'parts', 0, 'title_page']],
        ['/book/structure/parts/0/epigraph_page/text', ['book', 'structure', 'parts', 0, 'epigraph_page']],
        ['/chapters/1/title_page/text', ['chapters', 1, 'title_page']],
    ];
    const at = (o, keys) => keys.reduce((v, k) => v[k], o);
    for (const [path, keys] of cases) {
        it(`${path} → applied like /pages/<id>/text (the prompt is kept: the text is laid over, §6.5)`, () => {
            const r = engine.applyPatches(BOOK, [{ op: 'replace', path, value: 'X' }]);
            expect(r.errors).to.deep.equal([]);
            const pg = at(r.result, keys);
            expect(pg.text).to.equal('X');
            expect(pg.image.prompt).to.equal(at(BOOK, keys).image.prompt);
        });
    }
    it('the same field rules: a non-editable field by storage path is refused with the id-path hint', () => {
        const r = engine.applyPatches(BOOK, [{ op: 'replace', path: '/chapters/1/title_page/kind', value: 'cover' }]);
        expect(r.errors.join('\n')).to.match(/\/pages\/pg-00000b02\/kind: editable page fields are/);
    });
    it('the whole page or a missing page by storage path → refused with the /pages/<id> hint', () => {
        expect(engine.applyPatches(BOOK, [{ op: 'remove', path: '/book/cover' }]).errors.join('\n')).to.include('/pages/pg-0000c0de/<field>');
        expect(engine.applyPatches(BOOK, [{ op: 'replace', path: '/chapters/9/title_page/text', value: 'X' }]).errors.join('\n')).to.include('/pages/<page_id>/<field>');
    });
    it('the same edit by id applies (the prompt is kept)', () => {
        const r = engine.applyPatches(BOOK, [{ op: 'replace', path: '/pages/pg-00000b02/text', value: 'Глава первая\nПолдень' }]);
        expect(r.errors).to.deep.equal([]);
        expect(r.result.chapters[1].title_page.text).to.equal('Глава первая\nПолдень');
        expect(r.result.chapters[1].title_page.image.prompt).to.equal(BOOK.chapters[1].title_page.image.prompt);
    });
    it('a scene by its real index: /chapters/1/scenes/0 is the first scene of the text', () => {
        const r = engine.applyPatches(BOOK, [{ op: 'replace', path: '/chapters/1/scenes/0/units/0/text', value: 'Он шёл быстро.' }]);
        expect(r.errors).to.deep.equal([]);
        expect(r.result.chapters[1].scenes[0].scene_id).to.equal('sc-00000021');
        expect(r.result.chapters[1].scenes[0].units[0].text).to.equal('Он шёл быстро.');
    });
    it('display_label / playback_order stay refused', () => {
        expect(engine.applyPatches(BOOK, [{ op: 'replace', path: '/chapters/1/display_label', value: 'X' }]).errors).to.have.length(1);
        expect(engine.applyPatches(BOOK, [{ op: 'replace', path: '/playback_order', value: [] }]).errors).to.have.length(1);
    });
});
