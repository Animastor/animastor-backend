// ======================================================
// Imagined passports, stage 1 (VBOOK_FORMAT_V4 §4b) — backend acceptance
// ======================================================
// A significant hero whose appearance the text never describes gets a
// passport looked up further in the book or imagined (owner's decision
// 27.11). The LLM is a mock everywhere; nothing reaches a provider or a GPU.
//
//   1. threshold: an extra is dropped, a main hero without a description passes
//   2. short text: ONE whole-text pass, cached in the book
//   3. big book: scout excerpts only, cached per hero — the next window does not ask again
//   4. a «found» appearance must quote the text
//   5. flag false: the prompt is byte-identical, no step runs, same result
//   6. inside the window, before the scene split: registry + participants + hero file with provenance
//   7. voice for a speaking hero with an imagined passport
//   8. known-heroes budget: imagined heroes go after described ones

'use strict';

require('./vbook-test-bindings.cjs');
const { expect } = require('chai');
const proxyquire = require('proxyquire');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const config = require('../src/config/runtime-config');
const lazyBook = require('@animastor/vbook-runtime/lazy-book');
const heroAnalysis = require('@animastor/vbook-runtime/hero-analysis.cjs');
const ip = require('@animastor/vbook-runtime/imagined-passports');
const { validateCharacterFile } = require('@animastor/vbook-runtime/bundle-validator.cjs');
const { MARK_RULES_VERSION } = require('@animastor/vbook-runtime/appearance-marks.cjs');
const { configureBooksRoot } = require('@animastor/vbook-runtime/books-root');
const {
    resolveImaginedPassports, generateVoices, charactersTask, characterPrompt, formatKnownHeroes,
} = require('@animastor/ai-analysis/tasks/character-analyzer');

const RULES_DIR = path.join(__dirname, '..', 'ai', 'rules');
const rule = (name) => fs.readFileSync(path.join(RULES_DIR, `${name}.md`), 'utf8');
const sha256 = (s) => crypto.createHash('sha256').update(s, 'utf8').digest('hex');
// characters.md without the imagined_passports block. Was b9dd76d9… (main before
// imagined passports, reconnaissance report 27.11); changed deliberately on 01.12
// by "Passport = permanent look" (tests/passport-permanent-look.test.js), which
// both modes carry — the flag still cuts ONLY the imagined_passports block.
// Updated 2026-12-11 with the clothes / marks rules of IMAGE_REFERENCES §11
// (the prompt itself changed; the imagined-passports section still starts after
// the base text, which the second case checks).
// Updated 2026-12-18 with the shared block "Text words, exact — hair colour,
// body devices, one outfit" (tests/passport-text-words.test.js), which both
// modes carry.
const CHARACTERS_MD_BEFORE = '6de56e4423e41a473f2a536e953a13a8aa7dfab4f889ef189a945cbc77c0effc';

/** Mock LLM: answers by the prompt it is given, records every call. */
function mockAI(answers) {
    const calls = [];
    const callAI = async (messages) => {
        const system = messages[0].content;
        const user = messages[1].content;
        let kind;
        if (system === 'PROMPT:imagined_passport') kind = 'imagine';
        else if (system === 'PROMPT:appearance_search') kind = user.startsWith('MODE: whole_text') ? 'whole_text' : 'excerpts';
        else kind = 'other';
        calls.push({ kind, system, user });
        const answer = answers[kind];
        if (answer instanceof Error) throw answer;
        return typeof answer === 'function' ? answer(user) : answer;
    };
    const ports = {
        callAI,
        logConversation: async () => {}, updateSession: async () => {},
        createStep: async () => ({ step_id: 'st' }), completeStep: async () => {}, failStep: async () => {},
        imaginedPassportsMessage: 'imagined', prompt: (name) => `PROMPT:${name}`, fillLang: (t) => t,
    };
    return { calls, ports, count: (kind) => calls.filter((c) => c.kind === kind).length };
}

const BOOK = { title: 'Зима', author: 'А. Автор', epoch: '1910s', country: 'Russian Empire', style: 'cinematic_realism', language: 'ru' };

describe('imagined passports — stage 1 (VBOOK_FORMAT_V4 §4b)', function () {
    this.timeout(20000);
    let quiet;
    beforeEach(() => { quiet = { log: console.log, warn: console.warn }; console.log = () => {}; console.warn = () => {}; });
    afterEach(() => { console.log = quiet.log; console.warn = quiet.warn; });

    // ── 1–2. short text ───────────────────────────────────────────────────
    describe('short text (whole source ≤ SHORT_TEXT_CHARS): one whole-text pass per book', () => {
        const SOURCE = [
            'Глава 1', '',
            'Ольга ждала у окна. Сторож прошёл мимо.',
            '— Где же он? — спросила Ольга.',
            'Пётр вошёл без стука.',
            '', 'Глава 2', '',
            'Пётр, седой старик в валенках, сел у печи. Ольга молчала.',
        ].join('\n');
        const windowText = SOURCE.slice(0, SOURCE.indexOf('Глава 2'));
        const candidates = [
            { id: 'olga', name: 'Ольга', role: 'protagonist', appearance: null, attributes: { sex: 'female', age: 'young', character: 'anxious, patient' }, evidence: [{ kind: 'line', quote: 'Где же он?' }] },
            { id: 'petr', name: 'Пётр', role: 'supporting', appearance: null, attributes: { sex: 'male' } },
            { id: 'storozh', name: 'Сторож', role: 'minor', appearance: null },
        ];
        const answers = () => ({
            whole_text: { heroes: [
                { name: 'Пётр', appearance: 'A grey-haired old man.', clothes: 'Felt boots.', video_tokens: ['grey hair', 'felt boots'], quote: 'седой старик в валенках' },
                { name: 'Фантом', appearance: 'Invented.', quote: 'этой цитаты в тексте нет' },
            ] },
            imagine: { passports: { olga: { appearance: 'A slender young woman with dark braided hair.', clothes: 'A plain woollen dress and a shawl.', video_tokens: ['dark braid', 'shawl'] } } },
        });
        const input = (extra = {}) => ({
            candidates, described: [], windowText, windowStart: 0, sourceText: SOURCE, chapterMap: null, book: BOOK, sessionId: 's', ...extra,
        });

        it('an extra is dropped; the main heroes pass; the text gives one, the other is imagined', async () => {
            const ai = mockAI(answers());
            const res = await resolveImaginedPassports(input(), ai.ports);
            expect(res.mode).to.equal('short');
            expect(res.dropped.map((d) => [d.id, d.reason])).to.deep.equal([['storozh', 'extra']]);
            expect(res.heroes.map((h) => h.id)).to.deep.equal(['olga', 'petr']);
            expect(ai.count('whole_text')).to.equal(1);
            expect(ai.count('excerpts')).to.equal(0);

            const petr = res.heroes.find((h) => h.id === 'petr');
            expect(petr).to.include({ appearance: 'A grey-haired old man.', clothes: 'Felt boots.' });
            expect(petr.passport_provenance.appearance).to.deep.equal({
                origin: 'text', basis: 'explicit', quote: 'седой старик в валенках', source_offset: SOURCE.indexOf('седой старик в валенках'),
            });
            const olga = res.heroes.find((h) => h.id === 'olga');
            expect(olga.passport_provenance).to.deep.equal({
                appearance: { origin: 'imagined', basis: 'inferred' }, clothes: { origin: 'imagined', basis: 'inferred' }, video_tokens: { origin: 'imagined', basis: 'inferred' },
            });
            expect(olga).to.not.have.property('evidence');

            // ONE imagining call, only for the hero the text does not describe; book context + attributes, no plot
            expect(ai.count('imagine')).to.equal(1);
            const payload = JSON.parse(ai.calls.find((c) => c.kind === 'imagine').user);
            expect(payload.book).to.deep.equal(BOOK);
            expect(payload.heroes.map((h) => h.id)).to.deep.equal(['olga']);
            expect(payload.heroes[0].attributes).to.deep.equal({ sex: 'female', age: 'young', character: 'anxious, patient' });
        });

        it('the whole-text result is cached in the book: the next window does not call it again', async () => {
            const ai1 = mockAI(answers());
            const first = await resolveImaginedPassports(input({ candidates: [candidates[1]] }), ai1.ports);
            expect(first.cacheChanged).to.equal(true);
            expect(first.cache.short_text.source_sha256).to.equal(sha256(SOURCE));
            expect(first.cache.short_text.heroes.map((h) => h.name), 'an unverifiable quote is not cached').to.deep.equal(['Пётр']);

            const ai2 = mockAI(answers());
            const second = await resolveImaginedPassports(input({ candidates: [candidates[1]], cache: JSON.parse(JSON.stringify(first.cache)) }), ai2.ports);
            expect(ai2.calls).to.deep.equal([]);
            expect(second.cacheChanged).to.equal(false);
            expect(second.heroes[0].passport_provenance.appearance.origin).to.equal('text');
        });

        it('a hero the whole-text answer invents (quote not in the text) is not «found» — it is imagined', async () => {
            const ai = mockAI({ ...answers(), imagine: { passports: { fantom: { appearance: 'An imagined man.', clothes: 'Coat.' } } } });
            const fantom = { id: 'fantom', name: 'Фантом', role: 'protagonist', appearance: null };
            const res = await resolveImaginedPassports(input({ candidates: [fantom] }), ai.ports);
            expect(res.heroes[0].passport_provenance.appearance.origin).to.equal('imagined');
        });

        it('a failed imagining call: the hero is not created this window (pre-feature result)', async () => {
            const ai = mockAI({ ...answers(), imagine: new Error('provider down') });
            const res = await resolveImaginedPassports(input({ candidates: [candidates[0]] }), ai.ports);
            expect(res.heroes).to.deep.equal([]);
        });

        it('described characters of the window get provenance origin "text" ONLY with a verified quote', async () => {
            const ai = mockAI(answers());
            const res = await resolveImaginedPassports(input({
                candidates: [],
                described: [
                    { id: 'petr', name: 'Пётр', appearance: 'Old man', clothes: 'Felt boots', appearance_quote: 'седой старик в валенках' },
                    // a KNOWN hero (not in newIds) with an unverifiable quote: as it is, no provenance
                    { id: 'olga', name: 'Ольга', appearance: 'Young woman', appearance_quote: 'выдуманная цитата' },
                ],
            }), ai.ports);
            expect(ai.calls).to.deep.equal([]);
            expect(res.described[0].passport_provenance).to.deep.equal({
                appearance: { origin: 'text', basis: 'explicit', quote: 'седой старик в валенках', source_offset: SOURCE.indexOf('седой') },
                clothes: { origin: 'text', basis: 'explicit', quote: 'седой старик в валенках', source_offset: SOURCE.indexOf('седой') },
                video_tokens: { origin: 'text', basis: 'inferred' },
            });
            expect(res.described[1]).to.not.have.property('passport_provenance');
            expect(res.unquoted).to.equal(0);
        });

        it('a NEW hero whose look has no verifiable quote goes to the search; not found → imagined', async () => {
            const ai = mockAI(answers());
            const res = await resolveImaginedPassports(input({
                candidates: [],
                described: [{ id: 'olga', name: 'Ольга', role: 'protagonist', appearance: 'Young woman', appearance_quote: 'выдуманная цитата' }],
                newIds: ['olga'],
            }), ai.ports);
            expect(res.unquoted).to.equal(1);
            expect(ai.count('whole_text')).to.equal(1);
            expect(ai.count('imagine')).to.equal(1);
            expect(res.described).to.deep.equal([]);
            const olga = res.heroes.find((h) => h.id === 'olga');
            expect(olga.appearance).to.equal('A slender young woman with dark braided hair.');
            expect(olga.passport_provenance.appearance).to.deep.equal({ origin: 'imagined', basis: 'inferred' });
        });

        it('a NEW hero with an unverified look that the threshold drops keeps the model\'s look, without provenance', async () => {
            const ai = mockAI(answers());
            const storozh = { id: 'storozh', name: 'Сторож', role: 'minor', appearance: 'An old watchman.', appearance_quote: 'нет такой цитаты' };
            const res = await resolveImaginedPassports(input({ candidates: [], described: [storozh], newIds: ['storozh'] }), ai.ports);
            expect(res.dropped).to.deep.equal([]);
            expect(res.heroes).to.deep.equal([]);
            expect(res.described).to.deep.equal([storozh]);
            expect(ai.calls).to.deep.equal([]);
        });
    });

    // ── 3. big book: scout ─────────────────────────────────────────────────
    describe('big book: scout ahead per hero, excerpts only, cached per hero', () => {
        const filler = (n, mark) => `${mark} ` + 'Шёл снег, и город спал. '.repeat(Math.ceil(n / 24)).slice(0, n) + ' ';
        const ch1 = `Глава 1\n\nАнна вошла в залу. ${filler(3000, 'F1')}Анна молчала. Борис ждал.\n\n`;
        const ch2 = `Глава 2\n\n${filler(2000, 'F2')}Анна, рыжая девушка в зелёном платье, смеялась. Борис хмурился. ${filler(4000, 'F3')}\n\n`;
        const ch3 = `Глава 3\n\n${filler(60000, 'FAR')}Борис, огромный бородач в тулупе, вернулся.\n`;
        const SOURCE = ch1 + ch2 + ch3;
        const chapterMap = [
            { startOffset: 0, endOffset: ch1.length },
            { startOffset: ch1.length, endOffset: ch1.length + ch2.length },
            { startOffset: ch1.length + ch2.length, endOffset: SOURCE.length },
        ];
        const windowText = ch1.slice(0, 2000);
        const anna = { id: 'anna', name: 'Анна', role: 'protagonist', appearance: null, attributes: { sex: 'female' } };
        const boris = { id: 'boris', name: 'Борис', role: 'supporting', appearance: null, attributes: { sex: 'male' } };
        const answers = () => ({
            excerpts: { results: {
                anna: { found: true, appearance: 'A red-haired young woman.', clothes: 'A green dress.', quote: 'рыжая девушка в зелёном платье' },
                boris: { found: true, appearance: 'A huge bearded man.', quote: 'огромный бородач в тулупе' }, // not in his excerpts
            } },
            imagine: { passports: { boris: { appearance: 'A broad-shouldered man in his forties.', clothes: 'A dark coat.', video_tokens: ['dark coat'] } } },
        });
        const input = (extra = {}) => ({
            candidates: [anna, boris], described: [], windowText, windowStart: 0, windowEnd: windowText.length,
            sourceText: SOURCE, chapterMap, chapterIndex: 0, book: BOOK, sessionId: 's', ...extra,
        });

        it('the model sees ±300 excerpts of window → end of chapter + next chapter, never the book', async () => {
            expect(SOURCE.length).to.be.above(ip.SHORT_TEXT_CHARS);
            const ai = mockAI(answers());
            const res = await resolveImaginedPassports(input(), ai.ports);
            expect(res.mode).to.equal('scout');
            expect(res.range).to.deep.equal({ start: 0, end: ch1.length + ch2.length });
            expect(ai.count('whole_text')).to.equal(0);
            expect(ai.count('excerpts')).to.equal(1);
            const sent = JSON.parse(ai.calls.find((c) => c.kind === 'excerpts').user.replace(/^MODE: excerpts\n[^\n]*\n\n/, ''));
            expect(sent.heroes.map((h) => h.id)).to.deep.equal(['anna', 'boris']);
            for (const h of sent.heroes) {
                for (const e of h.excerpts) expect(e.length).to.be.at.most(2 * ip.EXCERPT_RADIUS + 20);
            }
            const user = ai.calls.find((c) => c.kind === 'excerpts').user;
            expect(user).to.not.include('FAR');           // chapter 3 is outside the scout range
            expect(user).to.not.include('бородач');       // … and so is Boris's description
            expect(user.length).to.be.below(8000);

            const a = res.heroes.find((h) => h.id === 'anna');
            expect(a.passport_provenance.appearance).to.deep.equal({ origin: 'text', basis: 'explicit', quote: 'рыжая девушка в зелёном платье', source_offset: SOURCE.indexOf('рыжая девушка') });
            // Boris: the model's quote is not in the excerpts it saw → not found → imagined
            const b = res.heroes.find((h) => h.id === 'boris');
            expect(b.appearance).to.equal('A broad-shouldered man in his forties.');
            expect(b.passport_provenance.appearance.origin).to.equal('imagined');
            expect(JSON.parse(ai.calls.find((c) => c.kind === 'imagine').user).heroes.map((h) => h.id)).to.deep.equal(['boris']);
        });

        it('scout cache: the second window inside the scouted range does not call the scout model', async () => {
            const ai1 = mockAI(answers());
            const first = await resolveImaginedPassports(input(), ai1.ports);
            expect(Object.keys(first.cache.scout).sort()).to.deep.equal(['anna', 'boris']);
            expect(first.cache.scout.anna).to.include({ found: true, appearance: 'A red-haired young woman.' });
            expect(first.cache.scout.boris).to.include({ found: false });

            // window 2 of chapter 1: the same heroes are candidates again (e.g. over the limit before)
            const ai2 = mockAI(answers());
            const start2 = 2000;
            const second = await resolveImaginedPassports(input({
                windowText: ch1.slice(start2, 4000), windowStart: start2, windowEnd: 4000, cache: JSON.parse(JSON.stringify(first.cache)),
            }), ai2.ports);
            expect(ai2.count('excerpts')).to.equal(0);
            expect(second.heroes.find((h) => h.id === 'anna').passport_provenance.appearance.origin).to.equal('text');
            expect(ai2.count('imagine'), 'only Boris, from what the cache says').to.equal(1);
        });

        it('a failed scout call is not cached (asked again next window); the heroes are imagined meanwhile', async () => {
            const ai = mockAI({ ...answers(), excerpts: new Error('timeout'), imagine: { passports: {
                anna: { appearance: 'A young woman.', clothes: 'A dress.' }, boris: { appearance: 'A man.', clothes: 'A coat.' },
            } } });
            const res = await resolveImaginedPassports(input(), ai.ports);
            expect(res.cache.scout).to.deep.equal({});
            expect(res.heroes.map((h) => h.passport_provenance.appearance.origin)).to.deep.equal(['imagined', 'imagined']);
        });

        it('a scout batch over SCOUT_CALL_MAX_CHARS of excerpts is split into several calls', async () => {
            const names = ['Анна', 'Борис', 'Вера', 'Глеб'];
            // dense mentions (every ~150 characters) → excerpts grow to MAX_EXCERPT_CHARS
            const dense = (n) => Array.from({ length: 6 }, () => `${n} шёл. ${'Падал снег на крыши. '.repeat(7)}`).join('');
            const block = (i) => `${filler(1500, `B${i}`)}${names.map(dense).join('')}`;
            const src = `Глава 1\n\n${Array.from({ length: 8 }, (_, i) => block(i)).join('')}\n\n` + filler(30000, 'TAIL');
            const map = [{ startOffset: 0, endOffset: src.length - 30010 }, { startOffset: src.length - 30010, endOffset: src.length }];
            const heroes = names.map((name, i) => ({ id: `s${i}`, name, role: 'supporting', appearance: null }));
            const ai = mockAI({ excerpts: { results: {} }, imagine: { passports: {} } });
            const res = await resolveImaginedPassports({
                candidates: heroes, described: [], windowText: src.slice(0, 1000), windowStart: 0, windowEnd: 1000,
                sourceText: src, chapterMap: map, chapterIndex: 0, book: BOOK, sessionId: 's',
            }, ai.ports);
            expect(res.calls.scout).to.be.above(1);
            for (const c of ai.calls.filter((x) => x.kind === 'excerpts')) {
                const sent = JSON.parse(c.user.replace(/^MODE: excerpts\n[^\n]*\n\n/, ''));
                const chars = sent.heroes.reduce((n, h) => n + h.excerpts.join('').length, 0);
                expect(chars).to.be.at.most(ip.SCOUT_CALL_MAX_CHARS + ip.MAX_EXCERPTS_PER_HERO * ip.MAX_EXCERPT_CHARS);
            }
        });

        it('the per-window limit (MAX_NEW_IMAGINED_PER_WINDOW) caps the new heroes; the rest are deferred', async () => {
            const many = ['Анна', 'Борис', 'Вера', 'Глеб', 'Дина', 'Егор'].map((name, i) => ({ id: `h${i}`, name, role: 'supporting', appearance: null }));
            const ai = mockAI({ excerpts: { results: {} }, imagine: (user) => ({ passports: Object.fromEntries(JSON.parse(user).heroes.map((h) => [h.id, { appearance: 'Someone.', clothes: 'Clothes.' }])) }) });
            const res = await resolveImaginedPassports(input({ candidates: many }), ai.ports);
            expect(res.heroes).to.have.length(ip.MAX_NEW_IMAGINED_PER_WINDOW);
            expect(res.deferred).to.have.length(2);
        });
    });

    // ── 5. the characters prompt with the flag ───────────────────────────────
    describe('characters prompt and the flag', () => {
        it('flag false: the system prompt is byte-identical to characters.md before the feature', () => {
            const raw = rule('characters');
            expect(sha256(characterPrompt(raw, false))).to.equal(CHARACTERS_MD_BEFORE);
            const ports = { prompt: () => raw, fillLang: (t) => t };
            const off = charactersTask.buildMessages({ windowText: 'x', imaginedPassports: false }, ports);
            const absent = charactersTask.buildMessages({ windowText: 'x' }, ports);
            expect(sha256(off.messages[0].content)).to.equal(CHARACTERS_MD_BEFORE);
            expect(absent.messages[0].content).to.equal(off.messages[0].content);
        });

        it('flag true: the candidates section is in, the markers are out, «NEVER invent» stays', () => {
            const on = characterPrompt(rule('characters'), true);
            expect(on).to.include('Imagined-passport mode');
            expect(on).to.include('"appearance": null');
            expect(on).to.include('NEVER invent placeholder descriptions');
            expect(on).to.not.include('<!--');
            expect(on.startsWith(characterPrompt(rule('characters'), false).trimEnd())).to.equal(true);
        });

        it('the new rules are loaded as system prompts (appearance_search, imagined_passport)', () => {
            const { SYSTEM_PROMPTS } = require('../src/services/agent-prompts');
            expect(SYSTEM_PROMPTS.appearance_search).to.include('MODE: excerpts');
            expect(SYSTEM_PROMPTS.imagined_passport).to.include('passports');
            expect(SYSTEM_PROMPTS.imagined_passport.toLowerCase()).to.not.match(/as in the (film|adaptation)\b(?![^\n]*forbidden)/);
        });
    });

    // ── 6. inside the window, before the scene split ──────────────────────────
    describe('pipeline window: before stepCreateScenes, into the registry, participants and the hero file', () => {
        let sandbox, savedBooks;
        beforeEach(() => {
            sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'imagined-'));
            savedBooks = config.BOOKS_DIR;
            config.BOOKS_DIR = path.join(sandbox, 'books');
            fs.mkdirSync(config.BOOKS_DIR);
            configureBooksRoot(() => config.BOOKS_DIR);
        });
        afterEach(() => {
            config.BOOKS_DIR = savedBooks;
            fs.rmSync(sandbox, { recursive: true, force: true });
        });

        const SOURCE = 'Глава 1\n\nЮра, высокий человек в сером пальто, вошёл. Пётр ждал его.\n— Садись, — сказал Пётр.\n— Спасибо, — ответил Юра. Сторож закрыл дверь.\n';
        const EXTRACTED = {
            characters: [
                { id: 'yura', name: 'Юра', role: 'protagonist', appearance: 'A tall man.', clothes: 'A grey coat.', appearance_quote: 'высокий человек в сером пальто' },
                { id: 'petr', name: 'Пётр', role: 'supporting', appearance: null, clothes: null, attributes: { sex: 'male', age: 'elderly' }, evidence: [{ kind: 'line', quote: 'Садись' }] },
                { id: 'storozh', name: 'Сторож', role: 'minor', appearance: null, clothes: null },
            ],
            mentions: {},
        };
        const structure = { title: 'T', author: null, chapters: [{ type: 'chapter', number: 1, title: 'Глава 1' }] };

        function makePipeline(seen) {
            const ai = mockAI({
                whole_text: { heroes: [{ name: 'Юра', appearance: 'A tall man.', clothes: 'A grey coat.', quote: 'высокий человек в сером пальто' }] },
                imagine: { passports: { petr: { appearance: 'A lean old man with a white beard.', clothes: 'A patched sheepskin coat.', video_tokens: ['white beard'] } } },
            });
            seen.ai = ai;
            seen.order = [];
            const pipelineSteps = {
                stepExtractCharacters: async (...args) => {
                    seen.order.push('characters');
                    seen.extractOptions = args[6];
                    return JSON.parse(JSON.stringify(EXTRACTED));
                },
                stepImaginedPassports: async (sessionId, input, stepIndex, progress, language) => {
                    seen.order.push('imagined');
                    return resolveImaginedPassports({ ...input, sessionId, stepIndex, language }, ai.ports);
                },
                stepGenerateVoices: async (sessionId, text, characters) => { seen.order.push('voices'); seen.voiceCharacters = characters.map((c) => c.id); return { voices: {} }; },
                stepExtractLocations: async () => [{ id: 'room', name: 'Комната' }],
                stepCreateScenes: async (sessionId, text, characters) => {
                    seen.order.push('scenes');
                    seen.sceneStepCharacters = characters.map((c) => c.id);
                    return [{ title: 'Комната', text: 'Юра вошёл. Пётр ждал его.', characters_present: characters.map((c) => c.id), location: { id: 'room' } }];
                },
                stepCreateUnits: async (sessionId, scene) => [{ type: 'narration', text: scene.text }],
                stepCreateVisuals: async (sessionId, scene) => [{ type: 'narration', text: scene.text, image: { shot: 'wide', prompt: 'a wide shot' }, video: { action: 'slow pan' } }],
                stepReconcilePassports: async (sessionId, units) => ({ units, videoTokens: [] }),
                stepReconcileVideoActions: async (sid, units) => units,
                stepPolishStoryboard: async (sid, units) => units,
                stepPolishVideoActions: async (sid, units) => units,
                stepRepairFantasyIds: async () => ({ units: [] }),
                applyRepairToScenes: () => {},
                needsVideoActionReconciliation: () => false,
            };
            return proxyquire('../src/services/agent/pipeline-runner', {
                '@animastor/parser/source-coverage': {
                    computeSceneCoverage: () => ({ ok: true, next_offset: 100, covered_end_offset: 100, scene_spans: [{ source_start: 0, source_end: 100 }] }),
                    findLastSceneEndOffset: () => ({ ok: true, source_end: 100, method: 'test' }),
                    findNarrativeStartOffset: () => 0,
                },
                '../agent-session': { updateSession: async () => {}, createSession: async () => ({ session_id: 's' }), isSessionCancelled: async () => false, isBookCancelled: async () => false },
                './pipeline-steps': pipelineSteps,
                './unit-splitter': { splitLongUnits: async (sid, scene, units) => units },
                './text-utils': { buildFallbackScenes: () => [] },
            });
        }

        async function runWindow(imaginedEnabled, { withOption = true } = {}) {
            const { bookId } = lazyBook.createDraftBook(SOURCE, lazyBook.SourceType.TXT, 't.txt');
            const draft = lazyBook.loadDraftBook(bookId);
            const seen = {};
            const mod = makePipeline(seen);
            const windowText = SOURCE.slice(9);
            const options = { rawWindowText: windowText, sourceOffsetBase: 9, chunkSize: 5, language: 'ru', epoch: '1910s', country: 'Russia' };
            if (withOption) {
                options.imaginedPassports = mod.imaginedPassportsContext(draft, imaginedEnabled, { chapterMap: [{ startOffset: 0, endOffset: SOURCE.length }], chapterIndex: 0, epoch: '1910s', country: 'Russia', title: 'T' });
            }
            const result = await mod.runPipeline('sess', windowText, heroAnalysis.registryFromBook(draft, []), [], 0, () => {}, 0, options);
            const written = lazyBook.createFromAnalysis(bookId, {
                characters: result.characters, locations: result.locations, mentions: result.mentions, scenes: result.scenes,
                possibleDuplicates: result.possibleDuplicates, imaginedPassportsCache: result.imaginedPassportsCache, structure, maxScenes: 5,
            });
            const dir = path.join(config.BOOKS_DIR, bookId);
            const read = (rel) => JSON.parse(fs.readFileSync(path.join(dir, rel), 'utf8'));
            const scenes = fs.readdirSync(path.join(dir, 'chapters')).map((f) => read(`chapters/${f}`)).flatMap((c) => c.scenes).filter((s) => s.scene_title === 'Комната');
            return { bookId, dir, read, result, written, seen, scenes };
        }

        it('flag on: the imagined hero is in the character list the scene step gets, in participants and on disk', async () => {
            const w = await runWindow(true);
            expect(w.seen.extractOptions).to.deep.equal({ imaginedPassports: true });
            expect(w.seen.order.slice(0, 4)).to.deep.equal(['characters', 'imagined', 'voices', 'scenes']);
            expect(w.seen.sceneStepCharacters).to.deep.equal(['yura', 'petr']);
            expect(w.seen.voiceCharacters).to.deep.equal(['yura', 'petr']);
            expect(w.scenes[0].participants).to.deep.equal(['yura', 'petr']);
            expect(w.written.newHeroes).to.deep.equal(['yura', 'petr']);

            const petr = w.read('characters/petr.json');
            expect(petr.passport).to.deep.equal({
                appearance: 'A lean old man with a white beard.',
                appearance_rules_version: MARK_RULES_VERSION,
                clothes: 'A patched sheepskin coat.',
                video_tokens: ['white beard'],
                provenance: { appearance: { origin: 'imagined', basis: 'inferred' }, clothes: { origin: 'imagined', basis: 'inferred' }, video_tokens: { origin: 'imagined', basis: 'inferred' } },
            });
            expect(validateCharacterFile(petr, { filename: 'petr.json' })).to.deep.equal({ valid: true, errors: [], warnings: [] });
            const yura = w.read('characters/yura.json');
            expect(yura.passport.provenance.appearance).to.deep.equal({ origin: 'text', basis: 'explicit', quote: 'высокий человек в сером пальто', source_offset: SOURCE.indexOf('высокий') });
            expect(fs.existsSync(path.join(w.dir, 'characters', 'storozh.json'))).to.equal(false);
            // the whole-text pass (short book) is cached in book.json
            expect(w.read('book.json').analysis.imagined_passports.short_text.source_sha256).to.equal(sha256(SOURCE));
            // the next window's registry has the hero, marked imagined (known-heroes ordering, voice step)
            const registry = heroAnalysis.registryFromBook(lazyBook.loadDraftBook(w.bookId), w.result.characters);
            const reg = registry.find((c) => c.id === 'petr');
            expect(reg.passport_origin).to.equal('imagined');
            expect(reg.attributes).to.deep.equal({ sex: 'male', age: 'elderly' });
        });

        it('flag off = the pre-feature run: no lookup/imagining, the same result as without the option', async () => {
            const off = await runWindow(false);
            const none = await runWindow(false, { withOption: false });
            expect(off.seen.extractOptions).to.deep.equal({ imaginedPassports: false });
            expect(off.seen.order).to.not.include('imagined');
            expect(off.seen.ai.calls).to.deep.equal([]);
            expect(off.result.characters).to.deep.equal(none.result.characters);
            expect(off.result.imaginedPassportsCache).to.equal(undefined);
            expect(fs.readdirSync(path.join(off.dir, 'characters')).sort()).to.deep.equal(['narrator.json', 'yura.json']);
            expect(off.read('characters/yura.json').passport).to.not.have.property('provenance');
            const meta = off.read('book.json');
            expect(meta.analysis && meta.analysis.imagined_passports).to.equal(undefined);
        });

        it('imaginedPassportsContext: off when the flag is false or the draft has no source', () => {
            const { imaginedPassportsContext } = require('../src/services/agent/pipeline-runner');
            expect(imaginedPassportsContext({ sourceText: 'x' }, false)).to.deep.equal({ enabled: false });
            expect(imaginedPassportsContext({}, true)).to.deep.equal({ enabled: false });
            const ctx = imaginedPassportsContext({ sourceText: 'Глава 1\n\nТекст.', book: { title: 'B', language: 'ru', analysis: { imagined_passports: { version: 1 } } }, bible: { epoch: '1920s', render_rules: { style: 'noir' } } }, true, { chapterMap: [{ startOffset: 0, endOffset: 5 }] });
            expect(ctx).to.include({ enabled: true });
            expect(ctx.book).to.deep.equal({ title: 'B', author: null, epoch: '1920s', country: null, style: 'noir', language: 'ru' });
            expect(ctx.cache).to.deep.equal({ version: 1 });
        });
    });

    // ── 7. voice ────────────────────────────────────────────────────────────
    describe('voice for a speaking hero with an imagined passport', () => {
        const ports = (seen, voices) => ({
            callAI: async (messages) => { seen.user = messages[1].content; return { voices }; },
            logConversation: async () => {}, updateSession: async () => {},
            createStep: async () => ({ step_id: 'st' }), completeStep: async () => {}, failStep: async () => {},
            voiceGenerationMessage: 'voices', prompt: () => 'PROMPT', fillLang: (t) => t, buildSkill: () => null,
        });
        const petr = {
            id: 'petr', name: 'Пётр', role: 'supporting', appearance: 'A lean old man with a white beard.', clothes: 'A coat.',
            attributes: { sex: 'male', age: 'elderly', character: 'gruff, kind' },
            passport_provenance: { appearance: { origin: 'imagined', basis: 'inferred' } },
        };

        it('the voice step asks for it with the attributes and says the appearance is imagined; timbre_source analysis', async () => {
            const seen = {};
            const characters = [JSON.parse(JSON.stringify(petr))];
            const res = await generateVoices({ windowText: '— Садись, — сказал Пётр.', characters, language: 'ru', sessionId: 's' },
                ports(seen, { petr: { timbre: 'Low, hoarse voice of an elderly man. Native Russian pronunciation.', manner: 'Short, gruff phrases.' } }));
            expect(seen.user).to.include('passport: imagined');
            expect(seen.user).to.include('attributes (from the text): sex=male, age=elderly, character=gruff, kind');
            expect(seen.user).to.include('IMAGINED, not described in the text');
            expect(res.voices.petr).to.include({ timbre_source: 'analysis' });
            expect(characters[0].voice.timbre).to.match(/elderly man/);
        });

        it('even an imagined appearance the identity predicate would call empty is accepted (explicit admission)', async () => {
            const seen = {};
            const blank = { ...JSON.parse(JSON.stringify(petr)), appearance: 'Unknown character.' };
            const res = await generateVoices({ windowText: '— Да, — сказал Пётр.', characters: [blank], language: 'ru', sessionId: 's' },
                ports(seen, { petr: { timbre: 'Low male voice of an old man. Native Russian pronunciation.' } }));
            expect(Object.keys(res.voices)).to.deep.equal(['petr']);
        });

        it('no imagined hero → the voice request carries no imagined note (pre-feature message)', async () => {
            const seen = {};
            await generateVoices({ windowText: '— Да, — сказал Юра.', characters: [{ id: 'yura', name: 'Юра', appearance: 'A tall man.' }], language: 'ru', sessionId: 's' },
                ports(seen, { yura: { timbre: 'Tenor. Native Russian pronunciation.' } }));
            expect(seen.user).to.not.include('imagined');
            expect(seen.user).to.not.include('attributes');
        });
    });

    // ── 8. known-heroes budget ──────────────────────────────────────────────
    describe('known-heroes budget (6 000 characters)', () => {
        it('imagined heroes go after the described ones of their group; none imagined → the old order', () => {
            const registry = [
                { id: 'extra_1', name: 'Эпизод', role: 'minor', passport_origin: 'imagined' },
                { id: 'side', name: 'Сосед', role: 'supporting' },
                { id: 'main_imagined', name: 'Ольга', role: 'protagonist', passport_origin: 'imagined' },
                { id: 'main', name: 'Юра', role: 'protagonist' },
            ];
            expect(formatKnownHeroes(registry, 'Эпизод, Сосед, Ольга и Юра.').included).to.deep.equal(['side', 'main', 'main_imagined', 'extra_1']);
            const plain = registry.map(({ passport_origin, ...h }) => h);
            expect(formatKnownHeroes(plain, 'Эпизод, Сосед, Ольга и Юра.').included).to.deep.equal(['extra_1', 'side', 'main_imagined', 'main']);
        });

        it('a long tail of imagined minors never pushes a described main hero out of the budget', () => {
            const imagined = Array.from({ length: 300 }, (_, i) => ({ id: `extra_${i}`, name: `Эпизодический ${i}`, role: 'minor', passport_origin: 'imagined', aliases: ['a'.repeat(30)] }));
            const registry = [...imagined, { id: 'yura', name: 'Юра', role: 'protagonist' }];
            const known = formatKnownHeroes(registry, 'Текст без имён.');
            expect(known.included[0]).to.equal('yura');
            expect(known.omitted).to.be.above(0);
        });
    });
});
