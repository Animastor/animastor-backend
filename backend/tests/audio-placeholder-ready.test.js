// ======================================================
// 2026-11-04 — "ready" audio that is silence (ba_1788172242081/sc-4bb85e02)
// ======================================================
// Observed: a 10.85 s silent placeholder (max_volume -91 dB, 87021 bytes) at
// the canonical scene path made every "audio" command answer
//   [AUDIO] findExistingSceneChunks: enumerated 0/1 chunks: []
//   [AUDIO] Audio already ready, no generation needed
//   [PLACEHOLDER-AUDIO] Audio in status stale — updating to ready
//   [ORCH] [COMPLETE-STAGE] … audio → READY
// with worker_id = NULL and zero GPU jobs.
//
// Invariant under test: "already ready" / "already done" are claims about a
// FENCED GPU COMMIT of the current generation. A placeholder of ANY size
// yields neither, and a command for such a scene creates a GPU job.
// ======================================================

const { expect } = require('chai');
const fs = require('fs');
const os = require('os');
const path = require('path');
const proxyquire = require('proxyquire');

const { artifactNaming } = require('@animastor/generation');
const marker = require('../src/audio/placeholder-marker');
const { createMockRedis } = require('./mocks/redis-mock');

const BOOK = 'bk_audio_ready';
const CHAPTER = 'ch-1';
const SCENE = 'sc-1';
const BUILD = 'build_audio_ready';

function tmpRoot() {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'animastor-audio-ready-'));
}

function paths(root) {
    const canonical = path.join(root, BUILD, artifactNaming.sceneAudioName(BOOK, CHAPTER, SCENE));
    const chunk = (i) => path.join(root, BUILD, artifactNaming.sceneChunkAudioName(BOOK, CHAPTER, SCENE, i));
    return { canonical, chunk };
}

function helpersStub(root) {
    return {
        log: () => {},
        warn: () => {},
        error: () => {},
        // getOutputPath(buildId) → <root>/<buildId>; getOutputPath(buildId, name) → <root>/<buildId>/<name>
        getOutputPath: (...args) => (args.length > 1
            ? path.join(root, ...args)
            : path.join(root, args[0])),
        escapeRegExp: (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
        sanitizeFileSegment: (s) => s,
    };
}

/** Real validation/chunks/generation wired to a temp artifact root. */
function harness(root, opts = {}) {
    const helpers = helpersStub(root);
    const generationPkg = {
        artifactNaming,
        comfyuiProvider: opts.provider,
        promptProfiles: { assemblyProfile: { resolveAssembly: () => ({ profileName: 'qwen-tts', defaults: { defaultInstruct: '' } }) } },
        mediaRegistry: {},
    };

    const validation = proxyquire('../src/audio/validation', {
        './helpers': helpers,
        '@animastor/generation': generationPkg,
        'music-metadata': { parseFile: async () => ({ format: { duration: 10.848 } }) },
    });
    const chunks = proxyquire('../src/audio/chunks', {
        './helpers': helpers,
        '@animastor/generation': generationPkg,
    });
    const generation = proxyquire('../src/audio/generation', {
        './helpers': helpers,
        './validation': validation,
        './chunks': chunks,
        './segments': {
            buildSegments: () => [{ segment_type: 'narration', text: 'hello', unit_id: 'iu-1' }],
            narratorVoice: () => 'voice',
        },
        './ffmpeg': { probeDuration: async () => 10, findQuietestPoint: async () => 0, cutFirstHalf: async () => true },
        '@animastor/generation': generationPkg,
        '../services/profile-override': { getOverride: () => null },
        '../storage/postgres/repositories/scene-assets-repo': {
            getAsset: async () => (opts.asset === undefined ? { status: 'ready', path: paths(root).canonical } : opts.asset),
        },
    });
    return { validation, chunks, generation };
}

function providerSpy(sent = true) {
    const state = { calls: 0 };
    const provider = {
        getConnector: () => ({ nodes: {} }),
        profileNameFromConnector: () => 'qwen-tts',
        loadWorkflow: () => ({ nodes: {} }),
        applyValue: () => {},
        buildJobId: (id, type) => `${id}:${type}`,
        assembleMergedDialogueWorkflow: () => ({ nodes: {} }),
        generate: async () => { state.calls += 1; return { sent, reason: sent ? null : 'no_worker_available' }; },
    };
    return { provider, state };
}

function writeSilentFile(file, bytes = 87021) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, Buffer.alloc(bytes, 0));
}

describe('audio ready semantics: a placeholder is never "ready"', function () {
    this.timeout(15000);
    let root;
    let redis;

    beforeEach(() => {
        root = tmpRoot();
        redis = createMockRedis();
        writeSilentFile(paths(root).canonical);
    });

    afterEach(() => {
        try { fs.rmSync(root, { recursive: true, force: true }); } catch (_) {}
    });

    it('rejects a marked placeholder even when a chunk file exists', async () => {
        const p = paths(root);
        writeSilentFile(p.chunk(1), 2048);
        require('./helpers/legacy-placeholder').writeLegacyPlaceholderMarker(p.canonical, { durationSec: 10.848 });

        const { validation } = harness(root, {});
        const probe = await validation.isSceneAudioCommitted(BUILD, BOOK, CHAPTER, SCENE, 1);

        expect(probe.ready).to.equal(false);
        expect(probe.reason).to.equal('placeholder_marker');
    });

    it('rejects a canonical file with no committed chunk (the 04.11 case)', async () => {
        const { validation } = harness(root, {});
        const probe = await validation.isSceneAudioCommitted(BUILD, BOOK, CHAPTER, SCENE, 1);

        expect(probe.ready).to.equal(false);
        expect(probe.reason).to.equal('no_committed_chunks');
        expect(probe.chunks).to.deep.equal([]);
    });

    it('accepts a scene whose expected chunks are on disk (fenced commit)', async () => {
        const p = paths(root);
        writeSilentFile(p.chunk(1), 49530);
        writeSilentFile(p.chunk(2), 50000);

        const { validation } = harness(root, {});
        const probe = await validation.isSceneAudioCommitted(BUILD, BOOK, CHAPTER, SCENE, 2);

        expect(probe.ready).to.equal(true);
        expect(probe.reason).to.equal('committed');
        expect(probe.chunks).to.deep.equal([1, 2]);
    });

    it('isSceneAudioReady (legacy probe) also refuses a marked placeholder', async () => {
        require('./helpers/legacy-placeholder').writeLegacyPlaceholderMarker(paths(root).canonical, { durationSec: 10.848 });
        const { validation } = harness(root, {});

        expect(await validation.isSceneAudioReady(BUILD, BOOK, CHAPTER, SCENE)).to.equal(false);
    });

    // VOICE_REFERENCES.md (2026-11-12): the legacy orchestration sends no audio —
    // voice references reach the worker only as orchestration-v2 job inputs.
    it('legacy generateSceneAudio refuses (voice_references_require_v2) and sends no GPU job', async () => {
        const spy = providerSpy(true);
        const { generation } = harness(root, { provider: spy.provider });
        const result = await generation.generateSceneAudio(
            redis, { chapter_id: CHAPTER, scene_id: SCENE, scene_type: 'narration', payload: {} }, {}, BUILD, BOOK, 'd');
        expect(result).to.deep.equal({ generated: false, reason: 'voice_references_require_v2' });
        expect(spy.state.calls).to.equal(0);
    });
});

// (решение 23, 10.12.2026: services/placeholder-audio.js is gone — no producer of
//  silent placeholders, so its «no ready without a fenced commit» suite went with it;
//  the read-side guards below stay for legacy files.)

// Integration A+B+C (reports/2026-11-04/integration-A-B-C.md): real audio
// published over a silent placeholder at the SAME canonical path must drop the
// placeholder sidecar — otherwise the scene reads `placeholder_marker` forever
// and every completion fails "Audio not ready after completion".
describe('publishing real audio over a placeholder clears its marker', function () {
    this.timeout(15000);
    let root;
    let savedKeep;

    beforeEach(() => {
        root = tmpRoot();
        savedKeep = process.env.KEEP_AUDIO_CHUNKS;
        process.env.KEEP_AUDIO_CHUNKS = '1'; // committed chunks stay on disk (prod setting)
    });
    afterEach(() => {
        if (savedKeep === undefined) delete process.env.KEEP_AUDIO_CHUNKS;
        else process.env.KEEP_AUDIO_CHUNKS = savedKeep;
        try { fs.rmSync(root, { recursive: true, force: true }); } catch (_) {}
    });

    function loadPipeline() {
        const { validation, chunks } = harness(root);
        const copy = async (from, to) => { fs.copyFileSync(from, to); };
        const pipeline = proxyquire('../src/audio/pipeline', {
            './helpers': helpersStub(root),
            './validation': validation,
            './chunks': chunks,
            './placeholder-marker': marker,
            './ffmpeg': {
                runFFmpegTrim: async (input, output) => copy(input, output),
                runFFmpegMerge: async (args) => {
                    const out = args[args.indexOf('-y') - 1];
                    fs.writeFileSync(out, Buffer.alloc(9000, 1));
                },
                probeDuration: async () => 1,
            },
        });
        return { pipeline, validation };
    }

    for (const count of [1, 2]) {
        it(`${count} chunk(s) merged over a marked placeholder → marker gone, scene committed`, async () => {
            const { canonical, chunk } = paths(root);
            writeSilentFile(canonical, 87021);
            require('./helpers/legacy-placeholder').writeLegacyPlaceholderMarker(canonical, { durationSec: 10.848 });
            const chunkPaths = [];
            for (let i = 1; i <= count; i++) { writeSilentFile(chunk(i), 4096); chunkPaths.push(chunk(i)); }
            const { pipeline, validation } = loadPipeline();
            expect((await validation.isSceneAudioCommitted(BUILD, BOOK, CHAPTER, SCENE, count)).reason).to.equal('placeholder_marker');

            const out = await pipeline.buildSceneAudio(chunkPaths, canonical, BUILD, true);

            expect(out).to.equal(canonical);
            expect(marker.isPlaceholderAudioFile(canonical)).to.equal(false);
            const probe = await validation.isSceneAudioCommitted(BUILD, BOOK, CHAPTER, SCENE, count);
            expect(probe.reason).to.equal('committed');
            expect(probe.ready).to.equal(true);
        });
    }
});

// ======================================================
// reconcile-quota-leak (2026-11-05, BA) — decision §3
// ======================================================
// 13 BA scenes had audio committed by the current generation (fenced chunks
// on disk) but scene_assets.status = stale (demoted by the stale-lease
// recovery). READY_REJECTED sent them down the per-segment path, which was
// a cache hit on every chunk → `no_jobs_generated` forever. Decision: a
// committed scene is finished WITHOUT GPU through the already_ready
// fast-track; completeStage's version gate stays the authority (tested in
// orchestration). A placeholder row or a missing row is still rejected.
