// ======================================================
// Imagined passports — the deterministic half (VBOOK_FORMAT_V4 §4b)
// ======================================================
//   stemmer · mention counting · dialogue lines · the «not an extra» threshold
//   and the per-window limit · scout range · excerpts · quote verification ·
//   provenance · cache · the write barrier of create.js (an imagined passport
//   becomes a hero file with passport.provenance, the cache lands in book.json).

'use strict';

const { expect } = require('chai');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { stem, tokenize } = require('../src/stemmer.cjs');
const ip = require('../src/imagined-passports.cjs');
const lazyBook = require('../src/lazy-book');
const { validateCharacterFile } = require('../src/bundle-validator.cjs');
const { configureBooksRoot, getBooksRoot, isBooksRootConfigured } = require('../src/books-root');

describe('imagined passports — deterministic half (§4b)', () => {
    describe('stemmer (Snowball Russian, light Latin)', () => {
        it('one stem for the cases of a Russian name / surname', () => {
            expect(new Set(['Маргарита', 'Маргариты', 'Маргаритой'].map(stem)).size).to.equal(1);
            expect(new Set(['Берлиоз', 'Берлиоза', 'Берлиозом', 'Берлиозу'].map(stem)).size).to.equal(1);
            expect(new Set(['Смирнова', 'Смирновой'].map(stem)).size).to.equal(1);
            expect(stem('Пётр')).to.equal(stem('Петр'));
        });
        it('Latin: possessive and plural', () => {
            expect(stem("Ivan's")).to.equal('ivan');
            expect(stem('Karamazovs')).to.equal('karamazov');
        });
        it('tokenize keeps offsets and capitalisation; inner hyphen stays one word', () => {
            const t = tokenize('— Римский-Корсаков, сказал он.');
            expect(t[0]).to.include({ word: 'Римский-Корсаков', start: 2, capitalized: true });
            expect(t[1]).to.include({ word: 'сказал', capitalized: false });
        });
    });

    describe('mentions', () => {
        const text = 'Иван Петрович вошёл. Ивана никто не ждал. Иванов сидел у окна. Маргарите было скучно, Маргарита молчала. Анной и Анну видел Андрей.';
        const said = (name) => ip.findMentions(text, { name }).map((m) => text.slice(m.start, m.end));

        it('name + case endings, whole words; adjacent name parts are one mention', () => {
            expect(said('Иван Петрович')).to.deep.equal(['Иван Петрович', 'Ивана']);
            expect(said('Маргарита')).to.deep.equal(['Маргарите', 'Маргарита']);
            expect(said('Анна')).to.deep.equal(['Анной', 'Анну']);
        });
        it('«Иван» is not «Иванов», «Анна» is not «Андрей»', () => {
            expect(said('Иванов')).to.deep.equal(['Иванов']);
            expect(said('Анна')).to.not.include('Андрей');
        });
        it('aliases count; a lower-case role phrase counts only as a whole phrase', () => {
            const t = 'Председатель правления сказал. Правление молчало. Председатель правления ушёл.';
            const c = { name: 'Никанор Иванович', aliases: ['председатель правления'] };
            expect(ip.findMentions(t, c)).to.have.length(2);
        });
        it('offset shifts positions into the source', () => {
            expect(ip.findMentions('Юра пришёл', { name: 'Юра' }, { offset: 100 })).to.deep.equal([{ start: 100, end: 103 }]);
        });
    });

    describe('dialogue lines', () => {
        const text = [
            'Кот сидел на окне.',
            '— Здравствуйте, — сказал Бегемот.',
            '— Добрый день, — ответила Маргарита.',
            'Бегемот сказал:',
            '— Пойдёмте.',
            '«Нет», — сказал Бегемот.',
            '— Бегемот, иди сюда, — позвала Маргарита.',
        ].join('\n');
        it('dash and quote paragraphs whose attribution names the hero; a «name:» introduction', () => {
            expect(ip.countDialogueLines(text, { name: 'Бегемот' })).to.equal(3);
            expect(ip.countDialogueLines(text, { name: 'Маргарита' })).to.equal(2);
        });
        it('being addressed inside the speech is not a line of the hero', () => {
            expect(ip.countDialogueLines('— Бегемот, иди сюда, — позвала она.', { name: 'Бегемот' })).to.equal(0);
        });
    });

    describe('threshold «not an extra» and the per-window limit', () => {
        const viewed = 'Анна вошла. Анна села. Анна встала. Сторож кивнул. Пётр сказал:\n— Да.\n— Нет, — ответил Пётр.';
        it('role protagonist / antagonist / supporting passes without any count', () => {
            expect(ip.assessCandidate({ id: 'olga', name: 'Ольга', role: 'protagonist' }, viewed)).to.include({ significant: true, reason: 'role' });
        });
        it('≥ 3 mentions or ≥ 2 lines pass; one mention of a minor is an extra', () => {
            expect(ip.assessCandidate({ id: 'anna', name: 'Анна', role: 'minor' }, viewed)).to.include({ significant: true, reason: 'mentions', mentions: 3 });
            expect(ip.assessCandidate({ id: 'petr', name: 'Пётр', role: 'minor' }, viewed)).to.include({ significant: true, reason: 'lines', lines: 2 });
            expect(ip.assessCandidate({ id: 'storozh', name: 'Сторож', role: 'minor' }, viewed)).to.include({ significant: false, reason: 'extra', mentions: 1 });
        });
        it('model evidence lines count only when they are in the viewed text', () => {
            const c = { id: 'storozh', name: 'Сторож', role: 'minor', evidence: [{ kind: 'line', quote: 'Да.' }, { kind: 'line', quote: 'Нет' }, { kind: 'line', quote: 'Выдумано целиком' }] };
            expect(ip.assessCandidate(c, viewed)).to.include({ significant: true, lines: 2 });
        });
        it('generic and placeholder names never pass, whatever the role', () => {
            expect(ip.assessCandidate({ id: 'woman', name: 'женщина', role: 'protagonist' }, viewed)).to.include({ significant: false, reason: 'generic' });
            expect(ip.assessCandidate({ id: 'unknown', name: 'Unknown', role: 'protagonist' }, viewed)).to.include({ significant: false, reason: 'placeholder' });
        });
        it('the limit keeps the most significant ones (role, then mentions + lines); the rest are deferred', () => {
            const candidates = [
                { id: 'anna', name: 'Анна', role: 'minor' },
                { id: 'petr', name: 'Пётр', role: 'minor' },
                { id: 'olga', name: 'Ольга', role: 'antagonist' },
                { id: 'storozh', name: 'Сторож', role: 'minor' },
            ];
            const sel = ip.selectCandidates(candidates, viewed, { limit: 2 });
            expect(sel.selected.map((s) => s.candidate.id)).to.deep.equal(['olga', 'anna']);
            expect(sel.deferred.map((d) => [d.id, d.reason])).to.deep.equal([['petr', 'window_limit']]);
            expect(sel.dropped.map((d) => [d.id, d.reason])).to.deep.equal([['storozh', 'extra']]);
            expect(ip.MAX_NEW_IMAGINED_PER_WINDOW).to.equal(4);
        });
    });

    describe('scout range and excerpts', () => {
        const map = [{ startOffset: 0, endOffset: 10000 }, { startOffset: 10000, endOffset: 20000 }, { startOffset: 20000, endOffset: 90000 }];
        it('window start → end of the chapter + the next chapter', () => {
            expect(ip.scoutRange(90000, map, 4000)).to.deep.equal({ start: 4000, end: 20000 });
        });
        it('capped at SCOUT_MAX_CHARS (but never shorter than the window)', () => {
            expect(ip.SCOUT_MAX_CHARS).to.equal(25000);
            expect(ip.scoutRange(90000, map, 12000)).to.deep.equal({ start: 12000, end: 37000 });
            expect(ip.scoutRange(90000, map, 12000, { maxChars: 1000, windowEnd: 15000 })).to.deep.equal({ start: 12000, end: 15000 });
        });
        it('the last chapter: up to the end of the book', () => {
            expect(ip.scoutRange(90000, map, 80000)).to.deep.equal({ start: 80000, end: 90000 });
        });
        it('±300 around mentions, overlaps merged up to MAX_EXCERPT_CHARS, clipped to the range', () => {
            const src = 'x'.repeat(5000);
            const ex = ip.collectExcerpts(src, [{ start: 1000, end: 1004 }, { start: 1100, end: 1104 }, { start: 4900, end: 4904 }], { range: { start: 0, end: 4950 } });
            expect(ex.map((e) => [e.start, e.end])).to.deep.equal([[700, 1404], [4600, 4950]]);
            // a dense run of mentions does not become one huge excerpt
            const dense = Array.from({ length: 10 }, (_, i) => ({ start: 1000 + i * 100, end: 1004 + i * 100 }));
            for (const e of ip.collectExcerpts(src, dense)) expect(e.text.length).to.be.at.most(ip.MAX_EXCERPT_CHARS);
        });
        it('at most MAX_EXCERPTS_PER_HERO; excerpts outside the already-read window first', () => {
            const many = Array.from({ length: 30 }, (_, i) => ({ start: i * 1000 + 500, end: i * 1000 + 503 }));
            const ex = ip.collectExcerpts('y'.repeat(30000), many, { seen: { start: 0, end: 15000 } });
            expect(ex).to.have.length(ip.MAX_EXCERPTS_PER_HERO);
            expect(ex.every((e) => e.start >= 15000)).to.equal(true);
            const all = ip.collectExcerpts('y'.repeat(30000), many);
            expect(all[0].start).to.equal(200);
        });
    });

    describe('quotes, provenance, cache', () => {
        it('a quote is found despite other whitespace, quotes and dashes; an invented one is not', () => {
            const src = 'Он был высок,\nхудощав — и носил «круглые» очки.';
            expect(ip.locateQuote(src, 'высок, худощав - и носил "круглые" очки')).to.equal(src.indexOf('высок'));
            expect(ip.locateQuote(src, 'рыжая борода')).to.equal(-1);
            expect(ip.locateQuote(src, 'очки', { start: 0, end: 10 })).to.equal(-1);
        });
        it('provenance entries are sanitized; isImaginedPassport sees imagined fields', () => {
            const prov = ip.passportProvenance({
                appearance: { origin: 'imagined', basis: 'inferred', confidence: 1.7, extra: 1 },
                clothes: { origin: 'guess' },
                video_tokens: { origin: 'text', source_offset: -4, quote: '  q  ' },
            });
            expect(prov).to.deep.equal({ appearance: { origin: 'imagined', basis: 'inferred', confidence: 1 }, video_tokens: { origin: 'text', quote: 'q' } });
            expect(ip.isImaginedPassport({ passport_provenance: prov })).to.equal(true);
            expect(ip.isImaginedPassport({ passport: { provenance: { appearance: { origin: 'text' } } } })).to.equal(false);
            expect(ip.passportProvenance(null)).to.equal(null);
        });
        it('scout cache: reused while the window is inside the scouted range and its text did not change', () => {
            const src = 'a'.repeat(1000) + 'Юра в пальто' + 'b'.repeat(1000);
            const cache = ip.emptyCache();
            cache.scout.yura = ip.scoutEntry(src, { start: 500, end: 1800 }, { found: true, appearance: 'tall', quote: 'Юра в пальто', source_offset: 1000 });
            expect(ip.cachedScout(cache, 'yura', src, 900)).to.include({ found: true, appearance: 'tall' });
            expect(ip.cachedScout(cache, 'yura', src, 1800), 'window past the range').to.equal(null);
            const edited = src.slice(0, 600) + 'Z' + src.slice(601);
            expect(ip.cachedScout(cache, 'yura', edited, 900), 'range text changed').to.equal(null);
            expect(ip.cachedScout(cache, 'anna', src, 900)).to.equal(null);
        });
        it('short-text cache: only for exactly this source; a foreign cache version starts over', () => {
            const cache = ip.emptyCache();
            cache.short_text = { source_sha256: ip.sha256('book'), heroes: [{ name: 'Юра' }] };
            expect(ip.shortTextResult(cache, 'book')).to.deep.equal([{ name: 'Юра' }]);
            expect(ip.shortTextResult(cache, 'book 2')).to.equal(null);
            expect(ip.normalizeCache({ version: 99, scout: { a: {} } })).to.deep.equal(ip.emptyCache());
        });
        it('a listed hero matches by name or alias', () => {
            const list = [{ name: 'Маргарита Николаевна', aliases: ['Марго'] }, { name: 'Воланд' }];
            expect(ip.matchListedHero(list, { id: 'margo', name: 'Марго' })).to.equal(list[0]);
            expect(ip.matchListedHero(list, { id: 'azazello', name: 'Азазелло' })).to.equal(null);
        });
    });

    describe('write barrier (create.js): an imagined passport becomes a hero file', () => {
        let sandbox, books, previousRoot = null, quiet;
        before(() => { previousRoot = isBooksRootConfigured() ? getBooksRoot() : null; });
        after(() => { if (previousRoot) configureBooksRoot(previousRoot); });
        beforeEach(() => {
            sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'vbook-imagined-'));
            books = path.join(sandbox, 'books');
            fs.mkdirSync(books);
            configureBooksRoot(books);
            quiet = { log: console.log, warn: console.warn };
            console.log = () => {}; console.warn = () => {};
        });
        afterEach(() => {
            console.log = quiet.log; console.warn = quiet.warn;
            fs.rmSync(sandbox, { recursive: true, force: true });
        });

        const SOURCE = 'Глава 1\n\nЮра, высокий человек в сером пальто, вошёл. Пётр ждал его.\n';
        const windowWith = (characters, extra = {}) => ({
            structure: { title: 'T', author: null, chapters: [{ type: 'chapter', number: 1, title: 'Глава 1' }] },
            characters,
            locations: [],
            scenes: [{ title: 'Комната', text: 'Юра вошёл. Пётр ждал его.', characters_present: characters.map((c) => c.id), units: [{ type: 'perception', text: 'Юра вошёл.' }] }],
            ...extra,
        });
        const read = (bookId, rel) => JSON.parse(fs.readFileSync(path.join(books, bookId, rel), 'utf8'));

        it('imagined + text heroes: files with passport.provenance, valid; participants; cache in book.json', () => {
            const { bookId } = lazyBook.createDraftBook(SOURCE, lazyBook.SourceType.TXT, 't.txt');
            const cache = { version: 1, short_text: { source_sha256: ip.sha256(SOURCE), heroes: [] }, scout: {} };
            lazyBook.createFromAnalysis(bookId, windowWith([
                { id: 'yura', name: 'Юра', role: 'protagonist', appearance: 'A tall man.', clothes: 'Grey coat.',
                    passport_provenance: { appearance: { origin: 'text', basis: 'explicit', quote: 'высокий человек в сером пальто', source_offset: 14 },
                        clothes: { origin: 'text', basis: 'explicit', quote: 'высокий человек в сером пальто', source_offset: 14 },
                        video_tokens: { origin: 'text', basis: 'inferred' } } },
                { id: 'petr', name: 'Пётр', role: 'supporting', appearance: 'A stocky man of forty with a short beard.', clothes: 'A worn waistcoat.', video_tokens: ['short beard'],
                    attributes: { sex: 'male' },
                    passport_provenance: { appearance: { origin: 'imagined', basis: 'inferred' }, clothes: { origin: 'imagined', basis: 'inferred' }, video_tokens: { origin: 'imagined', basis: 'inferred' } } },
            ], { imaginedPassportsCache: cache }));

            const petr = read(bookId, 'characters/petr.json');
            expect(petr.passport).to.deep.equal({
                appearance: 'A stocky man of forty with a short beard.',
                appearance_rules_version: 2,
                clothes: 'A worn waistcoat.',
                video_tokens: ['short beard'],
                provenance: { appearance: { origin: 'imagined', basis: 'inferred' }, clothes: { origin: 'imagined', basis: 'inferred' }, video_tokens: { origin: 'imagined', basis: 'inferred' } },
            });
            expect(petr).to.not.have.property('attributes');
            expect(validateCharacterFile(petr, { filename: 'petr.json' })).to.deep.equal({ valid: true, errors: [], warnings: [] });
            const yura = read(bookId, 'characters/yura.json');
            expect(yura.passport.provenance.appearance).to.deep.equal({ origin: 'text', basis: 'explicit', quote: 'высокий человек в сером пальто', source_offset: 14 });
            expect(validateCharacterFile(yura, { filename: 'yura.json' }).valid).to.equal(true);

            const chapters = fs.readdirSync(path.join(books, bookId, 'chapters')).map((f) => read(bookId, `chapters/${f}`));
            const scene = chapters.flatMap((c) => c.scenes).find((s) => s.scene_title === 'Комната');
            expect(scene.participants).to.deep.equal(['yura', 'petr']);
            expect(read(bookId, 'book.json').analysis.imagined_passports).to.deep.equal(cache);
        });

        it('without provenance (flag off) the passport is exactly the pre-feature one; no cache key', () => {
            const { bookId } = lazyBook.createDraftBook(SOURCE, lazyBook.SourceType.TXT, 't.txt');
            lazyBook.createFromAnalysis(bookId, windowWith([{ id: 'yura', name: 'Юра', appearance: 'A tall man.', clothes: 'Grey coat.', video_tokens: ['grey coat'] }]));
            expect(read(bookId, 'characters/yura.json').passport).to.deep.equal({ appearance: 'A tall man.', appearance_rules_version: 2, clothes: 'Grey coat.', video_tokens: ['grey coat'] });
            const meta = read(bookId, 'book.json');
            expect(meta.analysis && meta.analysis.imagined_passports).to.equal(undefined);
        });

        it('a candidate without appearance and without an imagined passport is still skipped', () => {
            const { bookId } = lazyBook.createDraftBook(SOURCE, lazyBook.SourceType.TXT, 't.txt');
            lazyBook.createFromAnalysis(bookId, windowWith([
                { id: 'yura', name: 'Юра', appearance: 'A tall man.' },
                { id: 'petr', name: 'Пётр', role: 'supporting', appearance: null, clothes: null },
            ]));
            expect(fs.existsSync(path.join(books, bookId, 'characters', 'petr.json'))).to.equal(false);
        });
    });
});
