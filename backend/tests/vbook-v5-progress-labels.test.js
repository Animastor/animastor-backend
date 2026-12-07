// ======================================================
// VBook 5 step 4 — progress labels of pages and scenes (progress-adapter)
// ======================================================
// VBOOK_FORMAT_V5 §5, §6: the generation progress shows a page by its label
// («Обложка», «Титул: Глава первая»), not as «_pages / pg-…»; chapter and
// scene labels come from the one helper `labels`, in the book language.

'use strict';

require('./vbook-test-bindings.cjs');
const { expect } = require('chai');
const fs = require('fs');
const os = require('os');
const path = require('path');

const config = require('../src/config/runtime-config');
const book = require('../src/book');
const lazyBook = require('../src/book/lazy-book');
const { createProgressAdapter } = require('../src/orchestration-v2/progress-adapter');
const { createV5Book } = require('./helpers/vbook-v5-fixture');

describe('VBook 5 step 4 — progress labels', () => {
    let sandbox, prevBooks, bookId, loaded;
    before(() => {
        sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'v5-progress-'));
        prevBooks = config.BOOKS_DIR;
        config.BOOKS_DIR = sandbox;
        bookId = createV5Book(lazyBook);
        loaded = book.loadBook(bookId);
    });
    after(() => {
        config.BOOKS_DIR = prevBooks;
        fs.rmSync(sandbox, { recursive: true, force: true });
    });

    const command = (scope, rows) => ({
        command_id: 'c1', kind: 'regenerate', status: 'active', scope, layers: ['audio'],
        by_layer: { audio: { queued: rows.length } }, totals: {},
        scenes: rows.map(([chapter_id, scene_id]) => ({ chapter_id, scene_id, layer: 'audio', queued: 1 })),
    });
    const run = (cmd) => createProgressAdapter({ orch: { progress: async () => ({ totals: {}, commands: [cmd] }) }, book })
        .aggregate(bookId).then((a) => a.commands[0]);

    it('chapter scope: rows of pages and scenes carry their labels', async () => {
        const ch = loaded.chapters[2]; // «Глава первая. Утро» — opens part 1
        const part = loaded.book.structure.parts[0];
        const c = await run(command({ level: 'chapter', chapter_id: ch.chapter_id }, [
            ['_pages', part.title_page.page_id],
            ['_pages', part.epigraph_page.page_id],
            ['_pages', ch.title_page.page_id],
            [ch.chapter_id, ch.scenes[0].scene_id],
            [ch.chapter_id, ch.scenes[1].scene_id],
        ]));
        expect(c.labels).to.include({ chapter_label: 'ЧАСТЬ ПЕРВАЯ · Глава первая — Утро', scene_label: null });
        expect(c.scenes.map((s) => s.label)).to.deep.equal([
            'Титул: ЧАСТЬ ПЕРВАЯ', 'Эпиграф: ЧАСТЬ ПЕРВАЯ', 'Титул: Глава первая', 'Сцена 1', 'Сцена 2',
        ]);
    });

    it('a page scope (from_current_scene on a page): page label + its owner chapter', async () => {
        const ch = loaded.chapters[3];
        const c = await run(command({ level: 'from_current_scene', chapter_id: '_pages', scene_id: ch.title_page.page_id }, [
            ['_pages', ch.title_page.page_id],
        ]));
        expect(c.labels).to.include({ chapter_label: 'Глава вторая', scene_label: 'Титул: Глава вторая' });
    });

    it('scenes scope with the cover: «Обложка», no chapter', async () => {
        const cover = loaded.book.cover.page_id;
        const c = await run(command({ level: 'scenes', scene_ids: [cover] }, [['_pages', cover]]));
        expect(c.labels).to.include({ chapter_label: null, scene_label: 'Обложка', scene_count: 1 });
        expect(c.scenes[0].label).to.equal('Обложка');
    });

    it('by_layer.items: scenes and pages apart; an item is done when all its jobs are', async () => {
        const ch = loaded.chapters[2];
        const part = loaded.book.structure.parts[0];
        const cmd = command({ level: 'chapter', chapter_id: ch.chapter_id }, []);
        cmd.scenes = [
            { chapter_id: '_pages', scene_id: part.title_page.page_id, layer: 'audio', done: 1 },
            { chapter_id: '_pages', scene_id: ch.title_page.page_id, layer: 'audio', queued: 1 },
            { chapter_id: ch.chapter_id, scene_id: ch.scenes[0].scene_id, layer: 'audio', done: 2 },
            { chapter_id: ch.chapter_id, scene_id: ch.scenes[1].scene_id, layer: 'audio', done: 1, running: 1 },
            { chapter_id: '_voices', scene_id: 'narrator', layer: 'audio', running: 1 },
        ];
        const c = await run(cmd);
        expect(c.by_layer.audio.items).to.deep.equal({ scenes: { done: 1, total: 2 }, pages: { done: 1, total: 2 } });
        cmd.status = 'done';
        const d = await run(cmd);
        expect(d.by_layer.audio.items).to.deep.equal({ scenes: { done: 2, total: 2 }, pages: { done: 2, total: 2 } });
    });

    it('step 4c: done = jobs done AND readiness ready; a disagreement is logged, not counted', async () => {
        const ch = loaded.chapters[2];
        const part = loaded.book.structure.parts[0];
        const cmd = command({ level: 'chapter', chapter_id: ch.chapter_id }, []);
        cmd.status = 'done';
        cmd.scenes = [
            { chapter_id: '_pages', scene_id: part.title_page.page_id, layer: 'audio', done: 1 },
            { chapter_id: ch.chapter_id, scene_id: ch.scenes[0].scene_id, layer: 'audio', done: 2 },
            { chapter_id: ch.chapter_id, scene_id: ch.scenes[1].scene_id, layer: 'audio', done: 2 },
        ];
        const states = { [part.title_page.page_id]: 'ready', [ch.scenes[0].scene_id]: 'ready', [ch.scenes[1].scene_id]: 'stale' };
        const asked = [];
        const readiness = {
            forBook: async (id, opts) => {
                expect(id).to.equal(bookId);
                expect(opts.loaded).to.be.an('object');
                return { get: async (chId, scId, layer) => { asked.push(layer); return { state: states[scId] }; } };
            },
        };
        const logs = [];
        const a = await createProgressAdapter({
            orch: { progress: async () => ({ totals: {}, commands: [cmd] }) }, book, readiness: () => readiness, log: (m) => logs.push(m),
        }).aggregate(bookId);
        expect(a.commands[0].by_layer.audio.items).to.deep.equal({ scenes: { done: 1, total: 2 }, pages: { done: 1, total: 1 } });
        expect(asked.every((l) => l === 'audio')).to.equal(true);
        expect(logs).to.have.length(1);
        expect(logs[0]).to.include(ch.scenes[1].scene_id).and.include('readiness stale');
    });
});
