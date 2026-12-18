// =====================================================
// VBook 5 step 6 — the assistant on a real v5 book, cloud model mocked
// =====================================================
// VBOOK_FORMAT_V5 §5, §8; step 6 A.2/A.5. The whole contour with the real host
// legs (book on disk made by lazy-book, Book Model, bundle validator,
// assistant-ports persist), the chat engine wired as backend.cjs wires it
// (chapterLabels, collectPlaybackOrder, pagePrompt). Only the model is a local
// stub that records the request and replays scripted answers.
//   1. the model SEES the pages: the system message has the page rules and the
//      book map — page ids, server captions, scene paths without a shift;
//   2. a page edit by id and a scene edit by the real index → both on disk,
//      reported as applied;
//   3. a page written by its storage path (what the real model did) → applied as
//      the id path, prompt rebuilt;
//   4. a non-editable page field + «Готово» → refused, nothing changed.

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
const { safeFetch } = require('@animastor/url-safety');
const assistant = require('@animastor/assistant');
const { createV5Book } = require('./helpers/vbook-v5-fixture');

const ORIG_BOOKS_DIR = config.BOOKS_DIR;

function memorySessionRepo() {
    const sessions = new Map();
    return {
        sessions,
        async listSessionsForBook(bookId) { return [...sessions.values()].filter((s) => s.book_id === bookId); },
        async getSession(id) { return sessions.get(id) || null; },
        async getMessages(id) { return [...((sessions.get(id) || {}).messages || [])]; },
        async createSession(s) { sessions.set(s.id, { ...s, messages: [...(s.messages || [])] }); return s; },
        async setMessages(id, messages) { const s = sessions.get(id); if (s) s.messages = messages; },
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


describe('VBook 5 step 6 — assistant on a v5 book (mocked model)', function () {
    this.timeout(20000);
    let tmpDir; let bookId; let upstream; let upstreamBase; let script; let bodies; let server; let base;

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
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'v5-step6-assistant-'));
        config.BOOKS_DIR = tmpDir;
        bookId = createV5Book(lazyBook);
        script = [];
        bodies = [];
        const chatEngine = assistant.createChatEngine(config, {
            validateBundleObject: bundleValidator.validateBundleObject, aiProfile: null,
            chapterLabels: require('@animastor/vbook-runtime/labels').chapterLabels,
            collectPlaybackOrder: book.collectPlaybackOrder,
            pagePrompt: require('@animastor/vbook-runtime/pages').pagePrompt,
        });
        const ports = createAssistantPorts({
            bookModel, book, lazyBook, bundleValidator,
            providerGateway: { chat: {
                resolveProvider: async () => ({ baseUrl: upstreamBase, apiKey: 'test-key', model: 'nvidia/test-model', source: 'system', validatePublic: false }),
                sourceToken: () => 'system',
            } },
            chatEngine,
            sessionRepo: memorySessionRepo(),
            urlSafety: { safeFetch },
            sharedPool: { runSharedInference: async () => ({ ok: false, code: 'runtime_error' }), describeSharedError: () => 'x' },
            log: () => {},
        });
        const app = express();
        app.use(express.json({ limit: '5mb' }));
        assistant.createAssistantRoutes(app, null, { chatEngine, assistantPorts: ports, utils: { log: () => {} } });
        server = http.createServer(app);
        await new Promise((r) => server.listen(0, '127.0.0.1', r));
        base = `http://127.0.0.1:${server.address().port}`;
    });
    afterEach(async () => {
        await new Promise((r) => server.close(r));
        config.BOOKS_DIR = ORIG_BOOKS_DIR;
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    async function turn(message) {
        const s = await (await fetch(`${base}/api/v1/ai/sessions`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ book_id: bookId, mode: 'edit' }),
        })).json();
        const sid = s.session_id || s.id || (s.session && s.session.id);
        const text = await (await fetch(`${base}/api/v1/ai/chat/stream`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ session_id: sid, book_id: bookId, message, mode: 'edit' }),
        })).text();
        const frames = text.split('\n\n').filter(Boolean).map((f) => {
            const ev = /event: (\w+)/.exec(f); const data = /data: (.*)/.exec(f);
            return { event: ev && ev[1], data: data ? JSON.parse(data[1]) : null };
        }).filter((f) => f.event);
        return frames.find((f) => f.event === 'done' || f.event === 'error');
    }
    const disk = () => book.loadBook(bookId);
    const system = () => bodies[0].messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n');

    it('1. the model sees the pages: page rules + the book map with page ids and unshifted scene paths', async () => {
        script.push(answer({ content: 'Какую страницу поправить?' }));
        await turn('что в книге?');
        const b = disk();
        const sys = system();
        expect(sys).to.include('/pages/<page_id>/<field>');
        expect(sys).to.match(/There is no cover chapter and no title scene/);
        expect(sys).to.include(`  - Обложка — /pages/${b.book.cover.page_id}`);
        expect(sys).to.include(`  - Титул: Пролог — /pages/${b.chapters[0].title_page.page_id}`);
        expect(sys).to.include(`  - Эпиграф: ЧАСТЬ ПЕРВАЯ — /pages/${b.book.structure.parts[0].epigraph_page.page_id}`);
        // the prologue is /chapters/0 and its first scene of text is scenes/0 (no cover/title shift)
        expect(sys).to.include('- Пролог — /chapters/0');
        expect(sys).to.include('  - Сцена 1 — /chapters/0/scenes/0');
        expect(sys).to.include('- ЧАСТЬ ПЕРВАЯ · Глава первая — Утро — /chapters/2');
    });

    it('2. a page by id and a scene by its real index → both saved, «applied»', async () => {
        const b0 = disk();
        const titleId = b0.chapters[2].title_page.page_id;
        const sceneId = b0.chapters[2].scenes[0].scene_id;
        script.push(answer({ content: 'Готово.', toolCalls: [toolCall([
            { op: 'replace', path: `/pages/${titleId}/audio/text`, value: 'Глава первая. Раннее утро.' },
            { op: 'replace', path: '/chapters/2/scenes/0/units/0/text', value: 'Он вышел на рассвете.' },
        ])] }));
        const done = await turn('поправь озвучку титула первой главы и первую фразу');
        expect(done.data.edit_outcome).to.equal('applied');
        expect(done.data.patches_applied).to.equal(2);
        const b = disk();
        expect(b.chapters[2].title_page.audio.text).to.equal('Глава первая. Раннее утро.');
        expect(b.chapters[2].scenes[0].scene_id).to.equal(sceneId);
        expect(b.chapters[2].scenes[0].units[0].text).to.equal('Он вышел на рассвете.');
    });

    it('3. the real-model shape (step 6 B): a page by its storage path → applied as the id path, the prompt kept (§6.5)', async () => {
        const coverId = disk().book.cover.page_id;
        const prompt0 = disk().book.cover.image.prompt;
        script.push(answer({ content: 'Готово!', toolCalls: [toolCall([{ op: 'replace', path: '/book/cover/text', value: 'Новое название\n\nИван Петров' }])] }));
        const done = await turn('поменяй название на обложке');
        expect(done.data.edit_outcome).to.equal('applied');
        expect(done.data.patches_applied).to.equal(1);
        const cover = disk().book.cover;
        expect(cover.page_id).to.equal(coverId);
        expect(cover.text).to.equal('Новое название\n\nИван Петров');
        expect(cover.image.prompt).to.equal(prompt0);
    });

    it('4. a non-editable page field + «Готово» → refused, nothing changed, never «Готово»', async () => {
        const before = fs.readFileSync(path.join(tmpDir, bookId, 'book.json'), 'utf8');
        script.push(answer({ content: 'Готово!', toolCalls: [toolCall([{ op: 'replace', path: '/book/cover/kind', value: 'chapter_title' }])] }));
        const done = await turn('сделай обложку титулом');
        expect(done.data.edit_outcome).to.equal('rejected');
        expect(done.data.patches_applied).to.equal(0);
        expect(done.data.reply).to.match(/editable page fields are/);
        expect(done.data.reply).to.not.match(/Готово/);
        expect(fs.readFileSync(path.join(tmpDir, bookId, 'book.json'), 'utf8')).to.equal(before);
    });
});
