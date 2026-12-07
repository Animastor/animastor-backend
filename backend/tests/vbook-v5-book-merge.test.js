// ======================================================
// VBook 5 step 3 — the book merge in playback order (VBOOK_FORMAT_V5 §6.3)
// ======================================================
// services/book-timeline (the layout of both tracks) with a fake probe —
// everywhere; the real merged mp3 (audio/generation.mergeBookAudio) and mp4
// (video/video-merge.mergeBookVideosFromSources) with REAL ffmpeg — only where
// ffmpeg / ffprobe exist (the backend image; the host of the test stack has
// none → those tests are pending, see the step-3 report for the run).
// No PG, no Redis (mock), no GPU.

'use strict';

require('./vbook-test-bindings.cjs');
const { expect } = require('chai');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const config = require('../src/config/runtime-config');
const book = require('../src/book');
const lazyBook = require('../src/book/lazy-book');
const artifactNaming = require('@animastor/generation').artifactNaming;
const genTargets = require('../src/orchestration-v2/gen-targets');
const timeline = require('../src/services/book-timeline');
const { createMockRedis } = require('./mocks/redis-mock');
const { createV5Book } = require('./helpers/vbook-v5-fixture');

const HAS_FFMPEG = spawnSync('ffmpeg', ['-version']).status === 0 && spawnSync('ffprobe', ['-version']).status === 0;
const FPS = 24;
const W = 160;
const H = 120;

function ff(args) {
    const r = spawnSync('ffmpeg', ['-y', '-loglevel', 'error', ...args]);
    if (r.status !== 0) throw new Error(`ffmpeg ${args.join(' ')}: ${r.stderr}`);
}
function probeSec(file) {
    const r = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file]);
    return parseFloat(String(r.stdout).trim());
}
/** mean colour of the frame at `t` seconds: [r, g, b] */
function colourAt(file, t) {
    const r = spawnSync('ffmpeg', ['-loglevel', 'error', '-ss', t.toFixed(3), '-i', file, '-frames:v', '1', '-vf', 'scale=1:1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-']);
    return [...r.stdout.subarray(0, 3)];
}
const near = (c, want) => c.every((v, i) => Math.abs(v - want[i]) < 60);

describe('VBook 5 step 3 — book merge in playback order', () => {
    let sandbox, prev, bookId, loaded, buildId, entries;
    const out = (name) => path.join(config.OUTPUT_DIR, buildId, name);
    const pages = () => entries.filter((e) => e.runtime_type === 'page');
    const scenes = () => entries.filter((e) => e.runtime_type !== 'page');

    before(() => {
        sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'v5-merge-'));
        prev = { books: config.BOOKS_DIR, output: config.OUTPUT_DIR };
        config.BOOKS_DIR = path.join(sandbox, 'books');
        config.OUTPUT_DIR = path.join(sandbox, 'output');
        fs.mkdirSync(config.BOOKS_DIR);
        bookId = createV5Book(lazyBook);
        loaded = book.loadBook(bookId);
        buildId = loaded.manifest.build_id || 'default';
        fs.mkdirSync(path.join(config.OUTPUT_DIR, buildId), { recursive: true });
        entries = genTargets.genEntries(book, loaded);
    });
    after(() => {
        config.BOOKS_DIR = prev.books;
        config.OUTPUT_DIR = prev.output;
        fs.rmSync(sandbox, { recursive: true, force: true });
    });

    describe('book-timeline (fake probe)', () => {
        const durations = new Map();
        const probe = async (p) => durations.get(path.basename(p)) || 0;
        const touch = (name, sec) => { fs.writeFileSync(out(name), 'x'); durations.set(name, sec); };
        let laid;

        before(async () => {
            // the cover and every chapter title have audio; the part pages and the
            // epigraph have none; one scene has no audio
            const pg = pages();
            for (const p of pg) if (p.page_kind === 'cover' || p.page_kind === 'chapter_title') touch(artifactNaming.sceneAudioName(bookId, '_pages', p.scene_id), 1.5);
            scenes().forEach((s, i) => { if (i !== 3) touch(artifactNaming.sceneAudioName(bookId, s.chapter_id, s.scene_id), 2 + i / 10); });
            const epi = pg.find((p) => p.page_kind === 'epigraph');
            epi.page.hold_seconds = 3.5;
            laid = await timeline.buildBookTimeline({ entries, buildId, bookId, probe, holdDefault: 5 });
            delete epi.page.hold_seconds;
        });
        after(() => { for (const f of fs.readdirSync(path.join(config.OUTPUT_DIR, buildId))) fs.unlinkSync(out(f)); });

        it('follows the playback order; the scene without audio is skipped (both tracks)', () => {
            const expected = entries.filter((e, i) => !(e.runtime_type !== 'page' && scenes().indexOf(e) === 3)).map((e) => e.scene_id);
            expect(laid.items.map((it) => it.scene_id)).to.deep.equal(expected);
            expect(laid.skipped).to.deep.equal([{ chapter_id: scenes()[3].chapter_id, scene_id: scenes()[3].scene_id, reason: 'no_audio' }]);
        });

        it('D: audio duration; a page without audio → hold_seconds, else PAGE_HOLD_SECONDS', () => {
            const by = new Map(laid.items.map((it) => [it.scene_id, it]));
            for (const p of pages()) {
                const it = by.get(p.scene_id);
                if (p.page_kind === 'cover' || p.page_kind === 'chapter_title') expect(it).to.include({ duration: 1.5, hold: false });
                else if (p.page_kind === 'epigraph') expect(it).to.include({ duration: 3.5, hold: true, audio: null });
                else expect(it).to.include({ duration: 5, hold: true, audio: null });
            }
            expect(by.get(scenes()[0].scene_id).duration).to.equal(2);
        });

        it('the config default is PAGE_HOLD_SECONDS (runtime PAGE_HOLD_SECONDS_DEFAULT = 5)', () => {
            expect(require('@animastor/vbook-runtime').PAGE_HOLD_SECONDS_DEFAULT).to.equal(5);
            expect(config.PAGE_HOLD_SECONDS).to.be.a('number').above(0);
            expect(timeline.pageHoldSeconds({}, undefined)).to.equal(config.PAGE_HOLD_SECONDS);
            expect(timeline.pageHoldSeconds({ hold_seconds: 2 }, 7)).to.equal(2);
            expect(timeline.pageHoldSeconds({ hold_seconds: 0 }, 7)).to.equal(7);
        });
    });

    (HAS_FFMPEG ? describe : describe.skip)('real ffmpeg: mp3 and mp4 of the same layout', function () {
        this.timeout(180000);
        const RED = [255, 0, 0];
        const BLUE = [0, 0, 255];
        let mp3, mp4, laid;
        const sceneAudioSec = (i) => 1 + (i % 3) * 0.25;

        before(async () => {
            const tmp = (n) => path.join(sandbox, n);
            ff(['-f', 'lavfi', '-i', `color=c=red:s=${W * 2}x${H * 2}`, '-frames:v', '1', tmp('red.png')]);
            const pg = pages();
            for (const p of pg) {
                // a picture for every page except the part pages (→ black frame)
                if (p.page_kind !== 'part_title') fs.copyFileSync(tmp('red.png'), out(artifactNaming.sceneImageName(bookId, '_pages', p.scene_id, 'page')));
                // audio: cover and chapter titles; none: part pages, epigraph (→ silence of the hold)
                if (p.page_kind === 'cover' || p.page_kind === 'chapter_title') {
                    ff(['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=24000', '-t', '1.2', '-ac', '1', '-c:a', 'libmp3lame', '-b:a', '64k', out(artifactNaming.sceneAudioName(bookId, '_pages', p.scene_id))]);
                }
            }
            scenes().forEach((s, i) => {
                if (i === 5) return;                                              // no audio → skipped
                const sec = sceneAudioSec(i);
                ff(['-f', 'lavfi', '-i', 'sine=frequency=330:sample_rate=24000', '-t', String(sec), '-ac', '1', '-c:a', 'libmp3lame', '-b:a', '64k', out(artifactNaming.sceneAudioName(bookId, s.chapter_id, s.scene_id))]);
                if (i === 2) return;                                              // audio, no video → black frame
                // the pipeline aligns a scene video to its MEASURED audio (alignGroupClips) — same here
                const audioSec = probeSec(out(artifactNaming.sceneAudioName(bookId, s.chapter_id, s.scene_id)));
                ff(['-f', 'lavfi', '-i', `color=c=blue:s=${W}x${H}:r=${FPS}`, '-frames:v', String(Math.round(audioSec * FPS)), '-c:v', 'libx264', '-pix_fmt', 'yuv420p', out(artifactNaming.sceneVideoName(bookId, s.chapter_id, s.scene_id))]);
            });
            const ffmpegAudio = require('../src/audio/ffmpeg');
            laid = await timeline.buildBookTimeline({ entries, buildId, bookId, probe: ffmpegAudio.probeDuration });
            const audio = require('../src/audio/generation');
            mp3 = await audio.mergeBookAudio(buildId, bookId, entries, { force: true });
            const videoMerge = require('../src/video/video-merge');
            mp4 = await videoMerge.mergeBookVideosFromSources(createMockRedis(), bookId, buildId, entries);
        });

        it('both files are built', () => {
            expect(mp3).to.be.a('string');
            expect(fs.existsSync(mp3)).to.equal(true);
            expect(mp4).to.be.a('string');
            expect(fs.existsSync(mp4)).to.equal(true);
        });

        it('the mp3 is the planned length: audio + the silence of the held pages', () => {
            const planned = timeline.timelineSeconds(laid.items);
            const held = laid.items.filter((it) => it.hold);
            expect(held.map((it) => it.duration)).to.deep.equal(held.map(() => config.PAGE_HOLD_SECONDS));   // part pages + epigraph
            // tolerance: mp3 framing (1152 samples = 48 ms at 24 kHz) per concatenated file
            expect(Math.abs(probeSec(mp3) - planned)).to.be.below(0.048 * laid.items.length);
        });

        it('the mp4 has the length of the mp3 (tolerance: one frame per element + mp3 framing)', () => {
            const tol = laid.items.length * (1 / FPS + 0.048);
            const v = probeSec(mp4);
            const a = probeSec(mp3);
            console.log(`      [merge] ${laid.items.length} elements, planned ${timeline.timelineSeconds(laid.items).toFixed(3)} s, mp3 ${a.toFixed(3)} s, mp4 ${v.toFixed(3)} s, |mp4−mp3| ${Math.abs(v - a).toFixed(3)} s < ${tol.toFixed(3)} s`);
            expect(Math.abs(v - a), `video ${v} s, audio ${a} s`).to.be.below(tol);
        });

        it('the mp4 follows the playback order: cover picture, then … scene video; black for the missing', () => {
            let t = 0;
            const at = [];
            for (const it of laid.items) { at.push({ it, mid: t + it.duration / 2 }); t += it.duration; }
            const colour = (x) => colourAt(mp4, x.mid);
            const cover = at.find((x) => x.it.page_kind === 'cover');
            expect(at.indexOf(cover)).to.equal(0);
            expect(near(colour(cover), RED), 'cover = its picture').to.equal(true);
            const partPage = at.find((x) => x.it.page_kind === 'part_title');
            expect(near(colour(partPage), [0, 0, 0]), 'part page without picture = black').to.equal(true);
            const epi = at.find((x) => x.it.page_kind === 'epigraph');
            expect(near(colour(epi), RED), 'epigraph = its picture for the hold').to.equal(true);
            const sceneWithVideo = at.find((x) => x.it.kind === 'scene' && x.it.scene_id === scenes()[0].scene_id);
            expect(near(colour(sceneWithVideo), BLUE), 'scene = its video').to.equal(true);
            const blackScene = at.find((x) => x.it.scene_id === scenes()[2].scene_id);
            expect(near(colour(blackScene), [0, 0, 0]), 'scene with audio, no video = black').to.equal(true);
            expect(at.some((x) => x.it.scene_id === scenes()[5].scene_id), 'scene without audio skipped').to.equal(false);
        });
    });
});
