// ======================================================
// VBook 5 решение 23 (10.12.2026) — no silent placeholder audio; one text estimate
// ======================================================
// - nothing in the backend or its packages produces a silent placeholder any
//   more: no services/placeholder-audio, no audio/silence, no sidecar writer,
//   no scene_assets row written with status 'placeholder';
// - the import / bootstrap / window paths do not call a placeholder service
//   (behavioural tests: vbook-v5-import-layer-config, bootstrap-idempotency,
//   orch-v2-host-window);
// - services/text-duration is the one estimate of an element without ready
//   audio: scene → narration rate over audio.full_text (0 without text);
//   page → max(reading estimate of page.text, hold).

'use strict';

require('./vbook-test-bindings.cjs');
const { expect } = require('chai');
const fs = require('fs');
const os = require('os');
const path = require('path');

const REPO = path.join(__dirname, '..', '..');
const config = require('../src/config/runtime-config');
const book = require('../src/book');
const lazyBook = require('../src/book/lazy-book');
const { createV5Book } = require('./helpers/vbook-v5-fixture');

function sourceFiles(dir) {
    const out = [];
    const walk = (d) => {
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
            if (e.name === 'node_modules' || e.name === 'test' || e.name === 'tests') continue;
            const f = path.join(d, e.name);
            if (e.isDirectory()) walk(f);
            else if (/\.(c?js)$/.test(e.name)) out.push(f);
        }
    };
    walk(dir);
    return out;
}

describe('VBook 5 решение 23 — no silent placeholder audio', () => {
    const files = [
        ...sourceFiles(path.join(REPO, 'backend', 'src')),
        ...fs.readdirSync(path.join(REPO, 'packages')).flatMap((p) => {
            const src = path.join(REPO, 'packages', p, 'src');
            return fs.existsSync(src) ? sourceFiles(src) : [];
        }),
    ];
    const rel = (f) => path.relative(REPO, f);

    it('the producer modules are gone', () => {
        expect(fs.existsSync(path.join(REPO, 'backend/src/services/placeholder-audio.js'))).to.equal(false);
        expect(fs.existsSync(path.join(REPO, 'backend/src/audio/silence.js'))).to.equal(false);
        expect(require('../src/audio/placeholder-marker')).to.not.have.property('writePlaceholderMarker');
        const offenders = files.filter((f) => /require\([^)]*(placeholder-audio|audio\/silence|\.\/silence)['"]\)/.test(fs.readFileSync(f, 'utf8')));
        expect(offenders.map(rel)).to.deep.equal([]);
    });

    it('no source writes a placeholder row or a sidecar marker', () => {
        const rowWriters = files.filter((f) => /status:\s*'placeholder'|'placeholder'\s*\)\s*$|VALUES[^;]*'placeholder'/m.test(fs.readFileSync(f, 'utf8')));
        expect(rowWriters.map(rel)).to.deep.equal([]);
        const sidecarWriters = files.filter((f) => {
            const s = fs.readFileSync(f, 'utf8');
            return /writeFileSync\([^)]*(placeholderMarkerPath|\.placeholder\.json)/.test(s);
        });
        expect(sidecarWriters.map(rel)).to.deep.equal([]);
    });

    it('nothing hands a placeholder service to the routes or the window generator', () => {
        const wiring = fs.readFileSync(path.join(REPO, 'backend/src/backend.cjs'), 'utf8');
        expect(wiring).to.not.match(/placeholderAudio/);
        for (const f of ['backend/src/routes/book/import-routes.cjs', 'backend/src/services/window-generator.cjs', 'backend/src/routes/book/agent-routes.cjs']) {
            expect(fs.readFileSync(path.join(REPO, f), 'utf8'), f).to.not.match(/ensureAllPlaceholderAudio|placeholderAudio/);
        }
    });
});

describe('services/text-duration — the one estimate of an element without ready audio', () => {
    let sandbox, prevBooks, bookId, loaded;
    const td = require('../src/services/text-duration');

    before(() => {
        sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'v5-text-duration-'));
        prevBooks = config.BOOKS_DIR;
        config.BOOKS_DIR = sandbox;
        bookId = createV5Book(lazyBook);
        const b = book.loadBook(bookId);
        b.chapters[0].scenes[1].audio.full_text = '';
        b.chapters[1].title_page.hold_seconds = 9;
        b.chapters[2].title_page.text = Array.from({ length: 50 }, (_, i) => `w${i}`).join(' ');
        book.saveBookBundle(b, null);
        loaded = book.loadBook(bookId);
    });
    after(() => {
        config.BOOKS_DIR = prevBooks;
        fs.rmSync(sandbox, { recursive: true, force: true });
    });

    it('scene: narration rate over audio.full_text; no text → 0', async () => {
        const [s0, s1] = loaded.chapters[0].scenes;
        const ch = loaded.chapters[0].chapter_id;
        expect(await td.estimateDurationFromSceneText(bookId, ch, s0.scene_id)).to.equal(td.estimateSpeechDurationSec(s0.audio.full_text));
        expect(await td.estimateDurationFromSceneText(bookId, ch, s1.scene_id)).to.equal(0);
        expect(await td.estimateDurationFromSceneText(bookId, ch, 'sc-missing')).to.equal(0);
    });

    it('page: max(reading estimate of its text, hold_seconds | PAGE_HOLD_SECONDS)', async () => {
        const short = loaded.chapters[0].title_page;        // «Пролог» → 2 s < hold 5 s
        const held = loaded.chapters[1].title_page;         // hold 9 s
        const long = loaded.chapters[2].title_page;         // 50 words → 15 s
        expect(await td.estimateDurationFromSceneText(bookId, '_pages', short.page_id)).to.equal(5);
        expect(await td.estimateDurationFromSceneText(bookId, '_pages', held.page_id)).to.equal(9);
        expect(await td.estimateDurationFromSceneText(bookId, '_pages', long.page_id)).to.equal(15);
        expect(td.pagePreviewSec({ text: '', hold_seconds: 7 })).to.equal(7);
        expect(td.pageHoldFor(bookId, held.page_id)).to.equal(9);
    });
});
