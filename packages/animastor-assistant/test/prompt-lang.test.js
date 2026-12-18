// ======================================================
// @animastor/assistant 0.7.0 — the model fields are written in English
// ======================================================
// LANGUAGE_ARCHITECTURE §8. The routes run whole, over fake ports, a scripted
// model and the REAL lint of the monorepo (the host injects it the same way):
//   - Russian in appearance → one retry → English → saved;
//   - Russian twice → refused, nothing saved, the reason in the UI language;
//   - the reply of a saved edit names the fields written in English;
//   - fields in the language of the book and page inscriptions pass;
//   - the same over a connector (tool calls inside the text).

'use strict';

const { expect } = require('chai');
const { createChatEngine, createAssistantRoutes } = require('../src/index.cjs');
const { interfaceLang, languageRetryPrompt, FIELD_LABELS } = require('../src/prompt-lang.cjs');
const promptLangLint = require('../../animastor-vbook-runtime/src/prompt-lang-lint.cjs');
const pagesLib = require('../../animastor-vbook-runtime/src/pages.cjs');
const { pagePrompt } = pagesLib;

const RU_APPEARANCE = 'Светло-русые волосы, голубые глаза';
const EN_APPEARANCE = 'Light brown hair, blue eyes, café-au-lait birthmark';
const clone = (v) => JSON.parse(JSON.stringify(v));

const BOOK = {
    manifest: {},
    book: { title: 'Книга', cover: { page_id: 'pg-00000001', kind: 'cover', text: 'Книга', style: 'soviet_book_page', image: { prompt: pagePrompt('cover', 'Книга', 'soviet_book_page') } } },
    heroes: [
        { id: 'narrator', name: 'Рассказчик', voice: { timbre: 'Low voice', timbre_source: 'analysis' } },
        {
            id: 'yura', name: 'Юра',
            passport: { appearance: 'Dark hair, brown eyes', clothes: 'старая куртка' }, // clothes: an old Russian value
            voice: { timbre: 'Young tenor', manner: 'Fast', timbre_source: 'analysis' },
        },
    ],
    chapters: [{ chapter_id: 'ch-1', title: 'Глава', scenes: [{ scene_id: 'sc-1', participants: ['yura'], units: [{ id: 'iu-1', text: 'Текст' }] }] }],
};

const appearance = (value) => ({ op: 'replace', path: '/heroes/yura/passport/appearance', value });
const call = (...patches) => ({ id: 'c1', type: 'function', function: { name: 'edit_book', arguments: JSON.stringify({ patches }) } });
const answer = (content, ...calls) => ({ choices: [{ message: { content, ...(calls.length ? { tool_calls: calls } : {}) }, finish_reason: 'stop' }] });

const engineDeps = { validateBundleObject: () => ({ valid: true, errors: [] }), aiProfile: null, promptLangLint, pages: pagesLib };

/** The contour over fakes: `script` — the answers of the model, in order. */
function contour(script, { connector = false, deps = {} } = {}) {
    const routes = {};
    const app = {};
    for (const m of ['get', 'post', 'patch', 'delete']) app[m] = (p, h) => { routes[`${m} ${p}`] = h; };
    const state = { book: clone(BOOK), saves: 0, requests: [], session: { id: 's1', book_id: 'b1', mode: 'edit', messages: [] } };
    const next = (messages) => {
        state.requests.push(messages);
        if (script.length === 0) throw new Error('unexpected model call');
        return script.shift();
    };
    createAssistantRoutes(app, null, {
        chatEngine: createChatEngine({}, { ...engineDeps, ...deps }),
        utils: { log: () => {} },
        assistantPorts: {
            loadBook: () => clone(state.book),
            persistBook: async (_id, book) => { state.book = book; state.saves++; },
            resolveChatAI: async () => (connector
                ? { transport: 'connector', connectorId: 'k', model: 'm', source: 'private-local' }
                : { apiKey: 'k', baseUrl: 'http://model', model: 'm', source: 'system' }),
            sessionRepo: {
                getSession: async () => state.session,
                getMessages: async () => state.session.messages,
                setMessages: async (_id, messages) => { state.session.messages = messages; },
            },
            chatTransport: {
                safeFetch: async (_url, init) => {
                    const r = next(JSON.parse(init.body).messages);
                    return r.status ? { ok: false, status: r.status, text: async () => 'down' } : { ok: true, status: 200, json: async () => r };
                },
                runSharedInference: async (_ai, body, opts) => {
                    const content = next(body.messages);
                    if (opts.onDelta) opts.onDelta(content);
                    return { ok: true, content, finishReason: 'stop' };
                },
                describeSharedError: (c) => c,
                chatAiSourceToken: () => 'system',
            },
        },
    });
    const body = (message, lang) => ({ body: { session_id: 's1', book_id: 'b1', mode: 'edit', message, ...(lang ? { lang } : {}) } });
    const errors = [];
    state.chat = async (message, lang) => {
        let out = null;
        const res = { status(c) { this.code = c; return this; }, json(v) { out = v; return this; }, on() {}, removeListener() {} };
        await routes['post /api/v1/ai/chat'](body(message, lang), res);
        return out;
    };
    state.stream = async (message, lang) => {
        let raw = '';
        const res = { status() { return this; }, setHeader() {}, write(s) { raw += s; }, end() {}, on() {}, removeListener() {}, json(v) { errors.push(v); } };
        await routes['post /api/v1/ai/chat/stream'](body(message, lang), res);
        expect(errors).to.deep.equal([]);
        return JSON.parse(/event: done\ndata: (.*)/.exec(raw)[1]);
    };
    state.yura = () => state.book.heroes.find((h) => h.id === 'yura');
    return state;
}

describe('PL1: the rule in the prompt and in the tool', () => {
    const engine = createChatEngine({}, engineDeps);
    const prompt = engine.buildChatSystemPrompt({ mode: 'edit', topic: 'book', lang: 'ru' });

    it('the edit prompt lists the English fields and the fields in the language of the book', () => {
        expect(prompt).to.match(/ALWAYS in English/);
        for (const f of ['appearance', 'clothes', 'video_tokens', 'look_patch', 'voice.timbre', 'voice.manner', 'negative', 'lighting', 'video.action', 'then.action', 'description', 'environment', 'render_rules.style', 'country', 'epoch']) {
            expect(prompt, f).to.include(f);
        }
        expect(prompt).to.match(/language of the BOOK: hero `name`, `aliases`, `notes`, `behaviour\.profile`/);
    });
    it('«Always reply in …» is about the reply only', () => {
        for (const lang of ['ru', 'auto']) {
            expect(engine.buildChatSystemPrompt({ mode: 'edit', lang })).to.match(/Always reply in .*text of your reply only, never about the values/);
        }
    });
    it('edit_book carries the rule in short', () => {
        expect(engine.toolDefinitions.EDIT_BOOK_TOOL.function.description).to.match(/ALWAYS written in English.*behaviour\.profile stay in the language of the book/);
    });
    it('every field kind of the lint has a label in both languages', () => {
        const src = require('fs').readFileSync(require.resolve('../../animastor-vbook-runtime/src/prompt-lang-lint.cjs'), 'utf8');
        const kinds = [...src.matchAll(/\badd\('([^']+)'/g)].map((m) => m[1]);
        const all = [...kinds, ...['appearance', 'clothes', 'video_tokens'].map((f) => `passport.${f}`), ...['prompt', 'shot', 'style', 'lighting', 'quality', 'negative'].map((f) => `image.${f}`)];
        expect(kinds).to.have.length.greaterThan(8);
        for (const k of all) expect(FIELD_LABELS[k], k).to.have.all.keys('ru', 'en');
    });
    it('interfaceLang: the client language wins, auto — by the message', () => {
        expect(interfaceLang('ru', 'hello')).to.equal('ru');
        expect(interfaceLang('en', 'привет')).to.equal('en');
        expect(interfaceLang('auto', 'привет')).to.equal('ru');
        expect(interfaceLang(undefined, 'hello')).to.equal('en');
    });
    it('the retry prompt quotes the operations unless they are too large', () => {
        const f = [{ path: '/x', fragment: 'я' }];
        expect(languageRetryPrompt(f, [{ op: 'add' }])).to.include('[{"op":"add"}]');
        expect(languageRetryPrompt(f, [{ value: 'x'.repeat(20000) }])).to.not.include('xxxx');
    });
});

describe('PL2: an edit with model fields (cloud model)', () => {
    for (const route of ['chat', 'stream']) {
        it(`${route}: Russian → one retry → English: saved once, the reply says so in Russian`, async () => {
            const c = contour([answer('', call(appearance(RU_APPEARANCE))), answer('', call(appearance(EN_APPEARANCE)))]);
            const r = await c[route]('сделай Юру светло-русым', 'ru');
            expect(c.requests).to.have.length(2);
            const retry = c.requests[1][c.requests[1].length - 1];
            expect(retry.role).to.equal('user');
            expect(retry.content).to.include('/heroes/yura/passport/appearance');
            expect(retry.content).to.include(RU_APPEARANCE);
            expect(c.saves).to.equal(1);
            expect(c.yura().passport.appearance).to.equal(EN_APPEARANCE);
            expect(r).to.include({ edit_outcome: 'applied', patches_applied: 1 });
            expect(r.reply).to.equal('✅ Изменения внесены в книгу: 1.\n\nОписание для моделей генерации записано по-английски (внешность).\n\nЕщё не на английском: одежда. Перевести?');
        });

        it(`${route}: Russian twice → refused: nothing saved, the reason in the interface language`, async () => {
            const c = contour([answer('Готово!', call(appearance(RU_APPEARANCE))), answer('Готово!', call(appearance(RU_APPEARANCE)))]);
            const r = await c[route]('сделай Юру светло-русым', 'ru');
            expect(c.requests).to.have.length(2);
            expect(c.saves).to.equal(0);
            expect(c.yura().passport.appearance).to.equal('Dark hair, brown eyes');
            expect(r).to.include({ edit_outcome: 'rejected', patches_applied: 0 });
            expect(r.reply).to.match(/^⚠️ Книга НЕ изменена: поля для моделей генерации должны быть на английском.*\(внешность\)/);
            expect(r.reply).to.not.include('Готово');
            expect(r.tool_results[0]).to.include({ code: 'prompt_field_not_english' });
        });
    }

    it('the refusal and the applied reply follow an English interface', async () => {
        let c = contour([answer('', call(appearance(RU_APPEARANCE))), answer('', call(appearance(RU_APPEARANCE)))]);
        expect((await c.chat('сделай', 'en')).reply).to.match(/^⚠️ The book was NOT changed: the fields for the generation models must be in English.*\(appearance\)/);
        c = contour([answer('', call(appearance(EN_APPEARANCE)))]);
        expect((await c.chat('make', 'en')).reply).to.equal('✅ Changes applied: 1 change(s) to the book.\n\nThe description for the generation models was written in English (appearance).\n\nStill not in English: clothes. Translate?');
    });

    it('English at once (with diacritics) → no retry; the line follows the text of the model', async () => {
        const c = contour([answer('Внешность изменена.', call(
            appearance(EN_APPEARANCE),
            { op: 'replace', path: '/heroes/yura/passport/clothes', value: 'Grey coat' },
            { op: 'replace', path: '/heroes/yura/voice/timbre', value: 'Deep bass' },
        ))]);
        const r = await c.chat('измени', 'ru');
        expect(c.requests).to.have.length(1);
        expect(r.reply).to.equal('Внешность изменена.\n\nОписание для моделей генерации записано по-английски (внешность, одежда, тембр голоса).');
    });

    it('a retry without an edit, or an upstream error on it → refused', async () => {
        for (const second of [answer('Извините.'), { status: 500 }]) {
            const c = contour([answer('', call(appearance(RU_APPEARANCE))), second]);
            const r = await c.chat('измени', 'ru');
            expect(r.edit_outcome).to.equal('rejected');
            expect(r.reply).to.match(/^⚠️ Книга НЕ изменена/);
            expect(c.saves).to.equal(0);
        }
    });

    it('two calls, one of them Russian: nothing is saved before the retry; refused again → the good call is kept and reported', async () => {
        const good = call({ op: 'replace', path: '/book/title', value: 'Новое' });
        const bad = call(appearance(RU_APPEARANCE));
        let c = contour([answer('', good, bad), answer('', good, call(appearance(EN_APPEARANCE)))]);
        let r = await c.chat('измени', 'ru');
        expect(c.saves).to.equal(1);
        expect(r.patches_applied).to.equal(2);
        c = contour([answer('', good, bad), answer('', good, bad)]);
        r = await c.chat('измени', 'ru');
        expect(c.saves).to.equal(1);
        expect(c.book.book.title).to.equal('Новое');
        expect(c.yura().passport.appearance).to.equal('Dark hair, brown eyes');
        expect(r.reply).to.match(/^✅ Изменения внесены в книгу: 1\.\n\n⚠️ Часть изменений НЕ внесена: .*внешность/);
    });

    it('a claim without a call, then a Russian edit → the language retry still happens once', async () => {
        const c = contour([answer('Готово, изменил внешность.'), answer('', call(appearance(RU_APPEARANCE))), answer('', call(appearance(EN_APPEARANCE)))]);
        const r = await c.chat('измени', 'ru');
        expect(c.requests).to.have.length(3);
        expect(r.edit_outcome).to.equal('applied');
    });

    it('fields in the language of the book are free; no written-in-English line, the old Russian clothes are named', async () => {
        const c = contour([answer('', call(
            { op: 'replace', path: '/heroes/yura/name', value: 'Юрий' },
            { op: 'add', path: '/heroes/yura/notes', value: 'Заметка' },
            { op: 'add', path: '/heroes/yura/behaviour/profile', value: { baseline: 'Спокоен', quirks: ['Щурится'] } },
            { op: 'replace', path: '/chapters/0/scenes/0/units/0/text', value: 'Новый текст' },
        ))]);
        const r = await c.chat('измени', 'ru');
        expect(r.reply).to.equal('✅ Изменения внесены в книгу: 4.\n\nЕщё не на английском: одежда. Перевести?');
        expect(c.requests).to.have.length(1); // the old Russian clothes of yura do not block either
    });

    it('a page: a Russian inscription passes, Russian instructions do not', async () => {
        let c = contour([answer('', call({ op: 'replace', path: '/pages/pg-00000001/text', value: 'Новая обложка' }))]);
        let r = await c.chat('измени', 'ru');
        expect(r.reply).to.equal('✅ Изменения внесены в книгу: 1.');
        // §6.5 (0.8.0): the text is laid over the picture — a new text does not touch the prompt
        expect(c.book.book.cover.text).to.equal('Новая обложка');
        expect(c.book.book.cover.image.prompt).to.equal(pagePrompt('cover', 'Книга', 'soviet_book_page'));
        const prompt = { op: 'replace', path: '/pages/pg-00000001/image/prompt', value: 'старая обложка. text on the page: "Книга"' };
        c = contour([answer('', call(prompt)), answer('', call(prompt))]);
        r = await c.chat('измени', 'ru');
        expect(r.edit_outcome).to.equal('rejected');
    });

    it('without the injected lint the language is not checked', async () => {
        const c = contour([answer('', call(appearance(RU_APPEARANCE)))], { deps: { promptLangLint: undefined } });
        expect((await c.chat('измени', 'ru')).edit_outcome).to.equal('applied');
    });
});

describe('PL3: the same over a connector', () => {
    const embedded = (p) => JSON.stringify({ name: 'edit_book', arguments: { patches: [p] } });
    for (const route of ['chat', 'stream']) {
        it(`${route}: retry → saved; twice → refused`, async () => {
            let c = contour([embedded(appearance(RU_APPEARANCE)), embedded(appearance(EN_APPEARANCE))], { connector: true });
            let r = await c[route]('измени', 'ru');
            expect(r.edit_outcome).to.equal('applied');
            expect(c.yura().passport.appearance).to.equal(EN_APPEARANCE);
            c = contour([embedded(appearance(RU_APPEARANCE)), embedded(appearance(RU_APPEARANCE))], { connector: true });
            r = await c[route]('измени', 'ru');
            expect(r.edit_outcome).to.equal('rejected');
            expect(c.saves).to.equal(0);
        });
    }
});

describe('PL4: a timbre written by the assistant is the user\'s', () => {
    const engine = createChatEngine({}, engineDeps);
    const apply = (...patches) => {
        const r = engine.applyPatchesValidated(BOOK, patches);
        expect(r.errors).to.deep.equal([]);
        return Object.fromEntries(r.result.heroes.map((h) => [h.id, h.voice && h.voice.timbre_source]));
    };
    it('voice.timbre, the whole voice, a new hero → user; the others stay', () => {
        expect(apply({ op: 'replace', path: '/heroes/yura/voice/timbre', value: 'Bass' })).to.deep.equal({ narrator: 'analysis', yura: 'user' });
        expect(apply({ op: 'replace', path: '/heroes/yura/voice', value: { timbre: 'Bass', manner: 'Slow' } }).yura).to.equal('user');
        expect(apply({ op: 'add', path: '/heroes/anna', value: { name: 'Анна', voice: { timbre: 'Soprano' } } }).anna).to.equal('user');
    });
    it('manner only → the source of the timbre stays', () => {
        expect(apply({ op: 'replace', path: '/heroes/yura/voice/manner', value: 'Slow' }).yura).to.equal('analysis');
    });
});
