'use strict';

/**
 * Installer 0.2.14 — a model the installer downloaded must be visible to its
 * own check (models/whisper was not scanned: "missing" after a good download),
 * and every model file is logged with its outcome.
 */

const assert = require('assert');
const crypto = require('crypto');
const nodeFs = require('fs');
const os = require('os');
const path = require('path');
const { createMemoryFs, createRealIo } = require('../src/installer/engine/io');
const { createLogger } = require('../src/installer/engine/logger');
const engine = require('../src/installer/engine/engine');
const probe = require('../src/installer/engine/probe');
const resolver = require('../src/installer/compatibility-resolver');
const manifestLib = require('../src/installer/install-manifest');
const LINUX = require('../src/installer/platform/linux');
const cli = require('../src/installer/cli');

const ROOT = '/home/jovyan/ComfyUI';
const REL = 'models/whisper/x/model.bin';
const DATA = 'whisper-model-data';
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

const MANIFEST = () => ({
    profile: { id: 'audio/test' },
    runtime_requirements: {},
    dependencies: [{
        id: 'model:whisper-x', kind: 'model', name: 'whisper-x/model.bin', filename: 'model.bin', target_dir: 'models/whisper/x',
        requirement: 'required', size_bytes_approx: DATA.length, checksum: { algo: 'sha256', value: sha(DATA) },
        source: { kind: 'huggingface', repository: 'S/w', file_path: 'model.bin', verification: 'confirmed' },
    }],
    workflows: { policy: 'editable-baseline', artifacts: [] },
    worker_bundle: { worker_type: 'audio', files: [], env: { required: [], secrets: [] } },
});

function world({ present = null, status = 200 } = {}) {
    const files = { [`${ROOT}/main.py`]: '', [`${ROOT}/models/x`]: '', [`${ROOT}/custom_nodes/x`]: '', [`${ROOT}/.animastor-installer/x`]: '' };
    if (present !== null) files[`${ROOT}/${REL}`] = present;
    const fs = createMemoryFs(files);
    const w = { downloads: 0 };
    const io = {
        fs,
        now: () => 1e12,
        exec: (cmd, args = []) => {
            if (cmd === 'nvidia-smi') return { code: 0, stdout: 'Tesla V100, 32768, 550.0', stderr: '' };
            if (cmd === 'pgrep') return { code: 1, stdout: '', stderr: '' };
            if (args[0] === '-c') return { code: 0, stdout: '2.6.0+cu124', stderr: '' };
            return { code: 0, stdout: args[0] === '--version' ? (/python/.test(cmd) ? 'Python 3.10.12' : 'v22.0.0') : '', stderr: '' };
        },
        hashFile: async (p) => sha(String(fs.readFileSync(p))),
        http: {
            async download({ dest }) {
                w.downloads += 1;
                if (status === 200) fs.writeFileSync(dest, DATA);
                return { status, bytes: DATA.length, resumed: false };
            },
            async fetchJson() { return { status: 404, json: null }; },
            async fetchText() { return { status: 404, text: '' }; },
        },
    };
    return { io, w };
}

async function run(env) {
    const logger = createLogger({ io: env.io, quiet: true });
    const result = await engine.runInstallation({
        manifests: [MANIFEST()], mode: 'existing', io: env.io,
        roots: { comfyuiRoot: ROOT, workerDir: null, statePath: `${ROOT}/.animastor-installer/install-state.json` },
        decisions: { comfyui_update: 'yes', install_custom_nodes: true, install_models: true, workflows: 'none', worker_setup: false },
        logger, crypto, platformAdapter: LINUX,
        options: { interruptGuard: false, startWorker: false, startComfyui: false, downloadRetries: 1, retryDelayMs: 1, pollIntervalMs: 1, verifyTimeoutMs: 1 },
    });
    return { result, log: logger.lines.join('\n') };
}

async function check(env) {
    const manifests = [MANIFEST()];
    const e = await probe.hashProbedModels(env.io, probe.probeEnvironment(env.io, { root: ROOT, crypto, manifests }), manifests);
    return resolver.resolveInstallation({ manifests, environment: e, mode: 'existing' }).entries.find((x) => x.id === 'model:whisper-x');
}
const modelLine = (text) => text.split('\n').find((l) => /^\S+ Models\b/.test(l.trim()));

describe('0.2.14 model folders come from the manifests', () => {
    it('M1: file in models/whisper/x with the right sha256 → installed (checksum-verified), nothing downloaded', async () => {
        const env = world({ present: DATA });
        const entry = await check(env);
        assert.strictEqual(entry.status, 'installed');
        assert.strictEqual(entry.grade, 'checksum-verified');
        const { result, log } = await run(env);
        assert.strictEqual(env.w.downloads, 0);
        assert.match(log, new RegExp(`model ${REL} \\(${DATA.length} bytes\\): present, verified sha256 — skipped`));
        assert.match(modelLine(result.verification.text), /^✓/);
    });

    it('M2: the file is absent → missing → downloaded → final check ✓, the log says so', async () => {
        const env = world();
        assert.strictEqual((await check(env)).status, 'missing');
        const { result, log } = await run(env);
        assert.strictEqual(env.w.downloads, 1);
        assert.match(log, new RegExp(`model ${REL} \\(${DATA.length} bytes\\): downloaded, verified sha256`));
        assert.match(modelLine(result.verification.text), /^✓/);
        assert.strictEqual((await check(env)).grade, 'checksum-verified');
    });

    it('M3: a failed download is logged with the reason and stays missing', async () => {
        const env = world({ status: 404 });
        const { result, log } = await run(env);
        assert.match(log, new RegExp(`\\[ERROR\\] model ${REL}: failed: HTTP 404`));
        assert.match(modelLine(result.verification.text), /^✗/);
    });

    it('M4: every target_dir of the shipped manifests is scanned', () => {
        for (const id of ['audio/qwen-tts', 'image/qwen-image', 'video/ltx-2.3']) {
            const m = manifestLib.loadManifest(id);
            const dirs = probe.modelScanDirs([m]);
            for (const d of m.dependencies.filter((x) => x.kind === 'model' || x.kind === 'model_repo')) {
                assert.ok(dirs.some((dir) => `${d.target_dir}/`.startsWith(`${dir}/`)), d.target_dir);
            }
        }
    });

    it('M5: a same-size file with another sha256 is reported, not accepted', async () => {
        const env = world({ present: 'X'.repeat(DATA.length) });
        const entry = await check(env);
        assert.strictEqual(entry.reason, 'checksum_mismatch');
    });
});

describe('0.2.14 bootstrap.log', () => {
    const setup = () => {
        const dir = nodeFs.mkdtempSync(path.join(os.tmpdir(), 'animastor-0214-'));
        const io = createRealIo();
        return { dir, io, flags: { 'boot-log': path.join(dir, 'logs', 'bootstrap.log') }, logger: createLogger({ io, quiet: true }) };
    };

    it('L1: an install run writes its log, earlier lines included', () => {
        const { dir, io, flags, logger } = setup();
        try {
            logger.info('before');
            assert.strictEqual(cli.teeToBootLog(logger, { io, flags, command: 'install' }), true);
            logger.info('model models/whisper/x/model.bin (18 bytes): downloaded, verified sha256');
            const text = nodeFs.readFileSync(flags['boot-log'], 'utf8');
            assert.match(text, /animastor install/);
            assert.match(text, /before\n/);
            assert.match(text, /model models\/whisper\/x\/model\.bin \(18 bytes\): downloaded/);
        } finally { nodeFs.rmSync(dir, { recursive: true }); }
    });

    it('L2: the boot run, whose stdout already is bootstrap.log, writes no line twice', () => {
        const { dir, io, flags, logger } = setup();
        nodeFs.mkdirSync(path.dirname(flags['boot-log']));
        const fd = nodeFs.openSync(flags['boot-log'], 'a');
        try {
            assert.strictEqual(cli.teeToBootLog(logger, { io, flags, command: 'doctor', stdoutFd: fd }), false);
            logger.info('once');
            assert.strictEqual(nodeFs.readFileSync(flags['boot-log'], 'utf8'), '');
        } finally { nodeFs.closeSync(fd); nodeFs.rmSync(dir, { recursive: true }); }
    });
});
