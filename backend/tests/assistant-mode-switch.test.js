// =====================================================
// Assistant mode switch — the model is told the mode changed (assistant 0.7.2)
// =====================================================
// Prod 12.12.2026, book ba_1796839257586: in Conversation the assistant
// answered «switch to the Edit mode» (and pasted the full translation); the
// user switched the same chat to Edit and repeated the request — the reply was
// the same word for word, edit_book was never called, although the Edit-mode
// turn offered the tool. The history carried the old answer and nothing told
// the model that it was outdated.
//
// The whole contour runs with the REAL host legs (book on disk, Book Model,
// bundle validator, assistant-ports persist); only the cloud model is a local
// stub that records every request and replays scripted answers.
//   1. Conversation → Edit in one session: the request has the switch note
//      (right before the last user message) and the edit_book tool;
//   2. the same on the non-streaming route with the frontend `messages` array;
//   3. a locked book: no tool, the prompt names the lock, the refusal names the
//      lock instead of «switch to the Edit mode»;
//   4. a saved hero edit leaves another non-English model field → the reply
//      names it and offers the translation.

'use strict';

require('./vbook-test-bindings.cjs');
const { expect } = require('chai');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const express = require('express');

const config = require('../src/config/runtime-config');
const book = require('../src/book');
const lazyBook = require('../src/book/lazy-book');
const bookModel = require('../src/book/book-model.cjs');
const bundleValidator = require('../src/book/bundle-validator.cjs');
const { createAssistantPorts } = require('../src/services/assistant-ports.cjs');
const { emptyBehaviourGlobals } = require('@animastor/vbook-runtime/character-validator.cjs');
const { defaultNarrator } = require('@animastor/vbook-runtime/lazy-book/draft');
const promptLangLint = require('@animastor/vbook-runtime/prompt-lang-lint');
const { safeFetch } = require('@animastor/url-safety');
const assistant = require('@animastor/assistant');

const ORIG_BOOKS_DIR = config.BOOKS_DIR;

function bookWithHero(bookId, { locked = false, manner = 'Спокойная, уверенная манера речи.' } = {}) {
    const b = {
        manifest: {
            vbook_version: 5, book_id: bookId, build_id: `manual_${Date.now()}`,
            created_at: new Date().toISOString(), ...(locked ? { locked: true } : {}),
        },
        book: {
            book_id: bookId, title: 'New book', author: '', language: 'ru',
            structure: { chapters_order: ['ch-9927d41b.json'], characters_order: ['narrator', 'yura'] },
            defaults: { narration_voice: 'narrator' },
        },
        bible: {},
        heroes: [
            defaultNarrator('ru'),
            {
                schema: 'animastor.character/1', id: 'yura', name: 'Юра',
                passport: { appearance: 'Young engineer, about thirty years old.', clothes: 'Simple modern clothing.' },
                voice: { timbre: 'Calm male voice of medium timbre.', manner },
            },
        ],
        behaviour: emptyBehaviourGlobals(),
        locations: {},
        chapters: [{
            chapter_id: 'ch-9927d41b', title: 'New chapter', type: 'chapter',
            scenes: [{
                scene_id: 'sc-31d19003', scene_title: 'Scene 1', type: 'narration', participants: ['yura'],
                audio: { voice: 'narrator', full_text: '' },
                units: [{ id: 'iu-409eacdd', type: 'narration', text: 'Юра вошёл в комнату.' }],
            }],
        }],
    };
    return b;
}

function memorySessionRepo() {
    const sessions = new Map();
    return {
        sessions,
        async listSessionsForBook(bookId) { return [...sessions.values()].filter((s) => s.book_id === bookId); },
        async getSession(id) { return sessions.get(id) || null; },
        async getMessages(id) { return [...((sessions.get(id) || {}).messages || [])]; },
        async createSession(s) { sessions.set(s.id, { ...s, messages: [...(s.messages || [])] }); return s; },
        async setMessages(id, messages, _at, mode) {
            const s = sessions.get(id);
            if (s) { s.messages = messages; if (mode != null) s.mode = mode; }
        },
        async renameSession() {},
        async deleteSession(id) { sessions.delete(id); },
        async getBookIdForSession(id) { return (sessions.get(id) || {}).book_id || null; },
        async purgeSessionsForBook() {},
    };
}

const toolCall = (patches, id = 'call_1') => ({
    id, type: 'function', function: { name: 'edit_book', arguments: JSON.stringify({ patches }) },
});
const answer = ({ content = '', toolCalls, finish = 'stop' } = {}) => ({
    choices: [{ index: 0, message: { role: 'assistant', content, ...(toolCalls ? { tool_calls: toolCalls } : {}) }, finish_reason: finish }],
});

const EDIT_NOTE = 'Mode changed to Edit: you now have the edit_book tool and must use it to apply changes; earlier replies saying you cannot edit are outdated.';
const CONVERSATION_NOTE = 'Mode changed to Conversation: you no longer have the edit_book tool';

describe('Assistant mode switch (assistant 0.7.2)', function () {
    this.timeout(20000);
    let tmpDir; let bookId; let upstream; let upstreamBase; let script; let bodies;
    let app; let server; let base; let sessionRepo;

    before(async () => {
        upstream = http.createServer((req, res) => {
            let raw = '';
            req.on('data', (c) => { raw += c; });
            req.on('end', () => {
                bodies.push(JSON.parse(raw || '{}'));
                const next = script.shift() || answer({ content: '' });
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify(next));
            });
        });
        await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
        upstreamBase = `http://127.0.0.1:${upstream.address().port}/v1`;
    });
    after(async () => { await new Promise((r) => upstream.close(r)); });

    beforeEach(async () => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'assistant-mode-switch-'));
        config.BOOKS_DIR = tmpDir;
        bookId = `new_book_${Date.now()}`;
        book.saveBookBundle(bookWithHero(bookId));
        script = [];
        bodies = [];
        sessionRepo = memorySessionRepo();
        const chatEngine = assistant.createChatEngine(config, {
            validateBundleObject: bundleValidator.validateBundleObject, aiProfile: null,
            promptLangLint,
        });
        const ports = createAssistantPorts({
            bookModel, book, lazyBook, bundleValidator,
            providerGateway: {
                chat: {
                    resolveProvider: async () => ({
                        baseUrl: upstreamBase, apiKey: 'test-key', model: 'nvidia/test-model',
                        source: 'system', validatePublic: false,
                    }),
                    sourceToken: () => 'system',
                },
            },
            chatEngine,
            sessionRepo,
            urlSafety: { safeFetch },
            sharedPool: { runSharedInference: async () => ({ ok: false, code: 'runtime_error' }), describeSharedError: () => 'x' },
            log: () => {},
        });
        app = express();
        app.use(express.json({ limit: '5mb' }));
        assistant.createAssistantRoutes(app, null, {
            chatEngine,
            assistantPorts: ports,
            utils: { log: () => {} },
        });
        server = http.createServer(app);
        await new Promise((r) => server.listen(0, '127.0.0.1', r));
        base = `http://127.0.0.1:${server.address().port}`;
    });

    afterEach(async () => {
        await new Promise((r) => server.close(r));
        config.BOOKS_DIR = ORIG_BOOKS_DIR;
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    async function createSession(mode) {
        const r = await fetch(`${base}/api/v1/ai/sessions`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ book_id: bookId, mode }),
        });
        const j = await r.json();
        return j.session_id || j.id || (j.session && j.session.id);
    }

    async function streamTurn(sessionId, message, mode) {
        const r = await fetch(`${base}/api/v1/ai/chat/stream`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ session_id: sessionId, book_id: bookId, message, mode, lang: 'ru' }),
        });
        const text = await r.text();
        const frames = text.split('\n\n').filter(Boolean).map((f) => {
            const ev = /event: (\w+)/.exec(f); const data = /data: (.*)/.exec(f);
            return { event: ev && ev[1], data: data ? JSON.parse(data[1]) : null };
        }).filter((f) => f.event);
        return frames.find((f) => f.event === 'done' || f.event === 'error');
    }

    const lastSystem = (body) => body.messages[body.messages.length - 2];

    it('1. Conversation → Edit in one session: the switch note and edit_book reach the model', async () => {
        script.push(
            answer({ content: 'Это режим обсуждения — переключитесь в режим «Редактор».' }),
            answer({
                content: '',
                toolCalls: [toolCall([{ op: 'replace', path: '/heroes/yura/passport/appearance', value: 'A young engineer about thirty years old.' }])],
            }),
        );
        const sid = await createSession('conversation');

        const first = await streamTurn(sid, 'переведи описание Юры на английский', 'conversation');
        expect(first.event).to.equal('done');
        expect(bodies[0].tools).to.equal(undefined);

        const second = await streamTurn(sid, 'переведи описание Юры на английский', 'edit');
        expect(second.event).to.equal('done');
        expect(second.data.edit_outcome).to.equal('applied');

        // tools were offered in the Edit turn
        expect(bodies[1].tools.map((t) => t.function.name)).to.deep.equal(['edit_book']);
        // the note is a system message right before the last user message
        expect(lastSystem(bodies[1])).to.deep.equal({ role: 'system', content: EDIT_NOTE });
        expect(bodies[1].messages[bodies[1].messages.length - 1].role).to.equal('user');

        // the switch is visible after a reload: the stored assistant message carries its turn mode
        const stored = sessionRepo.sessions.get(sid).messages;
        const assistants = stored.filter((m) => m.role === 'assistant');
        expect(assistants.map((m) => m.mode)).to.deep.equal(['conversation', 'edit']);
        expect(stored.filter((m) => m.role === 'user').map((m) => m.content))
            .to.deep.equal(['переведи описание Юры на английский', 'переведи описание Юры на английский']);
    });

    it('2. the same note on the non-streaming route with the frontend messages array', async () => {
        script.push(
            answer({ content: 'Read-only conversation: switch to the Edit mode.' }),
            answer({ content: 'Applied.', toolCalls: [toolCall([{ op: 'add', path: '/heroes/yura/passport/video_tokens', value: ['light-blonde hair'] }])] }),
        );
        const sid = await createSession('conversation');
        await streamTurn(sid, 'translate the hero', 'conversation');

        const history = [
            { role: 'user', content: 'translate the hero' },
            { role: 'assistant', content: 'Read-only conversation: switch to the Edit mode.' },
            { role: 'user', content: 'translate the hero' },
        ];
        const r = await fetch(`${base}/api/v1/ai/chat`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ session_id: sid, book_id: bookId, messages: history, mode: 'edit', lang: 'en' }),
        });
        expect(r.status).to.equal(200);
        expect(bodies[1].tools.map((t) => t.function.name)).to.deep.equal(['edit_book']);
        expect(lastSystem(bodies[1])).to.deep.equal({ role: 'system', content: EDIT_NOTE });
        expect(bodies[1].messages[bodies[1].messages.length - 1]).to.deep.equal({ role: 'user', content: 'translate the hero' });
    });

    it('3. a locked book: no tool, the lock is the reason — not «switch to the Edit mode»', async () => {
        book.saveBookBundle(bookWithHero(bookId, { locked: true }));
        script.push(answer({
            content: '',
            toolCalls: [toolCall([{ op: 'replace', path: '/heroes/yura/passport/appearance', value: 'A young engineer.' }])],
        }));
        const sid = await createSession('edit');
        const done = await streamTurn(sid, 'переведи внешность Юры на английский', 'edit');

        expect(done.event).to.equal('done');
        expect(bodies[0].tools).to.equal(undefined);
        const system = bodies[0].messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n');
        expect(system).to.match(/The book is LOCKED/);
        expect(system).to.match(/unlock the book/);
        expect(done.data.edit_outcome).to.equal('rejected');
        expect(done.data.reply).to.match(/заблокирована/);
        expect(done.data.reply).to.not.match(/Редактор/);
        // nothing was saved
        expect(bookModel.loadBook(bookId, { mode: 'lazy' }).heroes.find((h) => h.id === 'yura').passport.appearance)
            .to.equal('Young engineer, about thirty years old.');
    });

    it('4. a saved hero edit names the hero\'s other fields that are still not English', async () => {
        script.push(answer({
            content: '',
            toolCalls: [toolCall([{
                op: 'replace', path: '/heroes/yura/passport/appearance',
                value: 'A young engineer about thirty years old, short light-blonde hair, blue eyes.',
            }])],
        }));
        const sid = await createSession('edit');
        const done = await streamTurn(sid, 'переведи внешность Юры на английский', 'edit');

        expect(done.event).to.equal('done');
        expect(done.data.edit_outcome).to.equal('applied');
        expect(done.data.reply).to.match(/^✅ Изменения внесены в книгу/);
        expect(done.data.reply).to.match(/Ещё не на английском: манера/);
        expect(done.data.reply).to.match(/Перевести\?$/);
        const saved = bookModel.loadBook(bookId, { mode: 'lazy' }).heroes.find((h) => h.id === 'yura');
        expect(saved.passport.appearance).to.equal('A young engineer about thirty years old, short light-blonde hair, blue eyes.');
        expect(saved.voice.manner).to.equal('Спокойная, уверенная манера речи.');
    });

    it('5. switching back to Conversation adds the reverse note', async () => {
        script.push(
            answer({ content: '', toolCalls: [toolCall([{ op: 'replace', path: '/heroes/yura/passport/clothes', value: 'A grey coat.' }])] }),
            answer({ content: 'This is a read-only discussion.' }),
        );
        const sid = await createSession('edit');
        await streamTurn(sid, 'set the clothes', 'edit');
        const back = await streamTurn(sid, 'what do you think of the hero?', 'conversation');

        expect(back.event).to.equal('done');
        expect(bodies[1].tools).to.equal(undefined);
        expect(lastSystem(bodies[1]).content).to.match(new RegExp(CONVERSATION_NOTE));
    });
});
