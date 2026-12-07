const { expect } = require('chai');
const fs = require('fs');
const path = require('path');
const os = require('os');
// Bind the booksRoot port + structure-detector BEFORE any book domain module
// loads (the package boundary no longer reads env at require time). Always use
// a fresh temp dir so tests never touch real books.
require('./vbook-test-bindings.cjs');
const config = require('../src/config/runtime-config');
const { configureBooksRoot } = require('@animastor/vbook-runtime/books-root');
config.BOOKS_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'vbook-unit-'));
configureBooksRoot(() => config.BOOKS_DIR);
const sd = require('@animastor/ai-analysis/tasks/structure-detector-deterministic');
// C19/C21.4: the AI-merge half (mergeAiDecisions/sanitizeStructure/mapToStructureChapters)
// physically lives in @animastor/ai-analysis/tasks/structure-analyzer — the suite pins it there.
const sa = require('@animastor/ai-analysis/tasks/structure-analyzer');
const parser = require('@animastor/parser');
const chapterUtils = require('../src/book/lazy-book/chapter-utils');
const lazyBook = require('../src/book/lazy-book');
const pipelineRunner = require('../src/services/agent/pipeline-runner');
const textUtils = require('../src/services/agent/text-utils');

// Test book fixture — mirrors the real import test file (title + author on
// one line, prologue with its own heading, three numbered chapters).
const BOOK = [
    'За пределами алгоритмов. С.А. Хабаров.',
    '',
    'Пролог. Мир на переломе эпох',
    '',
    'Первая половина XXI века стала временем стремительного научного прогресса. Искусственный интеллект научился решать задачи, которые ещё недавно считались исключительно человеческими. Биотехнологии приблизились к лечению неизлечимых болезней, робототехника изменила промышленность, а космические проекты вновь стали частью повседневной жизни.',
    'Но очень быстро чудеса перестали казаться чудесами. Люди привыкли к ним так же, как когда-то привыкли к электричеству, интернету и смартфонам.',
    'При этом сам мир не стал спокойнее. Военные конфликты продолжались, общества всё сильнее разделялись, а алгоритмы всё чаще определяли, какие новости увидит человек, во что он поверит и с кем окажется по одну сторону очередного спора.',
    '',
    'Глава 1. Земля',
    '',
    'Юра, инженер по искусственному интеллекту, всё чаще замечал странный парадокс: чем совершеннее становились технологии, тем реже человек пытался понять самого себя.',
    'Светлана, исследователь когнитивной инженерии, пришла к похожему выводу. Она изучала, как человек способен осознанно менять собственные мыслительные привычки и выходить за пределы автоматических реакций.',
    'Постепенно они поняли, что главная проблема будущего — не недостаток технологий. Главная проблема — научиться пользоваться ими, не теряя свободы мышления.',
    '',
    'Глава 2. Первый полёт',
    '',
    'Пока большинство людей спорило о будущем, небольшая группа инженеров, учёных и исследователей просто начала его строить.',
    'Настал день первого пилотируемого полёта.',
    'Юра улыбнулся.',
    '— Ну что… поехали?',
    '',
    'Глава 3. Процветание',
    '',
    'Прошли годы.',
    'Кольцевая станция превратилась в живой научный город, где технологии помогали человеку раскрывать собственные способности.',
].join('\n');

function candidateIds(text) {
    const ids = {};
    for (const c of sd.extractCandidates(text).candidates) ids[c.text] = c.id;
    return ids;
}

describe('structure-detector (v2)', () => {
    describe('buildDeterministicMap — classic book', () => {
        let map;
        before(() => { map = sd.buildDeterministicMap(BOOK); });

        it('extracts title and author from a "Title. Author" first line', () => {
            expect(map.title.text).to.equal('За пределами алгоритмов');
            expect(map.author.text).to.equal('С.А. Хабаров');
        });

        it('detects the prologue', () => {
            expect(map.hasPrologue).to.equal(true);
        });

        it('produces prologue + 3 chapters in order with correct types/numbers', () => {
            expect(map.segments.map(s => s.type)).to.deep.equal(['prologue', 'chapter', 'chapter', 'chapter']);
            expect(map.segments[0].title).to.equal('Мир на переломе эпох');
            expect(map.segments[1].title).to.equal('Земля');
            expect(map.segments[1].number).to.equal(1);
            expect(map.segments[2].title).to.equal('Первый полёт');
            expect(map.segments[2].number).to.equal(2);
            expect(map.segments[3].title).to.equal('Процветание');
            expect(map.segments[3].number).to.equal(3);
        });

        it('keeps offsets contiguous and covering the whole text', () => {
            expect(map.segments[0].startOffset).to.equal(0 + BOOK.indexOf('Пролог. Мир'));
            expect(map.segments[map.segments.length - 1].endOffset).to.equal(BOOK.length);
            for (let i = 1; i < map.segments.length; i++) {
                expect(map.segments[i].startOffset).to.equal(map.segments[i - 1].endOffset);
            }
        });

        it('does not split on dialogue lines or sentence-like lines', () => {
            const titles = map.segments.map(s => s.title);
            expect(titles).to.not.include('Настал день первого пилотируемого полёта.');
        });
    });

    describe('bare title line with a decorative trailing period (ba_1786339258534)', () => {
        // Реальный кейс: первая строка — ТОЛЬКО название с декоративной точкой
        // («За пределами алгоритмов.»), без автора на той же строке. До фикса
        // детерминированный детектор считал строку прозой (sentencePunctuation),
        // title оставался null → create.js не создавал главу-обложку.
        const BARE = [
            'За пределами алгоритмов.',
            '',
            'Пролог. Мир на переломе эпох',
            '',
            'Первая половина XXI века стала временем стремительного научного прогресса. Искусственный интеллект научился решать задачи, которые ещё недавно считались исключительно человеческими. Биотехнологии приблизились к лечению неизлечимых болезней, робототехника изменила промышленность, а космические проекты вновь стали частью повседневной жизни.',
            'Но очень быстро чудеса перестали казаться чудесами. Люди привыкли к ним так же, как когда-то привыкли к электричеству, интернету и смартфонам.',
            'При этом сам мир не стал спокойнее. Военные конфликты продолжались, общества всё сильнее разделялись, а алгоритмы всё чаще определяли, какие новости увидит человек, во что он поверит и с кем окажется по одну сторону очередного спора.',
            '',
            'Глава 1. Земля',
            '',
            'Юра, инженер по искусственному интеллекту, всё чаще замечал странный парадокс: чем совершеннее становились технологии, тем реже человек пытался понять самого себя.',
            'Светлана, исследователь когнитивной инженерии, пришла к похожему выводу. Она изучала, как человек способен осознанно менять собственные мыслительные привычки.',
            'Постепенно они поняли, что главная проблема будущего — не недостаток технологий.',
        ].join('\n');

        it('detects the title despite the decorative trailing period (stripped)', () => {
            const map = sd.buildDeterministicMap(BARE);
            expect(map.title.text).to.equal('За пределами алгоритмов');
            expect(map.author).to.equal(null);
        });

        it('still produces prologue + chapters structure', () => {
            const map = sd.buildDeterministicMap(BARE);
            expect(map.hasPrologue).to.equal(true);
            expect(map.segments.map(s => s.type)).to.deep.equal(['prologue', 'chapter']);
            expect(map.segments[0].title).to.equal('Мир на переломе эпох');
            expect(map.segments[1].title).to.equal('Земля');
            expect(map.segments[1].number).to.equal(1);
        });

        it('keeps the deterministic title when the LLM anchors it to the WRONG candidate', () => {
            // Реальный прогон: LLM ответил правильно, но привязал title к c1
            // (строка «Пролог…»), т.к. строка названия не попадала в payload.
            // sanitizeStructure должен отбросить неконсистентный якорь, а
            // детерминированный backbone — сохранить название.
            const ids = candidateIds(BARE);
            const wrongAnchor = {
                title: { text: 'За пределами алгоритмов', candidate_id: ids['Пролог. Мир на переломе эпох'], confidence: 0.98 },
                author: null,
                elements: [],
            };
            const map = sa.mergeAiDecisions(BARE, wrongAnchor);
            expect(map.title.text).to.equal('За пределами алгоритмов');
            expect(map.author).to.equal(null);
        });

        it('a short 2-word narrative opening ending in a period is NOT a title', () => {
            const t = 'Он проснулся.\n\nОн открыл глаза и посмотрел на часы. За окном светало, и город начинал свой шумный день.';
            const map = sd.buildDeterministicMap(t);
            expect(map.title).to.equal(null);
        });

        it('a multi-sentence narrative opening in one line is NOT a title (mid-line periods)', () => {
            const t = 'Он проснулся. Он встал и подошёл к окну.\n\nГород ещё спал, и только редкие фонари мерцали в предрассветной мгле. Так начинался этот долгий день.';
            const map = sd.buildDeterministicMap(t);
            expect(map.title).to.equal(null);
        });

        it('a line ending in ?/!/… is NOT treated as a decorative-period title (nothing stripped)', () => {
            // «Кто виноват?» на первой строке — не декоративная точка; регекс
            // `^[^.!?…,;:]*\.$` её не пропускает (нужна именно точка), поэтому
            // строка не становится названием и знак никогда не снимается.
            const t = 'Кто виноват?\n\nВсе счастливые семьи похожи друг на друга. Эта длинная первая глава продолжается и продолжается, чтобы строка стала уверенным кандидатом.';
            const map = sd.buildDeterministicMap(t);
            expect(map.title).to.equal(null);
        });
    });

    describe('universality — no forced structure', () => {
        it('poem without headings → single body segment, no title', () => {
            const poem = 'Тишина\n\nЛуна плывёт над спящею землёй,\nИ тихий ветер трогает листву.';
            const map = sd.buildDeterministicMap(poem);
            expect(map.title).to.equal(null);
            expect(map.segments.map(s => s.type)).to.deep.equal(['body']);
            expect(map.segments[0].title).to.equal(null);
        });

        it('few sentences → single body segment', () => {
            const frag = 'Она открыла дверь и вошла. В комнате пахло кофе. Кто-то ждал её у окна.';
            const map = sd.buildDeterministicMap(frag);
            expect(map.segments.map(s => s.type)).to.deep.equal(['body']);
        });

        it('title + direct text (no chapters) → title + body, no forced "Глава 1"', () => {
            const t = 'Зимний вечер\n\nСнег ложился на крыши домов. Город засыпал под тёплым одеялом тумана.';
            const map = sd.buildDeterministicMap(t);
            expect(map.title.text).to.equal('Зимний вечер');
            expect(map.segments.map(s => s.type)).to.deep.equal(['body']);
        });

        it('title and author on separate lines (with initials)', () => {
            const t = 'За пределами алгоритмов\n\nС.А. Хабаров\n\nПролог. Мир на переломе эпох\n\nТекст пролога, достаточно длинный, чтобы быть самостоятельным абзацем повествования без всякой другой структуры.';
            const map = sd.buildDeterministicMap(t);
            expect(map.title.text).to.equal('За пределами алгоритмов');
            expect(map.author.text).to.equal('С.А. Хабаров');
        });
    });

    describe('mergeAiDecisions', () => {
        it('merges "Глава N" + ALL-CAPS title line classified as SEPARATE chapters (import_1786345731767)', () => {
            // Реальный кейс: LLM классифицировал И "Глава 1", И заголовок
            // ALL-CAPS отдельной строкой как ОТДЕЛЬНЫЕ главы — первая получила
            // title '1' (число как заголовок), вторая — дубликат number. В итоге
            // intro-юнит "Глава 1\n1" («два раза единица»). Детерминированный
            // merge должен поглотить строку-продолжение как заголовок главы.
            const src = [
                'Михаил Афанасиевич Булгаков',
                '',
                'Мастер и Маргарита',
                '',
                'Глава 1',
                'НИКОГДА НЕ РАЗГОВАРИВАЙТЕ С НЕИЗВЕСТНЫМИ',
                '',
                'Однажды весною, в час небывало жаркого заката, в Москве, на Патриарших прудах, появились два гражданина. Первый из них, одетый в летнюю серенькую пару, был маленького роста, упитан, лыс, свою приличную шляпу пирожком нес в руке.',
                'Второй был плечистый, рыжеватый, вихрастый молодой человек в заломленной на затылок клетчатой кепке.',
                '— Позвольте, а вы кто такой? — сердито спросил Иван и, попятившись, спрятал молоток за спину.',
                '',
                'Глава 2',
                'ПОНТИЙ ПИЛАТ',
                '',
                'В белом плаще с кровавым подбоем, шаркающей кавалерийской походкой, ранним утром четырнадцатого числа весеннего месяца нисана в крытую колоннаду между двумя крыльями дворца Ирода Великого вышел прокуратор Иудеи Понтий Пилат.',
            ].join('\n');
            const ids = candidateIds(src);
            const ai = {
                title: { text: 'Мастер и Маргарита', candidate_id: ids['Мастер и Маргарита'], confidence: 0.98 },
                author: { text: 'Михаил Афанасиевич Булгаков', candidate_id: ids['Михаил Афанасиевич Булгаков'], confidence: 0.98 },
                elements: [
                    // LLM echoed the number as the title of "Глава 1"…
                    { candidate_id: ids['Глава 1'], kind: 'chapter', title: '1', number: 1, confidence: 0.95 },
                    // …and classified the ALL-CAPS title line as a SEPARATE chapter
                    // with a DUPLICATE number.
                    { candidate_id: ids['НИКОГДА НЕ РАЗГОВАРИВАЙТЕ С НЕИЗВЕСТНЫМИ'], kind: 'chapter', title: 'НИКОГДА НЕ РАЗГОВАРИВАЙТЕ С НЕИЗВЕСТНЫМИ', number: 1, confidence: 0.95 },
                    { candidate_id: ids['Глава 2'], kind: 'chapter', title: '2', number: 2, confidence: 0.95 },
                    { candidate_id: ids['ПОНТИЙ ПИЛАТ'], kind: 'chapter', title: 'ПОНТИЙ ПИЛАТ', number: 2, confidence: 0.95 },
                ],
            };
            const map = sa.mergeAiDecisions(src, ai);
            const chapters = map.segments.filter(s => s.type === 'chapter');
            expect(chapters.length).to.equal(2);
            expect(chapters.map(s => s.number)).to.deep.equal([1, 2]);
            expect(chapters[0].title).to.equal('НИКОГДА НЕ РАЗГОВАРИВАЙТЕ С НЕИЗВЕСТНЫМИ');
            expect(chapters[1].title).to.equal('ПОНТИЙ ПИЛАТ');
            expect(chapters[0].headerLine).to.equal('Глава 1');
            expect(chapters[1].headerLine).to.equal('Глава 2');
            // The intro unit text built from the merged map must NOT be "Глава 1\n1".
            const intro = chapterUtils.buildSegmentIntro(
                sa.mapToStructureChapters(map)[0], 'ru');
            expect(intro.text).to.equal('Глава 1\nНИКОГДА НЕ РАЗГОВАРИВАЙТЕ С НЕИЗВЕСТНЫМИ');
        });

        it('keeps multi-line headers merged when the LLM titles only the "Глава N" line (no duplicate segment)', () => {
            const src = [
                'Глава 1',
                'ЗЕМЛЯ',
                '',
                'Юра, инженер по искусственному интеллекту, всё чаще замечал странный парадокс: чем совершеннее становились технологии, тем реже человек пытался понять самого себя.',
                'Светлана, исследователь когнитивной инженерии, пришла к похожему выводу.',
            ].join('\n');
            const ids = candidateIds(src);
            const map = sa.mergeAiDecisions(src, {
                elements: [
                    // LLM merged the title into the "Глава N" line — the ALL-CAPS
                    // line below must NOT become a second chapter segment.
                    { candidate_id: ids['Глава 1'], kind: 'chapter', title: 'ЗЕМЛЯ', number: 1, confidence: 0.95 },
                    { candidate_id: ids['ЗЕМЛЯ'], kind: 'chapter', title: 'ЗЕМЛЯ', number: 1, confidence: 0.9 },
                ],
            });
            const chapters = map.segments.filter(s => s.type === 'chapter');
            expect(chapters.length).to.equal(1);
            expect(chapters[0].title).to.equal('ЗЕМЛЯ');
            expect(chapters[0].number).to.equal(1);
        });

        it('applies LLM decisions onto the deterministic backbone', () => {
            const ids = candidateIds(BOOK);
            const ai = {
                title: { text: 'За пределами алгоритмов', candidate_id: ids[BOOK.split('\n')[0]], confidence: 0.95 },
                author: { text: 'С.А. Хабаров', candidate_id: ids[BOOK.split('\n')[0]], confidence: 0.7 },
                elements: [
                    { candidate_id: ids['Пролог. Мир на переломе эпох'], kind: 'prologue', title: 'Мир на переломе эпох', confidence: 0.95 },
                    { candidate_id: ids['Глава 1. Земля'], kind: 'chapter', title: 'Земля', number: 1, confidence: 0.98 },
                    { candidate_id: ids['Глава 2. Первый полёт'], kind: 'chapter', title: 'Первый полёт', number: 2, confidence: 0.98 },
                    { candidate_id: ids['Глава 3. Процветание'], kind: 'chapter', title: 'Процветание', number: 3, confidence: 0.98 },
                ],
            };
            const map = sa.mergeAiDecisions(BOOK, ai);
            expect(map.title.text).to.equal('За пределами алгоритмов');
            expect(map.author.text).to.equal('С.А. Хабаров');
            expect(map.segments.map(s => s.type)).to.deep.equal(['prologue', 'chapter', 'chapter', 'chapter']);
            expect(map.segments.map(s => s.title)).to.deep.equal(['Мир на переломе эпох', 'Земля', 'Первый полёт', 'Процветание']);
            expect(map.segments.every(s => s.source === 'ai')).to.equal(true);
        });
    });

    describe('hallucination guard', () => {
        it('rejects invented title/author/elements and keeps the deterministic map', () => {
            const ids = candidateIds(BOOK);
            const poison = {
                title: { text: 'На этой странице нет никакой книги', confidence: 0.99 },
                author: { text: '999 не существует', confidence: 0.9 },
                elements: [
                    { candidate_id: 'c999', kind: 'chapter', title: 'Выдуманная глава', number: 1, confidence: 0.99 },
                    { candidate_id: ids['Глава 1. Земля'], kind: 'chapter', title: '', number: 9999, confidence: 0.2 },
                    { candidate_id: ids['Глава 2. Первый полёт'], kind: 'heading', confidence: 0.9 },
                    { candidate_id: ids['Глава 3. Процветание'], kind: 'chapter', title: 'Процветание', number: 3, confidence: 0.95 },
                ],
            };
            const map = sa.mergeAiDecisions(BOOK, poison);
            expect(map.title.text).to.equal('За пределами алгоритмов');
            expect(map.author.text).to.equal('С.А. Хабаров');
            const segs = map.segments.map(s => s.title);
            expect(segs).to.include('Земля');
            expect(segs).to.include('Процветание');
        });

        it('keeps an element with an empty title (titleless chapter) instead of dropping the boundary', () => {
            const ids = candidateIds(BOOK);
            const map = sa.mergeAiDecisions(BOOK, {
                elements: [
                    { candidate_id: ids['Глава 1. Земля'], kind: 'chapter', title: '', number: 1, confidence: 0.95 },
                    { candidate_id: ids['Глава 2. Первый полёт'], kind: 'chapter', title: '', number: 2, confidence: 0.95 },
                ],
            });
            const titles = map.segments.map(s => s.title);
            expect(titles).to.include('Земля');
            expect(titles).to.include('Первый полёт');
            expect(map.segments.filter(s => s.type === 'chapter').length).to.be.at.least(2);
        });

        it('rejects a hallucinated author anchored to the title line (no author in source)', () => {
            const ids = candidateIds(BOOK);
            const titleLine = BOOK.split('\n')[0]; // "За пределами алгоритмов. С.А. Хабаров."
            const hallucinated = {
                title: { text: 'За пределами алгоритмов', candidate_id: ids[titleLine], confidence: 0.95 },
                // LLM invented an author and anchored it to the SAME line as the
                // title — the line text does not contain the author name.
                author: { text: 'Пётр Иванов', candidate_id: ids[titleLine], confidence: 0.8 },
                elements: [],
            };
            const map = sa.mergeAiDecisions(BOOK, hallucinated);
            // Deterministic backbone detected the REAL author from the line split.
            expect(map.title.text).to.equal('За пределами алгоритмов');
            expect(map.author.text).to.equal('С.А. Хабаров');
        });

        it('rejects an invented author when the book has no author at all', () => {
            const noAuthorBook = 'За пределами алгоритмов\n\nПролог. Мир на переломе эпох\n\nПервая половина XXI века стала временем стремительного научного прогресса. Искусственный интеллект научился решать задачи, которые ещё недавно считались исключительно человеческими. Биотехнологии приблизились к лечению неизлечимых болезней, робототехника изменила промышленность, а космические проекты вновь стали частью повседневной жизни.\nНо очень быстро чудеса перестали казаться чудесами. Люди привыкли к ним так же, как когда-то привыкли к электричеству, интернету и смартфонам.\nПри этом сам мир не стал спокойнее. Военные конфликты продолжались, общества всё сильнее разделялись, а алгоритмы всё чаще определяли, какие новости увидит человек, во что он поверит и с кем окажется по одну сторону очередного спора.';
            const ids = candidateIds(noAuthorBook);
            const hallucinated = {
                title: { text: 'За пределами алгоритмов', candidate_id: ids['За пределами алгоритмов'], confidence: 0.95 },
                author: { text: 'С.А. Хабаров', candidate_id: ids['За пределами алгоритмов'], confidence: 0.8 },
                elements: [],
            };
            const map = sa.mergeAiDecisions(noAuthorBook, hallucinated);
            expect(map.title.text).to.equal('За пределами алгоритмов');
            expect(map.author).to.equal(null);
        });

        it('keeps author when the line is a real "Title. Author" one-liner', () => {
            const ids = candidateIds(BOOK);
            const titleLine = BOOK.split('\n')[0];
            const map = sa.mergeAiDecisions(BOOK, {
                title: { text: 'За пределами алгоритмов', candidate_id: ids[titleLine], confidence: 0.95 },
                author: { text: 'С.А. Хабаров', candidate_id: ids[titleLine], confidence: 0.8 },
                elements: [],
            });
            expect(map.author.text).to.equal('С.А. Хабаров');
        });

        it('sanitizeStructure drops a title that looks like a full sentence', () => {
            const ids = candidateIds(BOOK);
            const out = sa.sanitizeStructure({
                title: { text: 'Это слишком длинное предложение, чтобы быть названием книги вообще', confidence: 0.99 },
                elements: [],
            }, sd.extractCandidates(BOOK).candidates);
            expect(out.title).to.equal(undefined);
        });

        it('sanitizeStructure nulls a bare-number chapter title equal to its number (import_1786345731767)', () => {
            const src = 'Глава 1\nНИКОГДА НЕ РАЗГОВАРИВАЙТЕ С НЕИЗВЕСТНЫМИ\n\nОднажды весною, в час небывало жаркого заката, в Москве, на Патриарших прудах, появились два гражданина. Первый из них, одетый в летнюю серенькую пару, был маленького роста, упитан, лыс.';
            const ids = candidateIds(src);
            const out = sa.sanitizeStructure({
                elements: [
                    { candidate_id: ids['Глава 1'], kind: 'chapter', title: '1', number: 1, confidence: 0.95 },
                    { candidate_id: ids['НИКОГДА НЕ РАЗГОВАРИВАЙТЕ С НЕИЗВЕСТНЫМИ'], kind: 'chapter', title: 'ПОНТИЙ ПИЛАТ', number: 2, confidence: 0.95 },
                ],
            }, sd.extractCandidates(src).candidates);
            expect(out.elements[0].title).to.equal(null);
            expect(out.elements[0].number).to.equal(1);
            expect(out.elements[1].title).to.equal('ПОНТИЙ ПИЛАТ');
        });
    });

    describe('splitIntoChapters (lazy-book integration)', () => {
        it('prologue is chapter index 0 with type/label/number fields', () => {
            const chapters = parser.splitIntoChapters(BOOK);
            expect(chapters.length).to.equal(4);
            expect(chapters[0].type).to.equal('prologue');
            expect(chapters[0].number).to.equal(null);
            expect(chapters[1].type).to.equal('chapter');
            expect(chapters[1].number).to.equal(1);
            expect(chapters[1].title).to.equal('Земля');
            // legacy contract intact
            expect(chapters[0].startOffset).to.be.a('number');
            expect(chapters[0].length).to.be.above(0);
            // contiguous coverage
            expect(chapters[chapters.length - 1].endOffset).to.equal(BOOK.length);
        });

        it('unstructured text → single chapter', () => {
            const frag = 'Она открыла дверь и вошла. В комнате пахло кофе. Кто-то ждал её у окна.';
            expect(parser.splitIntoChapters(frag).length).to.equal(1);
        });
    });

    describe('createFromAnalysis integration (v2 chapter materialization)', () => {
        let bookId;
        before(() => {
            const draft = lazyBook.createDraftBook(BOOK, lazyBook.SourceType.TXT, 'test.txt');
            bookId = draft.bookId;
            const map = sd.buildDeterministicMap(BOOK);
            const structure = {
                title: map.title.text,
                author: map.author.text,
                has_prologue: map.hasPrologue,
                has_epilogue: map.hasEpilogue,
                parts: map.parts,
                chapters: sa.mapToStructureChapters(map),
                segments: map.segments,
                country: null,
                epoch: null,
            };
            let offset = map.segments[0].startOffset;
            for (let i = 0; i < map.segments.length; i++) {
                const win = pipelineRunner.getWindowText(BOOK, [], [], i, offset, 3, { chapterMap: map.segments });
                const scenes = textUtils.buildFallbackScenes(win.fullChapter);
                if (i === 0) {
                    lazyBook.createFromAnalysis(bookId, {
                        characters: [], locations: [], mentions: {},
                        scenes, chapterTitle: win.chapterTitle, maxScenes: 3, structure,
                    });
                } else {
                    lazyBook.appendToBook(bookId, {
                        characters: [], locations: [], mentions: {},
                        scenes, maxScenes: 3, chapterTitle: win.chapterTitle, chapterIndex: i, structure,
                    });
                }
                offset = win.currentOffset;
            }
        });

        it('writes title/author/has_prologue into book.json', () => {
            const bm = JSON.parse(fs.readFileSync(lazyBook.getBookMetaPath(lazyBook.getBookDir(bookId)), 'utf8'));
            expect(bm.title).to.equal('За пределами алгоритмов');
            expect(bm.author).to.equal('С.А. Хабаров');
            expect(bm.structure.has_prologue).to.equal(true);
        });

        it('creates cover + prologue(index 0) + 3 chapters, each as its own JSON with a typography intro', () => {
            const chDir = lazyBook.getChapterDir(lazyBook.getBookDir(bookId));
            const files = fs.readdirSync(chDir).filter(f => f.endsWith('.json')).sort();
            const chapters = files.map(f => JSON.parse(fs.readFileSync(path.join(chDir, f), 'utf8')));

            const cover = chapters.find(c => c.type === 'cover');
            expect(cover).to.exist;
            const coverUnit = cover.scenes[0].units[0];
            expect(coverUnit.type).to.equal('typography');
            expect(coverUnit.text).to.contain('За пределами алгоритмов');
            expect(coverUnit.text).to.contain('С.А. Хабаров');
            // Typography prompt carries the page text; video.action copies it
            expect(coverUnit.image.prompt).to.contain('За пределами алгоритмов');
            expect(coverUnit.video.action).to.equal(coverUnit.image.prompt);

            const prologue = chapters.find(c => c.type === 'prologue');
            expect(prologue.chapter_index).to.equal(0);
            expect(prologue.chapter_title).to.equal('Пролог');
            const prologueUnit = prologue.scenes[0].units[0];
            expect(prologueUnit.type).to.equal('typography');
            expect(prologueUnit.text).to.equal('Пролог\nМир на переломе эпох');
            // Typography prompt: English-only instructions + delimited content block
            // (exact format is locked — no Russian inside the instructions, no dups).
            expect(prologueUnit.image.prompt).to.equal(
                'title page typography, soviet book style, vertical full-page composition, centered text layout, image quality: high detail, crisp lettering, sharp focus. text on the page: "Пролог\nМир на переломе эпох"'
            );
            // video.action copies image.prompt on typography units
            expect(prologueUnit.video.action).to.equal(prologueUnit.image.prompt);

            const numbered = chapters.filter(c => c.type === 'chapter').sort((a, b) => a.chapter_index - b.chapter_index);
            expect(numbered.length).to.equal(3);
            expect(numbered.map(c => c.chapter_title)).to.deep.equal(['Земля', 'Первый полёт', 'Процветание']);
            expect(numbered.map(c => c.chapter_index)).to.deep.equal([1, 2, 3]);
            for (const ch of numbered) {
                const unit = ch.scenes[0].units[0];
                expect(unit.type).to.equal('typography');
                // video.action always copies image.prompt on typography units
                expect(unit.video.action).to.equal(unit.image.prompt);
            }
            expect(numbered[0].scenes[0].units[0].text).to.equal('Глава 1\nЗемля');
            expect(numbered[0].scenes[0].units[0].image.prompt).to.contain('Глава 1');
            expect(numbered[0].scenes[0].units[0].image.prompt).to.contain('Земля');
        });
    });

    describe('surname-frequency check (character vs author)', () => {
        it('splits a no-separator "Title ФИО" first line', () => {
            const t = 'За пределами алгоритмов С. А. Хабаров\n\nПролог. Мир на переломе эпох\n\n' +
                'Первая половина XXI века стала временем стремительного научного прогресса. Искусственный интеллект научился решать задачи, которые ещё недавно считались исключительно человеческими. Биотехнологии приблизились к лечению неизлечимых болезней, робототехника изменила промышленность.';
            const map = sd.buildDeterministicMap(t);
            expect(map.title.text).to.equal('За пределами алгоритмов');
            expect(map.author.text).to.equal('С. А. Хабаров');
        });

        it('splits a no-separator line with glued initials', () => {
            const t = 'За пределами алгоритмов С.А. Хабаров\n\nПролог. Мир на переломе эпох\n\n' +
                'Первая половина XXI века стала временем стремительного научного прогресса. Искусственный интеллект научился решать задачи, которые ещё недавно считались исключительно человеческими.';
            const map = sd.buildDeterministicMap(t);
            expect(map.title.text).to.equal('За пределами алгоритмов');
            expect(map.author.text).to.equal('С.А. Хабаров');
        });

        it('rejects an author whose surname appears in the narrative (character)', () => {
            // "Жизнь Хабарова" — the surname sits INSIDE the title text AND
            // appears in the narrative: it is a character, not an author. The
            // narrative paragraph is long enough to make the line a confident
            // title.
            const t = 'Жизнь Хабарова\n\nХабаров открыл глаза. Хабаров не помнил, как оказался здесь. Доктор Хабаров, известный нейрохирург, присел на край кровати и долго молчал, не зная, с чего начать разговор.';
            const map = sd.buildDeterministicMap(t);
            expect(map.title.text).to.equal('Жизнь Хабарова');
            expect(map.author).to.equal(null);
        });

        it('keeps an author whose surname is absent from the narrative', () => {
            const t = 'За пределами алгоритмов\n\nС.А. Хабаров\n\nПролог. Мир на переломе эпох\n\n' +
                'Первая половина XXI века стала временем стремительного научного прогресса. Искусственный интеллект научился решать задачи, которые ещё недавно считались исключительно человеческими. Никто не знал, куда заведёт этот путь.';
            const map = sd.buildDeterministicMap(t);
            expect(map.author.text).to.equal('С.А. Хабаров');
        });

        it('handles Russian declension when counting the surname', () => {
            expect(sd._countSurnameInText('Хабаров улыбнулся. Рядом стоял сын Хабарова.', 'Хабаров')).to.equal(2);
            expect(sd._countSurnameInText('книга о Хабарове и его открытиях', 'Хабаров')).to.equal(1);
            expect(sd._countSurnameInText('Обычный текст без фамилий.', 'Хабаров')).to.equal(0);
        });

        it('mergeAiDecisions drops an agent author whose surname appears in the narrative', () => {
            const src = 'За пределами алгоритмов. С.А. Хабаров.\n\nПролог\n\nХабаров пришёл в себя. Хабаров не помнил вчерашнего вечера. Инспектор Хабаров достал блокнот.';
            const ids = candidateIds(src);
            const ai = {
                title: { text: 'За пределами алгоритмов', candidate_id: ids[src.split('\n')[0]], confidence: 0.95 },
                author: { text: 'С.А. Хабаров', candidate_id: ids[src.split('\n')[0]], confidence: 0.8 },
                elements: [],
            };
            const map = sa.mergeAiDecisions(src, ai);
            // The author is dropped, and the CLEAN split title survives (not the
            // whole line with the character name glued to it).
            expect(map.author).to.equal(null);
            expect(map.title.text).to.equal('За пределами алгоритмов');
        });

        it('no-initials "Title Имя Фамилия" is NOT split deterministically (name may be inside the title)', () => {
            // "За пределами алгоритмов Иван Петров" — two name words without
            // initials. The deterministic path deliberately requires an initial
            // (otherwise "Жизнь Хабарова" would split into Жизнь + Хабарова).
            // The LLM path handles name+surname; here the whole line is a title.
            const t = 'За пределами алгоритмов Иван Петров\n\nПролог. Мир на переломе эпох\n\nПервая половина XXI века стала временем стремительного научного прогресса. Искусственный интеллект научился решать задачи, которые ещё недавно считались исключительно человеческими.';
            const map = sd.buildDeterministicMap(t);
            expect(map.title.text).to.equal('За пределами алгоритмов Иван Петров');
            expect(map.author).to.equal(null);
        });

        it('keeps an agent author whose surname never appears in the narrative', () => {
            const ids = candidateIds(BOOK);
            const titleLine = BOOK.split('\n')[0];
            const map = sa.mergeAiDecisions(BOOK, {
                title: { text: 'За пределами алгоритмов', candidate_id: ids[titleLine], confidence: 0.95 },
                author: { text: 'С.А. Хабаров', candidate_id: ids[titleLine], confidence: 0.8 },
                elements: [],
            });
            expect(map.author.text).to.equal('С.А. Хабаров');
        });
    });

    describe('chapter-template learning (Мастер и Маргарита style)', () => {
        // Русское издание: автор первой строкой, название ниже, "Глава N" +
        // ALL-CAPS заголовок отдельной строкой, афиша внутри главы, диапазон
        // годов в конце книги.
        const MIM = [
            'Михаил Афанасиевич Булгаков',
            '',
            'Мастер и Маргарита',
            '',
            'ЧАСТЬ ПЕРВАЯ',
            '',
            'Глава 1',
            'НИКОГДА НЕ РАЗГОВАРИВАЙТЕ С НЕИЗВЕСТНЫМИ',
            '',
            'Однажды весною, в час небывало жаркого заката, в Москве, на Патриарших прудах, появились два гражданина. Первый из них, одетый в летнюю серенькую пару, был маленького роста, упитан, лыс, свою приличную шляпу пирожком нёс в руке, а на хорошо выбритом лице его помещались сверхъестественных размеров очки в чёрной роговой оправе.',
            'Второй был плечистый, рыжеватый, вихрастый молодой человек в заломленной на затылок клетчатой кепке — из-под неё выбивался белый, очень высокий чуб.',
            '— Позвольте, а вы кто такой? — сердито спросил Иван и, попятившись, спрятал молоток за спину.',
            '',
            'Глава 10',
            'ВЕСТИ ИЗ ЯЛТЫ',
            '',
            'ПРОФЕССОР ВОЛАНД',
            'В тот же день, к вечеру, в Москве распространилась весть о том, что сеанс чёрной магии окончился скандалом, а столица потрясена небывалым происшествием.',
            '',
            'Глава 30',
            'ПОРА! ПОРА!',
            '',
            '— Ты меня отпускаешь уже? — прошептал мастер. — Нет, я подожду тебя, и мы уйдём вместе.',
            '',
            'ЭПИЛОГ',
            '',
            'В течение многих лет, во всех концах страны, произносились разговоры о нечистой силе, появившейся в Москве. Люди рассказывали, что никакой нечистой силы не было вовсе.',
            '',
            '1929 — 1940',
        ].join('\n');

        let map;
        before(() => { map = sd.buildDeterministicMap(MIM); });

        it('inverted title page: author on first line, title below', () => {
            expect(map.title.text).to.equal('Мастер и Маргарита');
            expect(map.author.text).to.equal('Михаил Афанасиевич Булгаков');
        });

        it('detects the epilogue', () => {
            expect(map.hasEpilogue).to.equal(true);
        });

        it('parts are decorative — no part segments', () => {
            expect(map.segments.filter(s => s.type === 'part').length).to.equal(0);
        });

        it('multi-line headers merge: keyword line + ALL-CAPS title line, even with comma/!', () => {
            const byHeader = Object.fromEntries(map.segments.map(s => [s.headerLine, s]));
            expect(byHeader['Глава 1'].title).to.equal('НИКОГДА НЕ РАЗГОВАРИВАЙТЕ С НЕИЗВЕСТНЫМИ');
            expect(byHeader['Глава 10'].title).to.equal('ВЕСТИ ИЗ ЯЛТЫ');
            expect(byHeader['Глава 30'].title).to.equal('ПОРА! ПОРА!');
        });

        it('template fires: poster text without a keyword is not a chapter', () => {
            // "ПРОФЕССОР ВОЛАНД" is an interior poster inside Глава 10 — the
            // chapter template ("Глава N" + ALL-CAPS title) proves it is not a
            // boundary, so it must NOT appear as a headerLine.
            const headers = map.segments.map(s => s.headerLine);
            expect(headers).to.not.include('ПРОФЕССОР ВОЛАНД');
            expect(map.segments.filter(s => s.type === 'chapter').length).to.equal(3);
        });

        it('date range at the end of the book is not a chapter', () => {
            const headers = map.segments.map(s => s.headerLine);
            expect(headers).to.not.include('1929 — 1940');
        });

        it('chapter numbers continue in reading order', () => {
            const chapters = map.segments.filter(s => s.type === 'chapter');
            expect(chapters.map(s => s.number)).to.deep.equal([1, 2, 3]);
        });

        it('far-away multi-line poster (real MiM aфиша) is still dropped', () => {
            // Реальная афиша Мастера и Маргариты: постер "ПРОФЕССОР ВОЛАНД"
            // стоит НЕ рядом с "Глава N" (в реальной книге — 28 строк ниже),
            // а за ним идёт вторая короткая строка афиши (не абзац, без точки).
            // Признак (a) не сработает, но (b) — многострочный постер — должен.
            const poster = [
                'Глава 1',
                'ПЕРВАЯ ГЛАВА',
                '',
                'Утро началось с дождя. Город ещё спал, когда раздался первый звонок. На столе остывал чай, а за окном медленно светлело небо.',
                'К полудню тучи рассеялись, и солнце залило улицы. Люди выходили из домов, щурились и улыбались друг другу.',
                'Вечером вновь пошёл дождь, но это уже никого не волновало — день удался. И только в театре Варьете готовились к вечернему представлению.',
                'Варенуха, отойдя от афиши, наброшенной им на макет, полюбовался на неё и приказал кассирше продавать билеты, не глядя на звонки.',
                'Кассирша, выслушав приказание, захлопотала и понеслась в кассу, а Варенуха, потирая руки, заглянул в будку, где уже собиралась публика.',
                '',
                'Сегодня и ежедневно в театре Варьете сверх программы:',
                '',
                'ПРОФЕССОР ВОЛАНД',
                '',
                'Сеансы черной магии с полным ее разоблачением',
                '',
                'Варенуха, отойдя от афиши, наброшенной им на макет, полюбовался на неё. Всё было в порядке.',
                'Он приказал кассирше не задерживать публику и сам вышел на улицу, где уже толпился народ.',
                '',
                'Глава 2',
                'ВТОРАЯ ГЛАВА',
                '',
                'Наутро город выглядел иначе. Вчерашний дождь смыл пыль, и воздух стал прозрачным, как стекло.',
                'Они встретились на вокзале ровно в девять. Поезд уже подавали, и проводница нетерпеливо поглядывала на часы.',
            ].join('\n');
            const m = sd.buildDeterministicMap(poster);
            const headers = m.segments.map(s => s.headerLine);
            expect(headers).to.not.include('ПРОФЕССОР ВОЛАНД');
            expect(headers).to.not.include('Сеансы черной магии с полным ее разоблачением');
            expect(m.segments.filter(s => s.type === 'chapter').length).to.equal(2);
        });

        it('mixed-style book: a far-away unkeyworded section stays a chapter (distance-scoped drop)', () => {
            // Первые главы — keyword-style ("Глава 1" + ALL-CAPS). Позже в книге
            // идёт НЕнумерованная секция далеко от заголовка предыдущей главы
            // — постер-фильтр не должен её проглотить (она не "приклеена" к
            // keyword-заголовку).
            const mixed = [
                'Глава 1',
                'ПЕРВЫЙ ДЕНЬ',
                '',
                'Утро началось с дождя. Город ещё спал, когда раздался первый звонок. На столе остывал чай, а за окном медленно светлело небо.',
                'К полудню тучи рассеялись, и солнце залило улицы. Люди выходили из домов, щурились и улыбались друг другу.',
                'Вечером вновь пошёл дождь, но это уже никого не волновало — день удался.',
                '',
                'Глава 2',
                'ВТОРОЙ ДЕНЬ',
                '',
                'Наутро город выглядел иначе. Вчерашний дождь смыл пыль, и воздух стал прозрачным, как стекло.',
                'Они встретились на вокзале ровно в девять. Поезд уже подавали, и проводница нетерпеливо поглядывала на часы.',
                'Разговор не клеился, но молчание было тёплым и совсем не тягостным.',
                '',
                'ВМЕСТО ЭПИЛОГА',
                '',
                'Прошло десять лет. Те, кто помнил те два дня, рассказывали о них по-разному, но сходились в главном: всё началось с дождя.',
                'Город изменился, люди изменились, и только старый вокзал стоял на прежнем месте.',
                'История не закончилась — она просто стала чьей-то памятью.',
            ].join('\n');
            const m = sd.buildDeterministicMap(mixed);
            const headers = m.segments.map(s => s.headerLine);
            // Постер-фильтр (template) сработал для "Глава 1/2", но дальняя
            // ненумерованная секция сохранилась как отдельная глава.
            expect(headers).to.include('ВМЕСТО ЭПИЛОГА');
            expect(m.segments.filter(s => s.type === 'chapter').length).to.equal(3);
        });

        it('without the template (no keyword chapters) standalone ALL-CAPS lines still split', () => {
            // Книга без слова "Глава": ALL-CAPS заголовки сами по себе — границы.
            const plain = 'Начало истории. Первые строки этого романа о том, как всё начиналось и что произошло дальше.\n\n' +
                'ПЕРВАЯ ЧАСТЬ\n\nТекст первой части этого романа, достаточно длинный, чтобы считаться уверенным абзацем повествования о событиях того времени.\n\n' +
                'ВТОРАЯ ЧАСТЬ\n\nТекст второй части, тоже длинный и самостоятельный, рассказывает о том, что случилось потом с героями этой истории.';
            const m = sd.buildDeterministicMap(plain);
            const chapters = m.segments.filter(s => s.type === 'chapter');
            expect(chapters.length).to.be.at.least(2);
            expect(chapters[0].title).to.equal('ПЕРВАЯ ЧАСТЬ');
        });
    });

    describe('inverted title page with initials author (С.А. Хабаров)', () => {
        // Реальный кейс ba_1786022092582: автор первой строкой (инициалы +
        // фамилия — 2 токена), название ниже с декоративной точкой.
        const INVERTED = [
            'С.А. Хабаров',
            '',
            'За пределами алгоритмов.',
            '',
            'Пролог. Мир на переломе эпох',
            '',
            'Первая половина XXI века стала временем стремительного научного прогресса. Искусственный интеллект научился решать задачи, которые ещё недавно считались исключительно человеческими. Биотехнологии приблизились к лечению неизлечимых болезней, робототехника изменила промышленность, а космические проекты вновь стали частью повседневной жизни.',
            'Но очень быстро чудеса перестали казаться чудесами. Люди привыкли к ним так же, как когда-то привыкли к электричеству, интернету и смартфонам.',
            '',
            'Глава 1. Земля',
            '',
            'Юра, инженер по искусственному интеллекту, всё чаще замечал странный парадокс: чем совершеннее становились технологии, тем реже человек пытался понять самого себя.',
            'Светлана, исследователь когнитивной инженерии, пришла к похожему выводу. Она изучала, как человек способен осознанно менять собственные мыслительные привычки.',
        ].join('\n');

        it('initials+surname first line is the AUTHOR, the title line below wins (trailing period stripped)', () => {
            const map = sd.buildDeterministicMap(INVERTED);
            expect(map.title.text).to.equal('За пределами алгоритмов');
            expect(map.author.text).to.equal('С.А. Хабаров');
            expect(map.hasPrologue).to.equal(true);
            expect(map.segments[0].title).to.equal('Мир на переломе эпох');
        });

        it('a two-word title without initials is NOT misread as an author', () => {
            const t = 'Анна Каренина\n\nВсе счастливые семьи похожи друг на друга, каждая несчастливая семья несчастлива по-своему. Всё смешалось в доме Облонских, и этот длинный абзац делает первую строку уверенным названием.';
            const map = sd.buildDeterministicMap(t);
            expect(map.title.text).to.equal('Анна Каренина');
            expect(map.author).to.equal(null);
        });

        it('mergeAiDecisions anchors an LLM title that drops the trailing period', () => {
            const ids = candidateIds(INVERTED);
            const titleLine = 'За пределами алгоритмов.';
            const ai = {
                // LLM вернула название БЕЗ декоративной точки — якорь должен
                // найтись через нормализацию пунктуации, а не быть выброшенным.
                title: { text: 'За пределами алгоритмов', candidate_id: ids[titleLine], confidence: 0.95 },
                author: { text: 'С.А. Хабаров', candidate_id: ids['С.А. Хабаров'], confidence: 0.9 },
                elements: [],
            };
            const map = sa.mergeAiDecisions(INVERTED, ai);
            expect(map.title.text).to.equal('За пределами алгоритмов');
            expect(map.author.text).to.equal('С.А. Хабаров');
        });

        it('sanitizeStructure anchors title line_text without the trailing period', () => {
            const out = sa.sanitizeStructure({
                title: { text: 'За пределами алгоритмов', line_text: 'За пределами алгоритмов', confidence: 0.95 },
                elements: [],
            }, sd.extractCandidates(INVERTED).candidates);
            expect(out.title.text).to.equal('За пределами алгоритмов');
        });

        it('only the trailing PERIOD is stripped — meaningful ?/!/… in a title survives', () => {
            const t = 'А.И. Герцен\n\nКто виноват?\n\nВсе счастливые семьи похожи друг на друга. Этот длинный абзац повествования нужен, чтобы вторая строка осталась уверенным кандидатом на название, а не прозой.';
            const map = sd.buildDeterministicMap(t);
            expect(map.title.text).to.equal('Кто виноват?');
            expect(map.author.text).to.equal('А.И. Герцен');
        });

        it('epigraph attribution above a title is treated as an inverted title page (documented trade-off)', () => {
            // «К. Симонов» + название — структурно неотличимо от инвертированного
            // титула; детерминированный путь даёт автор+название (название
            // восстанавливается корректно), LLM-мерж может переопределить автора.
            const t = 'К. Симонов\n\nМоя книга\n\nЭто длинный абзац первой главы, достаточно большой, чтобы быть уверенным повествованием после титульных строк.';
            const map = sd.buildDeterministicMap(t);
            expect(map.title.text).to.equal('Моя книга');
            expect(map.author.text).to.equal('К. Симонов');
        });
    });

    describe('buildSegmentIntro (typography scenes)', () => {
        it('prologue → «Пролог» + title, narrator-voiced', () => {
            const intro = chapterUtils.buildSegmentIntro(
                { type: 'prologue', title: 'Мир на переломе эпох', number: null, label: 'Пролог' }, 'ru');
            expect(intro.text).to.equal('Пролог\nМир на переломе эпох');
            expect(intro.scene_title).to.equal('Пролог');
        });

        it('chapter → «Глава N» + title', () => {
            const intro = chapterUtils.buildSegmentIntro(
                { type: 'chapter', title: 'Земля', number: 1, label: 'Глава' }, 'ru');
            expect(intro.text).to.equal('Глава 1\nЗемля');
        });

        it('never renders «Глава 1\n1» when the title is the bare number (import_1786345731767)', () => {
            // LLM-артефакт: title '1' при number 1 — число, повторённое как
            // заголовок. Юнит должен быть «Глава 1», а не «Глава 1\n1»
            // («два раза единица»).
            const intro = chapterUtils.buildSegmentIntro(
                { type: 'chapter', title: '1', number: 1, label: 'Глава' }, 'ru');
            expect(intro.text).to.equal('Глава 1');
            expect(intro.text).to.not.contain('Глава 1\n1');
        });

        it('keeps a real multi-digit title that is not the chapter number', () => {
            // «Глава 1984» — заголовок 1984 не равен number, остаётся.
            const intro = chapterUtils.buildSegmentIntro(
                { type: 'chapter', title: '1984', number: 1, label: 'Глава' }, 'ru');
            expect(intro.text).to.equal('Глава 1\n1984');
        });

        it('body/poem → null (no forced title card)', () => {
            expect(chapterUtils.buildSegmentIntro({ type: 'body', title: null }, 'ru')).to.equal(null);
        });

        it('english chapter label', () => {
            const intro = chapterUtils.buildSegmentIntro(
                { type: 'chapter', title: 'Earth', number: 1, label: 'Chapter' }, 'en');
            expect(intro.text).to.equal('Chapter 1\nEarth');
        });
    });

    describe('buildTypographyPagePrompt (typography image prompt + video action)', () => {
        const BASE = 'title page typography, soviet book style, vertical full-page composition, centered text layout';

        it('builds English instructions + a delimited page-content block, no duplication', () => {
            const p = chapterUtils.buildTypographyPagePrompt('Пролог\nМир на переломе эпох', BASE);
            expect(p).to.equal(
                'title page typography, soviet book style, vertical full-page composition, centered text layout, image quality: high detail, crisp lettering, sharp focus. text on the page: "Пролог\nМир на переломе эпох"'
            );
        });

        it('keeps instructions English-only: the page content is the only Russian text', () => {
            const p = chapterUtils.buildTypographyPagePrompt('Пролог\nМир на переломе эпох', BASE);
            const instructions = p.split('text on the page:')[0];
            // No Cyrillic anywhere outside the content block
            expect(instructions).to.match(/^[\x00-\x7F]*$/);
        });

        it('still yields instructions (with quality) when there is no page text', () => {
            expect(chapterUtils.buildTypographyPagePrompt('', 'Chapter 1 title page typography, book style'))
                .to.equal('Chapter 1 title page typography, book style, image quality: high detail, crisp lettering, sharp focus');
            expect(chapterUtils.buildTypographyPagePrompt(null, 'cover typography'))
                .to.equal('cover typography, image quality: high detail, crisp lettering, sharp focus');
        });

        it('escapes double quotes in the page text', () => {
            const p = chapterUtils.buildTypographyPagePrompt('"Глава 1" Земля', 'title page');
            expect(p).to.include("text on the page: \"'Глава 1' Земля\"");
        });

        it('maps stored style tokens to English descriptors', () => {
            expect(chapterUtils.typographyStyleDescriptor('soviet_book_page')).to.equal('soviet book style');
            expect(chapterUtils.typographyStyleDescriptor('cover')).to.equal('book cover');
            expect(chapterUtils.typographyStyleDescriptor('custom_style')).to.equal('custom style');
        });
    });
});

// ── VBook v5, step 1: number as written, parts, body ─────────────────────
// docs: architecture/VBOOK_FORMAT_V5.md §7. Additive to v4: `number` keeps
// its reading-order meaning; `number_text` is the book's own number.
describe('structure-detector — v5 step 1 (number_text, parts, body)', () => {
    const P = 'Он шёл долго и упорно по пыльной дороге, не замечая ничего вокруг себя, и думал о том, что будет завтра, когда всё закончится.\n'
        + 'Вечером он пришёл в город и остановился у старого дома, где когда-то жил его отец.';
    const EN_P = 'He walked for a long time along the dusty road, noticing nothing around him and thinking about what tomorrow would bring.\n'
        + 'In the evening he reached the town and stopped at the old house where his father had once lived.';
    const book = (...headers) => headers.map(h => `${h}\n\n${P}`).join('\n\n');

    const PARTS_BOOK = [
        'Мастер и Маргарита', '',
        'Пролог', '', P, '',
        'Часть первая', '',
        'Глава 1. Никогда не разговаривайте', '', P, '',
        'Глава 2. Понтий Пилат', '', P, '',
        'Глава 3. Седьмое доказательство', '', P, '',
        'Часть вторая', '',
        'Глава 1. Маргарита', '', P, '',
        'Глава 2. Крем Азазелло', '', P, '',
        'Эпилог', '', P,
    ].join('\n');

    const chaptersOf = (map) => map.segments.filter(s => s.type === 'chapter');

    describe('parts: the first chapter of a part is not lost (bug)', () => {
        for (const [name, text] of [
            ['ordinary case «Часть первая»', PARTS_BOOK],
            ['ALL-CAPS «ЧАСТЬ ПЕРВАЯ»', PARTS_BOOK.replace('Часть первая', 'ЧАСТЬ ПЕРВАЯ').replace('Часть вторая', 'ЧАСТЬ ВТОРАЯ')],
        ]) {
            it(`${name}: every chapter gets its own segment; no text gap`, () => {
                const map = sd.buildDeterministicMap(text);
                expect(map.segments.map(s => s.type)).to.deep.equal(
                    ['prologue', 'chapter', 'chapter', 'chapter', 'chapter', 'chapter', 'epilogue']);
                expect(chaptersOf(map).map(s => s.headerLine)).to.deep.equal([
                    'Глава 1. Никогда не разговаривайте', 'Глава 2. Понтий Пилат',
                    'Глава 3. Седьмое доказательство', 'Глава 1. Маргарита', 'Глава 2. Крем Азазелло',
                ]);
                // Only the part header lines fall between segments — no chapter text.
                for (let i = 1; i < map.segments.length; i++) {
                    const gap = text.slice(map.segments[i - 1].endOffset, map.segments[i].startOffset).trim();
                    expect(gap === '' || /^часть (первая|вторая)$/i.test(gap), `gap before segment ${i}: ${gap.slice(0, 40)}`).to.equal(true);
                }
            });

            it(`${name}: parts carry the full line, number_text and their position`, () => {
                const map = sd.buildDeterministicMap(text);
                const caps = text.includes('ЧАСТЬ ПЕРВАЯ');
                expect(map.parts).to.have.lengthOf(2);
                const [p1, p2] = map.parts;
                expect(p1).to.deep.include({
                    name: caps ? 'ЧАСТЬ ПЕРВАЯ' : 'Часть первая',
                    order: 1,
                    label: caps ? 'ЧАСТЬ' : 'Часть',
                    number_text: caps ? 'ПЕРВАЯ' : 'первая',
                    title: null,
                    header_line: caps ? 'ЧАСТЬ ПЕРВАЯ' : 'Часть первая',
                    first_segment_index: 1,
                });
                expect(p2).to.deep.include({ order: 2, number_text: caps ? 'ВТОРАЯ' : 'вторая', first_segment_index: 4 });
                expect(text.slice(p1.start_offset).startsWith(p1.header_line)).to.equal(true);
                expect(text.slice(p2.start_offset).startsWith(p2.header_line)).to.equal(true);
                expect(map.segments[p1.first_segment_index].startOffset).to.be.above(p1.start_offset);
            });
        }

        it('«Часть 2, Глава 1» after «Часть 1, Глава 1…3»: number_text restarts as in the book, number keeps counting', () => {
            const map = sd.buildDeterministicMap(PARTS_BOOK);
            const ch = chaptersOf(map);
            expect(ch.map(s => s.numberText)).to.deep.equal(['1', '2', '3', '1', '2']);
            expect(ch.map(s => s.number)).to.deep.equal([1, 2, 3, 4, 5]);
            const sc = sa.mapToStructureChapters(map).filter(c => c.type === 'chapter');
            expect(sc.map(c => c.number_text)).to.deep.equal(['1', '2', '3', '1', '2']);
        });

        it('the parsed map satisfies the parser contract (parts with positions)', () => {
            const contracts = require('@animastor/parser/contracts/parser-contract');
            const map = sd.buildDeterministicMap(PARTS_BOOK);
            const res = contracts.validateParserResult(map, { sourceText: PARTS_BOOK });
            expect(res.ok, JSON.stringify(res.errors)).to.equal(true);
        });
    });

    describe('number_text — as written in the book', () => {
        const cases = [
            ['арабские', ['Глава 1. Земля', 'Глава 2. Луна'], ['1', '2'], ['Земля', 'Луна']],
            ['римские', ['Глава I. Земля', 'Глава II. Луна', 'Глава IV'], ['I', 'II', 'IV'], ['Земля', 'Луна', null]],
            ['словами ru', ['Глава первая. Земля', 'Глава вторая', 'Глава двадцать первая. Конец'], ['первая', 'вторая', 'двадцать первая'], ['Земля', null, 'Конец']],
            ['словами ru, с заглавной', ['Глава Первая', 'Глава Вторая. Луна'], ['Первая', 'Вторая'], [null, 'Луна']],
            ['капс', ['ГЛАВА ТРЕТЬЯ', 'ГЛАВА IV'], ['ТРЕТЬЯ', 'IV'], [null, null]],
        ];
        for (const [name, headers, numberTexts, titles] of cases) {
            it(`ru, ${name}`, () => {
                const map = sd.buildDeterministicMap(book(...headers));
                const ch = chaptersOf(map);
                expect(ch.map(s => s.numberText)).to.deep.equal(numberTexts);
                expect(ch.map(s => s.title)).to.deep.equal(titles);
                expect(ch.map(s => s.number)).to.deep.equal(numberTexts.map((_, i) => i + 1));
            });
        }

        it('en: digits, Roman, words; label is the book\'s own word', () => {
            const text = ['Chapter 1. Departure', 'Chapter II', 'Chapter Three: The Road', 'CHAPTER Twenty-One']
                .map(h => `${h}\n\n${EN_P}`).join('\n\n');
            const ch = chaptersOf(sd.buildDeterministicMap(text));
            expect(ch.map(s => s.numberText)).to.deep.equal(['1', 'II', 'Three', 'Twenty-One']);
            expect(ch.map(s => s.title)).to.deep.equal(['Departure', null, 'The Road', null]);
            expect(ch.map(s => s.label)).to.deep.equal(['Chapter', 'Chapter', 'Chapter', 'CHAPTER']);
        });

        it('label is the word as written («Глава» / «ГЛАВА»), not a translation', () => {
            const ch = chaptersOf(sd.buildDeterministicMap(book('Глава 1', 'ГЛАВА 2')));
            expect(ch.map(s => s.label)).to.deep.equal(['Глава', 'ГЛАВА']);
        });

        it('chapter without a number → number_text null, title kept', () => {
            const ch = chaptersOf(sd.buildDeterministicMap(book('Глава 1. Земля', 'Глава без номера')));
            expect(ch[1].numberText).to.equal(null);
            expect(ch[1].title).to.equal('без номера');
        });

        it('prologue / epilogue → number_text null; structure.chapters carries the field', () => {
            const map = sd.buildDeterministicMap(book('Пролог. Мир', 'Глава 1', 'Эпилог'));
            const sc = sa.mapToStructureChapters(map);
            expect(sc.map(c => [c.type, c.number_text, c.label])).to.deep.equal([
                ['prologue', null, 'Пролог'], ['chapter', '1', 'Глава'], ['epilogue', null, 'Эпилог'],
            ]);
            expect(sc[0].title).to.equal('Мир');
            for (const c of sc) expect(c).to.have.all.keys('type', 'number', 'number_text', 'title', 'label', 'header_line');
        });

        it('parseHeaderNumber does not mistake an ordinary word for a number', () => {
            expect(sd.parseHeaderNumber('Мир на переломе эпох').numberText).to.equal(null);
            expect(sd.parseHeaderNumber('Mixed feelings').numberText).to.equal(null);
            expect(sd.parseHeaderNumber('1').numberText).to.equal('1');
            expect(sd.parseHeaderNumber('XII — Ночь').title).to.equal('Ночь');
        });
    });

    describe('body stays body (no forced chapter)', () => {
        it('text without structure → structure.chapters[0].type = body, number/number_text null', () => {
            const t = 'Зимний вечер\n\nСнег ложился на крыши домов. Город засыпал под тёплым одеялом тумана.';
            const sc = sa.mapToStructureChapters(sd.buildDeterministicMap(t));
            expect(sc).to.have.lengthOf(1);
            expect(sc[0]).to.include({ type: 'body', number: null, number_text: null, label: null });
        });

        it('v4: a body segment gets NO title card (buildSegmentIntro → null)', () => {
            const t = 'Снег ложился на крыши домов. Город засыпал под тёплым одеялом тумана.';
            const sc = sa.mapToStructureChapters(sd.buildDeterministicMap(t));
            expect(chapterUtils.buildSegmentIntro(sc[0], 'ru')).to.equal(null);
        });

        it('leading untitled prose before the first chapter is body, the chapters stay chapters', () => {
            const t = `${P}\n\n${P}\n\nГлава 1. Земля\n\n${P}`;
            const sc = sa.mapToStructureChapters(sd.buildDeterministicMap(t));
            expect(sc.map(c => c.type)).to.deep.equal(['body', 'chapter']);
        });
    });

    describe('text-utils.stripStructureFromText — part line cut by header_line', () => {
        it('removes «Часть первая» (it was never removed with the old trimmed name «первая»)', () => {
            const map = sd.buildDeterministicMap(PARTS_BOOK);
            const structure = { parts: map.parts, chapters: sa.mapToStructureChapters(map) };
            const out = textUtils.stripStructureFromText(PARTS_BOOK, structure);
            expect(out).to.not.match(/^Часть (первая|вторая)$/m);
            expect(out).to.not.match(/^Глава 1\. Маргарита$/m);
            expect(out).to.include('Он шёл долго');
            // Old-shape part ({ name: 'первая' }) keeps the old behavior.
            const old = textUtils.stripStructureFromText('Часть первая\n\nтекст', { parts: [{ name: 'первая', order: 1 }] });
            expect(old).to.include('Часть первая');
        });
    });

    describe('mergeAiDecisions (mocked LLM answer, no model call)', () => {
        it('keeps the LLM number_text verbatim, renumbers `number` only, keeps parts with positions', () => {
            const ids = candidateIds(PARTS_BOOK);
            const el = (line, kind, extra) => ({ candidate_id: ids[line], kind, confidence: 0.95, ...extra });
            const ai = {
                title: { text: 'Мастер и Маргарита', candidate_id: ids['Мастер и Маргарита'], confidence: 0.95 },
                parts: [
                    { header_line: 'Часть первая', number_text: 'первая', title: null },
                    { header_line: 'Часть вторая', number_text: 'вторая', title: null },
                ],
                elements: [
                    el('Пролог', 'prologue', { number: null, number_text: null }),
                    el('Часть первая', 'part', { number: null, number_text: 'первая' }),
                    el('Глава 1. Никогда не разговаривайте', 'chapter', { title: 'Никогда не разговаривайте', number: 1, number_text: '1' }),
                    el('Глава 2. Понтий Пилат', 'chapter', { title: 'Понтий Пилат', number: 2, number_text: '2' }),
                    el('Глава 3. Седьмое доказательство', 'chapter', { title: 'Седьмое доказательство', number: 3, number_text: '3' }),
                    el('Часть вторая', 'part', { number: null, number_text: 'вторая' }),
                    // LLM restarts numbering in part 2 — number is renumbered,
                    // number_text is not.
                    el('Глава 1. Маргарита', 'chapter', { title: 'Маргарита', number: 1, number_text: '1' }),
                    el('Глава 2. Крем Азазелло', 'chapter', { title: 'Крем Азазелло', number: 2, number_text: '2' }),
                    el('Эпилог', 'epilogue', { number: null, number_text: null }),
                ],
            };
            const map = sa.mergeAiDecisions(PARTS_BOOK, ai);
            const ch = chaptersOf(map);
            expect(ch.map(s => s.numberText)).to.deep.equal(['1', '2', '3', '1', '2']);
            expect(ch.map(s => s.number)).to.deep.equal([1, 2, 3, 4, 5]);
            expect(ch.map(s => s.label)).to.deep.equal(['Глава', 'Глава', 'Глава', 'Глава', 'Глава']);
            expect(map.segments.map(s => s.type)).to.deep.equal(
                ['prologue', 'chapter', 'chapter', 'chapter', 'chapter', 'chapter', 'epilogue']);
            expect(map.parts.map(p => [p.name, p.number_text, p.first_segment_index])).to.deep.equal([
                ['Часть первая', 'первая', 1], ['Часть вторая', 'вторая', 4],
            ]);
            expect(PARTS_BOOK.slice(map.parts[1].start_offset).startsWith('Часть вторая')).to.equal(true);
            const contracts = require('@animastor/parser/contracts/parser-contract');
            const res = contracts.validateParserResult(map, { sourceText: PARTS_BOOK });
            expect(res.ok, JSON.stringify(res.errors)).to.equal(true);
        });

        it('a hallucinated number_text (not in the line) is dropped → the program parses the line', () => {
            const text = book('Глава первая. Земля', 'Глава вторая. Луна');
            const ids = candidateIds(text);
            const ai = {
                elements: [
                    { candidate_id: ids['Глава первая. Земля'], kind: 'chapter', title: 'Земля', number: 1, number_text: '1', confidence: 0.9 },
                    { candidate_id: ids['Глава вторая. Луна'], kind: 'chapter', title: 'Луна', number: 2, number_text: 'вторая', confidence: 0.9 },
                ],
            };
            const ch = chaptersOf(sa.mergeAiDecisions(text, ai));
            expect(ch.map(s => s.numberText)).to.deep.equal(['первая', 'вторая']);
        });

        it('the LLM may not swallow «Глава 1» as the title of «Часть первая»; parts are not dropped when the LLM omits them', () => {
            const ids = candidateIds(PARTS_BOOK);
            const ai = {
                elements: [
                    // The LLM only reports the part lines and the second chapter;
                    // the deterministic backbone keeps the rest.
                    { candidate_id: ids['Часть первая'], kind: 'part', number: null, confidence: 0.9 },
                    { candidate_id: ids['Глава 2. Понтий Пилат'], kind: 'chapter', number: 2, confidence: 0.9 },
                ],
            };
            const map = sa.mergeAiDecisions(PARTS_BOOK, ai);
            expect(chaptersOf(map).map(s => s.headerLine)[0]).to.equal('Глава 1. Никогда не разговаривайте');
            expect(chaptersOf(map)).to.have.lengthOf(5);
            expect(map.parts.map(p => p.name)).to.deep.equal(['Часть первая', 'Часть вторая']);
        });

        it('a chapter line without a structural word gets label null (no invented «Глава»)', () => {
            const text = `Повесть о дальней дороге\n\n1. Земля\n\n${P}\n\n2. Луна\n\n${P}`;
            const ids = candidateIds(text);
            const ai = { elements: [
                { candidate_id: ids['1. Земля'], kind: 'chapter', title: 'Земля', number: 1, confidence: 0.9 },
                { candidate_id: ids['2. Луна'], kind: 'chapter', title: 'Луна', number: 2, confidence: 0.9 },
            ] };
            const ch = chaptersOf(sa.mergeAiDecisions(text, ai));
            expect(ch.map(s => s.label)).to.deep.equal([null, null]);
            expect(ch.map(s => s.numberText)).to.deep.equal(['1', '2']);
        });

        it('body stays body through the AI path projection', () => {
            const t = 'Снег ложился на крыши домов. Город засыпал под тёплым одеялом тумана.';
            const sc = sa.mapToStructureChapters(sa.mergeAiDecisions(t, { elements: [] }));
            expect(sc.map(c => c.type)).to.deep.equal(['body']);
        });
    });
});

describe('structure-detector — v5 step 2 (part epigraph, preface)', () => {
    const P = 'Он шёл долго и упорно по пыльной дороге, не замечая ничего вокруг себя, и думал о том, что будет завтра, когда всё закончится.\n'
        + 'Вечером он пришёл в город и остановился у старого дома, где когда-то жил его отец.';
    const EPIGRAPH = 'Не всё то золото, что блестит.\n            Пословица';
    const BOOK = [
        'Повесть о дальней дороге', '',
        'ЧАСТЬ ПЕРВАЯ', 'ДОРОГА', '',
        EPIGRAPH, '',
        'Глава 1. Утро', '', P, '',
        'Глава 2. День', '', P, '',
        'Часть вторая', '',
        'Глава 1. Вечер', '', P, '',
        'Глава 2. Ночь', '', P,
    ].join('\n');
    const slice = (text, r) => text.slice(r.start_offset, r.end_offset);

    describe('deterministic path', () => {
        it('a part with an epigraph: range = text between the part header (+ its title line) and the first chapter, verbatim', () => {
            const map = sd.buildDeterministicMap(BOOK);
            expect(map.parts).to.have.lengthOf(2);
            const [p1] = map.parts;
            expect(p1).to.deep.include({ name: 'ЧАСТЬ ПЕРВАЯ', number_text: 'ПЕРВАЯ', title: 'ДОРОГА', first_segment_index: 0 });
            expect(p1.epigraph).to.be.an('object');
            expect(slice(BOOK, p1.epigraph)).to.equal(EPIGRAPH);
            // the epigraph never overlaps a chapter
            expect(p1.epigraph.end_offset).to.be.at.most(map.segments[0].startOffset);
        });

        it('a part without an epigraph → epigraph null', () => {
            const map = sd.buildDeterministicMap(BOOK);
            expect(map.parts[1]).to.deep.include({ name: 'Часть вторая', title: null, epigraph: null, first_segment_index: 2 });
        });

        it('a part with only a title line → title taken, epigraph null', () => {
            const text = BOOK.replace(`${EPIGRAPH}\n\n`, '');
            const p1 = sd.buildDeterministicMap(text).parts[0];
            expect(p1.title).to.equal('ДОРОГА');
            expect(p1.epigraph).to.equal(null);
        });

        it('a one-line sentence under the part line is an epigraph, not a title', () => {
            const text = BOOK.replace('ДОРОГА\n', '');
            const p1 = sd.buildDeterministicMap(text).parts[0];
            expect(p1.title).to.equal(null);
            expect(slice(text, p1.epigraph)).to.equal(EPIGRAPH);
        });

        it('the map with epigraphs satisfies the parser contract', () => {
            const contracts = require('@animastor/parser/contracts/parser-contract');
            const map = sd.buildDeterministicMap(BOOK);
            const res = contracts.validateParserResult(map, { sourceText: BOOK });
            expect(res.ok, JSON.stringify(res.errors)).to.equal(true);
            const bad = { ...map, parts: [{ ...map.parts[0], epigraph: { start_offset: 5, end_offset: 2 } }] };
            expect(contracts.validateParserResult(bad, { sourceText: BOOK }).errors.map(e => e.code)).to.include('INVALID_PART_EPIGRAPH');
        });

        it('«Предисловие» is its own type preface (ADR §2), not introduction', () => {
            const text = ['Предисловие', '', P, '', 'Введение', '', P, '', 'Глава 1. Утро', '', P].join('\n');
            const map = sd.buildDeterministicMap(text);
            expect(map.segments.map(s => s.type)).to.deep.equal(['preface', 'introduction', 'chapter']);
            expect(map.segments[0]).to.deep.include({ label: 'Предисловие', numberText: null });
        });
    });

    describe('ai-merge (LLM answer mocked)', () => {
        it('a part from the model keeps its epigraph range; the LLM title is cut from it', () => {
            const { candidates } = sd.extractCandidates(BOOK);
            const id = (line) => candidates.find(c => c.text === line).id;
            const map = sa.mergeAiDecisions(BOOK, {
                title: { candidate_id: id('Повесть о дальней дороге'), text: 'Повесть о дальней дороге' },
                elements: [
                    { candidate_id: id('ЧАСТЬ ПЕРВАЯ'), kind: 'part', title: 'ДОРОГА', number_text: 'ПЕРВАЯ', confidence: 0.9 },
                    { candidate_id: id('Глава 1. Утро'), kind: 'chapter', title: 'Утро', number: 1, number_text: '1', confidence: 0.9 },
                    { candidate_id: id('Глава 2. День'), kind: 'chapter', title: 'День', number: 2, number_text: '2', confidence: 0.9 },
                    { candidate_id: id('Часть вторая'), kind: 'part', title: '', number_text: 'вторая', confidence: 0.9 },
                    { candidate_id: id('Глава 1. Вечер'), kind: 'chapter', title: 'Вечер', number: 3, number_text: '1', confidence: 0.9 },
                    { candidate_id: id('Глава 2. Ночь'), kind: 'chapter', title: 'Ночь', number: 4, number_text: '2', confidence: 0.9 },
                ],
            });
            expect(map.parts.map(p => p.name)).to.deep.equal(['ЧАСТЬ ПЕРВАЯ', 'Часть вторая']);
            expect(map.parts[0].title).to.equal('ДОРОГА');
            expect(slice(BOOK, map.parts[0].epigraph)).to.equal(EPIGRAPH);
            expect(map.parts[1].epigraph).to.equal(null);
            expect(map.segments.filter(s => s.type === 'chapter')).to.have.lengthOf(4);
        });

        it('kind "preface" from the model is kept (was dropped by normalizeKind); introduction/afterword/appendix too', () => {
            const text = ['Записки', '', 'От автора', '', P, '', 'Начало', '', P, '', 'Конец', '', P, '', 'Таблицы', '', P].join('\n');
            const { candidates } = sd.extractCandidates(text);
            const id = (line) => candidates.find(c => c.text === line)?.id;
            for (const l of ['От автора', 'Начало', 'Конец', 'Таблицы']) expect(id(l), l).to.be.a('string');
            const map = sa.mergeAiDecisions(text, {
                elements: [
                    { candidate_id: id('От автора'), kind: 'preface', title: 'От автора', confidence: 0.9 },
                    { candidate_id: id('Начало'), kind: 'introduction', title: 'Начало', confidence: 0.9 },
                    { candidate_id: id('Конец'), kind: 'afterword', title: 'Конец', confidence: 0.9 },
                    { candidate_id: id('Таблицы'), kind: 'appendix', title: 'Таблицы', confidence: 0.9 },
                ],
            });
            expect(map.segments.map(s => s.type)).to.deep.equal(['preface', 'introduction', 'afterword', 'appendix']);
            const sc = sa.mapToStructureChapters(map);
            expect(sc.map(c => c.type)).to.deep.equal(['preface', 'introduction', 'afterword', 'appendix']);
        });
    });
});
