'use strict';

/**
 * Two profiles of one worker type on one node (image/qwen-image +
 * image/qwen-image-edit), worker installed and running.
 *
 * Fact (17.12.2026, node n-c0ff8487, reports/2026-12-17/installer-image-check):
 * every `animastor doctor` printed "✗ Animastor worker (image)" twice under
 * Missing and "Install Animastor worker bundle (image)" twice, then deployed
 * 0 files. The probe got its worker type only for a SINGLE manifest (null for
 * two), so the installed bundle matched no profile; and the resolver made one
 * worker entry per profile although a node has one worker.
 *
 *  T1  installed worker → neither Missing nor Install, one "installed" entry
 *  T2  clean node → the worker is missing ONCE
 *  T3  an incomplete bundle / a missing key is still reported, once
 *  T4  engine run over the installed worker → no bundle step, .env untouched
 *  T5  one profile and profiles of different types behave as before
 */

const assert = require('assert');
const crypto = require('crypto');

const { createMemoryFs } = require('../src/installer/engine/io');
const { createLogger } = require('../src/installer/engine/logger');
const { probeEnvironment } = require('../src/installer/engine/probe');
const { renderPlanText } = require('../src/installer/install-plan');
const { resolveAndPlan } = require('../src/installer/cli');
const engine = require('../src/installer/engine/engine');
const resolver = require('../src/installer/compatibility-resolver');
const manifest = require('../src/installer/install-manifest');
const LINUX = require('../src/installer/platform/linux');

const ROOT = '/home/jovyan/ComfyUI';
const WORKER = '/home/jovyan/animastor/worker';
const BASE = manifest.loadManifest('image/qwen-image');
const EDIT = manifest.loadManifest('image/qwen-image-edit');
const AUDIO = manifest.loadManifest('audio/qwen-tts');
const BOTH = [BASE, EDIT];
const ENV = 'HUB_URL=https://h/gpu\nANIMASTOR_WORKER_TOKEN=wrk.w1.secret\nWORKER_TYPE=image\nWORKER_ID=gpu-1\n';

function node({ files = BASE.worker_bundle.files, env = ENV } = {}) {
    const seed = { [`${ROOT}/main.py`]: '#' };
    for (const f of files || []) seed[`${WORKER}/${f}`] = f === 'package.json' ? '{"name":"animastor-worker","version":"3.0.1"}' : `// ${f}`;
    if (files && env) seed[`${WORKER}/.env`] = env;
    return {
        fs: createMemoryFs(seed),
        exec(cmd, args = []) {
            if (/python/.test(cmd) && args[0] === '--version') return { code: 0, stdout: 'Python 3.10.12', stderr: '' };
            if (/python/.test(cmd) && args[0] === '-c') return { code: 0, stdout: '2.10.0+cu128', stderr: '' };
            return { code: /pgrep|-smi$/.test(cmd) ? 1 : 0, stdout: '', stderr: '' };
        },
        http: {
            async fetchJson() { return { status: 404, json: null }; },
            async fetchText() { return { status: 404, text: '' }; },
        },
        now: () => 0,
    };
}

function check(io, manifests = BOTH) {
    const env = probeEnvironment(io, { root: ROOT, workerDir: WORKER, crypto, manifests });
    const { report, plan } = resolveAndPlan({ manifests, env, mode: 'existing', decisions: {} });
    return {
        workers: report.entries.filter((e) => e.kind === 'worker'),
        step: plan.steps.find((s) => s.id === 'worker-setup'),
        lines: renderPlanText(plan, report, { questions: false, header: false }).split('\n').filter((l) => /Animastor worker/.test(l)),
    };
}

describe('doctor with two profiles of one worker type', () => {
    it('T1: an installed and configured worker is neither Missing nor installed again', () => {
        const { workers, step, lines } = check(node());
        assert.deepStrictEqual(workers.map((w) => [w.status, w.grade, w.action]), [['installed', 'configured', 'skip']]);
        assert.deepStrictEqual(workers[0].profiles, ['image/qwen-image', 'image/qwen-image-edit']);
        assert.strictEqual(step.kind, 'noop');
        assert.deepStrictEqual(lines.filter((l) => /✗|Install /.test(l)), []);
    });

    it('T2: on a clean node the worker is missing once and installed once', () => {
        const { workers, step, lines } = check(node({ files: null }));
        assert.deepStrictEqual(workers.map((w) => [w.id, w.status]), [['worker:image/qwen-image', 'missing']]);
        assert.strictEqual(step.workers.length, 1);
        assert.strictEqual(lines.filter((l) => /✗/.test(l)).length, 1);
        assert.strictEqual(lines.filter((l) => /Install /.test(l)).length, 1);
    });

    it('T3: an incomplete bundle and a missing Worker Key are still found, once', () => {
        const partial = check(node({ files: BASE.worker_bundle.files.filter((f) => f !== 'worker-logs.cjs') }));
        assert.deepStrictEqual(partial.workers.map((w) => [w.status, w.reason]), [['incompatible', 'incomplete_bundle']]);
        const noKey = check(node({ env: ENV.replace(/ANIMASTOR_WORKER_TOKEN=.*\n/, '') }));
        assert.deepStrictEqual(noKey.workers.map((w) => [w.action, w.env.missing_required]), [['configure', ['ANIMASTOR_WORKER_TOKEN']]]);
    });

    it('T3: when only the second profile needs a file, its need is the one reported', () => {
        const more = { ...EDIT, worker_bundle: { ...EDIT.worker_bundle, files: [...EDIT.worker_bundle.files, 'extra.cjs'] } };
        const { workers } = check(node(), [BASE, more]);
        assert.deepStrictEqual(workers.map((w) => [w.id, w.reason, w.profiles]),
            [['worker:image/qwen-image-edit', 'incomplete_bundle', ['image/qwen-image', 'image/qwen-image-edit']]]);
    });

    it('T4: the engine runs no bundle step over the installed worker and keeps .env', async () => {
        const io = node();
        const logger = createLogger({ io, quiet: true });
        const result = await engine.runInstallation({
            manifests: BOTH.map((m) => ({ ...m, dependencies: [], workflows: { artifacts: [] } })),
            mode: 'existing', io,
            roots: { comfyuiRoot: ROOT, workerDir: WORKER, statePath: `${ROOT}/.animastor-installer/install-state.json`, repoRoot: '/none' },
            decisions: { worker_setup: true, workflows: 'none', comfyui_update: 'no', apply_fixes: true },
            logger, crypto, platformAdapter: LINUX,
            options: { interruptGuard: false, startWorker: false, startComfyui: false, currentUid: 1000, home: '/home/jovyan', pollIntervalMs: 1, verifyTimeoutMs: 1 },
        });
        const log = logger.lines.join('\n');
        assert.match(log, /configure worker \.env/);
        assert.doesNotMatch(log, /install worker bundle|worker bundle deployed/);
        assert.deepStrictEqual(result.results.worker.filter((w) => w.bundle), []);
        assert.match(String(io.fs.readFileSync(`${WORKER}/.env`, 'utf8')), /ANIMASTOR_WORKER_TOKEN=wrk\.w1\.secret/);
    });

    it('T5: one profile is unchanged; different worker types keep their own entries', () => {
        assert.deepStrictEqual(check(node(), [EDIT]).workers.map((w) => [w.id, w.status]), [['worker:image/qwen-image-edit', 'installed']]);
        const r = resolver.resolveInstallation({ manifests: [AUDIO, BASE], environment: null, mode: 'shared' });
        assert.deepStrictEqual(r.entries.filter((e) => e.kind === 'worker').map((e) => e.id), ['worker:audio/qwen-tts', 'worker:image/qwen-image']);
    });
});
