// ======================================================
// Imagined passports — `description` is not an appearance (VBOOK_FORMAT_V4 §4b)
// ======================================================
// Live run 2026-11-29 on nemotron (reports/2026-11-29/imagined-passports-
// live-check.md §4.5–4.6): the model DID follow the imagined-passport block —
// Юра / Светлана came with "appearance": null, attributes and evidence — but
// also with the usual `description` (a profession). The barrier read the
// description as an appearance: candidates 0, whole_text 0, and the profession
// ended up in passport.appearance with origin "text" and no quote.
//
// The fixtures below are the model answers of that run (texts shortened to the
// fragments the report quotes; «Мастер и Маргарита» is in the public domain).
// The LLM is a mock everywhere; nothing reaches a provider or a GPU.

'use strict';

require('./vbook-test-bindings.cjs');
const { expect } = require('chai');
const proxyquire = require('proxyquire');
const fs = require('fs');
const os = require('os');
const path = require('path');

const config = require('../src/config/runtime-config');
const lazyBook = require('@animastor/vbook-runtime/lazy-book');
const heroAnalysis = require('@animastor/vbook-runtime/hero-analysis.cjs');
const { hasTextAppearance, hasRealAppearance } = require('@animastor/vbook-runtime/character-identity');
const { validateCharacterFile } = require('@animastor/vbook-runtime/bundle-validator.cjs');
const { MARK_RULES_VERSION } = require('@animastor/vbook-runtime/appearance-marks.cjs');
const { configureBooksRoot } = require('@animastor/vbook-runtime/books-root');
const { resolveImaginedPassports } = require('@animastor/ai-analysis/tasks/character-analyzer');

const clone = (v) => JSON.parse(JSON.stringify(v));

/** Mock LLM by prompt, records every call (same contract as imagined-passports.test.js). */
function mockAI(answers) {
    const calls = [];
    const callAI = async (messages) => {
        const system = messages[0].content;
        const user = messages[1].content;
        let kind;
        if (system === 'PROMPT:imagined_passport') kind = 'imagine';
        else if (system === 'PROMPT:appearance_search') kind = user.startsWith('MODE: whole_text') ? 'whole_text' : 'excerpts';
        else kind = 'other';
        calls.push({ kind, user });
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

// ── book А «За пределами алгоритмов» (short text) ──────────────────────────
const SHORT_SOURCE = [
    'За пределами алгоритмов.', '',
    'Земля', '',
    'Юра, инженер по искусственному интеллекту, всё чаще замечал странный парадокс. Машины понимали мир всё лучше, а люди — себя всё хуже.',
    'Светлана, исследователь когнитивной инженерии, пришла к похожему выводу. Юра слушал её и молчал. Светлана говорила о свободе мышления.',
    '', 'Первый полёт', '',
    'Юра улыбнулся.',
    '— Ну что… поехали?',
    'Светлана посмотрела на рождающуюся станцию и с лёгкой улыбкой ответила:',
    '— Полетели.',
    'Юра кивнул. Светлана пристегнулась.',
].join('\n');

// nemotron, analyze_characters, book А window «Земля» (verbatim from §4.5)
const NEMOTRON_YURA_SVETLANA = {
    characters: [
        { id: 'yura', name: 'Юра', role: 'protagonist', description: 'Инженер по искусственному интеллекту, замечает парадокс технологического прогресса и понимания себя.', appearance: null, clothes: null, traits: ['аналитичный', 'наблюдательный', 'задумчивый'], attributes: { sex: 'male', age: null, social: 'инженер по искусственному интеллекту', kinship: null, character: 'аналитичный и задумчивый' }, evidence: [{ kind: 'line', quote: 'Юра, инженер по искусственному интеллекту, всё чаще замечал странный парадокс' }], aliases: [] },
        { id: 'svetlana', name: 'Светлана', role: 'supporting', description: 'Исследователь когнитивной инженерии, изучает изменение мысленных привычек и свободу мышления.', appearance: null, clothes: null, traits: ['любознательная', 'целеустремлённая', 'проницательная'], attributes: { sex: 'female', age: null, social: 'исследователь когнитивной инженерии', kinship: null, character: 'любознательная и целеустремлённая' }, evidence: [{ kind: 'line', quote: 'Светлана, исследователь когнитивной инженерии, пришла к похожему выводу' }], aliases: [] },
    ],
    mentions: {},
};

const IMAGINED_YURA_SVETLANA = {
    passports: {
        yura: { appearance: 'A lean man in his early thirties with short dark hair, a thoughtful narrow face and attentive grey eyes.', clothes: 'A dark grey technical jumpsuit with a station badge.', video_tokens: ['short dark hair', 'grey jumpsuit'] },
        svetlana: { appearance: 'A slim young woman with light brown hair in a low knot, an open face and a calm, curious look.', clothes: 'A light blue research coverall with rolled sleeves.', video_tokens: ['hair knot', 'blue coverall'] },
    },
};

// ── book В «Мастер и Маргарита», ch. 1 (public domain) ─────────────────────
const MIM_SOURCE = [
    'НИКОГДА НЕ РАЗГОВАРИВАЙТЕ С НЕИЗВЕСТНЫМИ', '',
    'Однажды весною, в час небывало жаркого заката, в Москве, на Патриарших прудах, появились два гражданина. Первый из них, одетый в летнюю серенькую пару, был маленького роста, упитан, лыс, свою приличную шляпу пирожком нес в руке, а на хорошо выбритом лице его помещались сверхъестественных размеров очки в черной роговой оправе.',
    'Пойдемте под липы, — сказал Берлиоз. Берлиоз снял шляпу. Берлиоз заговорил об Иисусе.',
    '— Нарзану нету, — ответила женщина в будочке.',
].join('\n');

const NEMOTRON_MIM = {
    characters: [
        { id: 'mikhail_berlioz', name: 'Михаил Александрович Берлиоз', role: 'protagonist', description: 'Председатель правления литературной ассоциации МАССОЛИТ и редактор.', appearance: 'Small, plump, bald man with a clean-shaven face, wearing enormous black horn-rimmed spectacles.', clothes: 'Light gray summer suit, carrying a decent straw hat in his hand.', video_tokens: ['bald head', 'enormous black horn-rimmed spectacles', 'straw hat'], appearance_quote: 'Первый из них, одетый в летнюю серенькую пару, был маленького роста, упитан, лыс' },
        { id: 'kiosk_woman', name: 'Женщина в будочке', role: 'minor', description: 'Продавщица в будочке с надписью «Пиво и воды», обслуживающая Берлиоза и Бездомного.', appearance: '', clothes: null },
    ],
    mentions: { 'женщина в будочке': 'kiosk_woman' },
};

describe('imagined passports — description is not an appearance (live run 2026-11-29)', function () {
    this.timeout(20000);
    let quiet, logged;
    beforeEach(() => {
        quiet = { log: console.log, warn: console.warn };
        logged = [];
        console.log = (...a) => { logged.push(a.join(' ')); };
        console.warn = () => {};
    });
    afterEach(() => { console.log = quiet.log; console.warn = quiet.warn; });
    const ipEvents = () => logged.filter((l) => l.startsWith('{"event":"imagined_passports"')).map((l) => JSON.parse(l));

    describe('the look predicate', () => {
        it('flag true: only appearance / clothes count, placeholders are empty, description never', () => {
            for (const c of NEMOTRON_YURA_SVETLANA.characters) {
                expect(hasTextAppearance(c), c.id).to.equal(false);
                expect(hasRealAppearance(c), `${c.id} (pre-feature barrier)`).to.equal(true);
            }
            expect(hasTextAppearance(NEMOTRON_MIM.characters[1])).to.equal(false);
            expect(hasTextAppearance({ appearance: 'Not described in the text.', clothes: 'не описана', description: 'Инженер' })).to.equal(false);
            expect(hasTextAppearance(NEMOTRON_MIM.characters[0])).to.equal(true);
            expect(hasTextAppearance({ clothes: 'grey coat' })).to.equal(true);
        });
    });

    describe('pipeline window → hero files', () => {
        let sandbox, savedBooks;
        beforeEach(() => {
            sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'imagined-descr-'));
            savedBooks = config.BOOKS_DIR;
            config.BOOKS_DIR = path.join(sandbox, 'books');
            fs.mkdirSync(config.BOOKS_DIR);
            configureBooksRoot(() => config.BOOKS_DIR);
        });
        afterEach(() => {
            config.BOOKS_DIR = savedBooks;
            fs.rmSync(sandbox, { recursive: true, force: true });
        });

        function makePipeline(extracted, answers, seen) {
            const ai = mockAI(answers);
            seen.ai = ai;
            const pipelineSteps = {
                stepExtractCharacters: async () => clone(extracted),
                stepImaginedPassports: async (sessionId, input, stepIndex, progress, language) => resolveImaginedPassports({ ...input, sessionId, stepIndex, language }, ai.ports),
                stepGenerateVoices: async (sessionId, text, characters) => { seen.voiceCharacters = characters.map((c) => c.id); return { voices: {} }; },
                stepExtractLocations: async () => [{ id: 'place', name: 'Место' }],
                stepCreateScenes: async (sessionId, text, characters) => {
                    seen.sceneStepCharacters = characters.map((c) => c.id);
                    return [{ title: 'Сцена', text: 'Сцена.', characters_present: characters.map((c) => c.id), location: { id: 'place' } }];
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

        async function runWindow(source, extracted, answers, imaginedEnabled) {
            const { bookId } = lazyBook.createDraftBook(source, lazyBook.SourceType.TXT, 'book.txt');
            const draft = lazyBook.loadDraftBook(bookId);
            const seen = {};
            const mod = makePipeline(extracted, answers, seen);
            const options = { rawWindowText: source, sourceOffsetBase: 0, chunkSize: 5, language: 'ru', epoch: '2040s', country: 'Russia' };
            options.imaginedPassports = mod.imaginedPassportsContext(draft, imaginedEnabled, { chapterMap: [{ startOffset: 0, endOffset: source.length }], chapterIndex: 0, epoch: '2040s', country: 'Russia', title: 'T' });
            const result = await mod.runPipeline('sess', source, heroAnalysis.registryFromBook(draft, []), [], 0, () => {}, 0, options);
            const written = lazyBook.createFromAnalysis(bookId, {
                characters: result.characters, locations: result.locations, mentions: result.mentions, scenes: result.scenes,
                possibleDuplicates: result.possibleDuplicates, imaginedPassportsCache: result.imaginedPassportsCache,
                imaginedPassports: result.imaginedPassports === true,
                structure: { title: 'T', author: null, chapters: [{ type: 'chapter', number: 1, title: 'Глава 1' }] }, maxScenes: 5,
            });
            const dir = path.join(config.BOOKS_DIR, bookId);
            const read = (rel) => JSON.parse(fs.readFileSync(path.join(dir, rel), 'utf8'));
            const has = (id) => fs.existsSync(path.join(dir, 'characters', `${id}.json`));
            const participants = fs.readdirSync(path.join(dir, 'chapters')).map((f) => read(`chapters/${f}`)).flatMap((c) => c.scenes || []).flatMap((s) => s.participants || []);
            return { result, written, seen, read, has, participants, dir };
        }

        it('Юра / Светлана (description + appearance:null) → candidates → whole_text:1 → imagine → origin "imagined"', async () => {
            const w = await runWindow(SHORT_SOURCE, NEMOTRON_YURA_SVETLANA, { whole_text: { heroes: [] }, imagine: IMAGINED_YURA_SVETLANA }, true);
            const ev = ipEvents();
            expect(ev).to.have.length(1);
            expect(ev[0]).to.include({ mode: 'short', candidates: 2, unquoted: 0, heroes: 2, dropped: 0 });
            expect(ev[0].calls).to.deep.equal({ whole_text: 1, scout: 0, imagine: 1 });
            expect(w.result.imaginedPassports).to.equal(true);
            // the imagining request carries the description as context
            const imagineReq = JSON.parse(w.seen.ai.calls.find((c) => c.kind === 'imagine').user);
            expect(imagineReq.heroes.find((h) => h.id === 'yura').description).to.match(/^Инженер по искусственному интеллекту/);

            for (const id of ['yura', 'svetlana']) {
                const hero = w.read(`characters/${id}.json`);
                const expected = IMAGINED_YURA_SVETLANA.passports[id];
                expect(hero.passport).to.deep.equal({
                    appearance: expected.appearance,
                    appearance_rules_version: MARK_RULES_VERSION,
                    clothes: expected.clothes,
                    video_tokens: expected.video_tokens,
                    provenance: {
                        appearance: { origin: 'imagined', basis: 'inferred' },
                        clothes: { origin: 'imagined', basis: 'inferred' },
                        video_tokens: { origin: 'imagined', basis: 'inferred' },
                    },
                });
                expect(hero.passport.appearance).to.not.match(/инженер|исследователь/i);
                expect(validateCharacterFile(hero, { filename: `${id}.json` })).to.deep.equal({ valid: true, errors: [], warnings: [] });
            }
            expect(w.participants).to.include.members(['yura', 'svetlana']);
            expect(w.seen.voiceCharacters).to.include.members(['yura', 'svetlana']);
            expect(w.read('book.json').analysis.imagined_passports.short_text.heroes).to.deep.equal([]);
        });

        it('kiosk_woman (minor, few mentions) → an extra: no hero file, no profession as appearance; Берлиоз keeps origin "text" + quote', async () => {
            const w = await runWindow(MIM_SOURCE, NEMOTRON_MIM, { whole_text: { heroes: [] }, imagine: { passports: {} } }, true);
            const ev = ipEvents();
            expect(ev[0]).to.include({ candidates: 1, heroes: 0, dropped: 1 });
            expect(ev[0].calls).to.deep.equal({ whole_text: 0, scout: 0, imagine: 0 });
            expect(logged.some((l) => /"kiosk_woman" not a hero this window \((extra|generic)\)/.test(l))).to.equal(true);
            expect(w.has('kiosk_woman')).to.equal(false);
            expect(w.participants).to.not.include('kiosk_woman');

            const berlioz = w.read('characters/mikhail_berlioz.json');
            const quote = NEMOTRON_MIM.characters[0].appearance_quote;
            expect(berlioz.passport.appearance).to.equal(NEMOTRON_MIM.characters[0].appearance);
            expect(berlioz.passport.provenance.appearance).to.deep.equal({ origin: 'text', basis: 'explicit', quote, source_offset: MIM_SOURCE.indexOf(quote) });
            expect(berlioz.passport.provenance.clothes).to.deep.equal({ origin: 'text', basis: 'explicit', quote, source_offset: MIM_SOURCE.indexOf(quote) });
            expect(berlioz.passport.provenance.video_tokens).to.deep.equal({ origin: 'text', basis: 'inferred' });
        });

        it('a new hero whose look comes without a verifiable quote: the search finds it → origin "text" with the found quote', async () => {
            const extracted = { characters: [{ ...NEMOTRON_MIM.characters[0], appearance_quote: 'цитата, которой в тексте нет' }], mentions: {} };
            const found = { name: 'Берлиоз', aliases: ['Михаил Александрович Берлиоз'], appearance: 'A short, plump, bald man with huge horn-rimmed glasses.', clothes: 'A light grey summer suit.', quote: 'был маленького роста, упитан, лыс' };
            const w = await runWindow(MIM_SOURCE, extracted, { whole_text: { heroes: [found] }, imagine: { passports: {} } }, true);
            const ev = ipEvents();
            expect(ev[0]).to.include({ candidates: 0, unquoted: 1, heroes: 1 });
            expect(ev[0].calls).to.deep.equal({ whole_text: 1, scout: 0, imagine: 0 });
            const berlioz = w.read('characters/mikhail_berlioz.json');
            expect(berlioz.passport.appearance).to.equal(found.appearance);
            expect(berlioz.passport.provenance.appearance).to.deep.equal({ origin: 'text', basis: 'explicit', quote: found.quote, source_offset: MIM_SOURCE.indexOf(found.quote) });
        });

        it('flag false: the pre-feature hero (description fallback), no provenance, no placeholder in clothes / video_tokens', async () => {
            // book Б of the live run: what nemotron gives with the block cut out of the prompt
            const extracted = {
                characters: [{ id: 'yura', name: 'Юра', role: 'protagonist', description: 'Инженер и пилот орбитального корабля.', appearance: 'Young adult man with a calm, confident expression and a gentle smile.', clothes: 'Not described in the text.' }],
                mentions: {},
            };
            const w = await runWindow(SHORT_SOURCE, extracted, {}, false);
            expect(ipEvents()).to.deep.equal([]);
            expect(w.seen.ai.calls).to.deep.equal([]);
            expect(w.result.imaginedPassports).to.equal(false);
            const yura = w.read('characters/yura.json');
            expect(yura.passport).to.deep.equal({
                appearance: 'Young adult man with a calm, confident expression and a gentle smile.',
                appearance_rules_version: MARK_RULES_VERSION,
                clothes: '',
                video_tokens: ['young adult man with a calm, confident expression and a gentle smile.'],
            });
            const meta = w.read('book.json');
            expect(meta.analysis && meta.analysis.imagined_passports).to.equal(undefined);
        });
    });
});
