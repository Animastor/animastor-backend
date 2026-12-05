'use strict';

/**
 * Installer 0.2.15 — an installed custom node behind the manifest pin.
 *
 * Fact (05.12.2026): animastor-voice-ref 1.1.0 (faster-whisper on the CPU) must
 * reach nodes that already have 1.0.0. Before 0.2.15 a node whose commit
 * differed from the pin was a review item ("a git-safe checkout is SUGGESTED,
 * never applied") — in mode existing nothing was updated.
 *
 *  U1  the real manifest pins animastor-voice-ref to the node 1.1.0 commit
 *  U2  resolver: an installer-copied node (marker .animastor-source.json, same
 *      repository) at an older commit → installed/outdated, action update;
 *      a git checkout at another commit stays a review item
 *  U3  plan: the update is listed under Actions; no question
 *  U4  updateCustomNode: staged copy → swap; old copy kept as .prev;
 *      refusals (git checkout / no marker / other repository); failures keep
 *      the old copy
 *  U5  engine, mode existing, platform ComfyUI: node on the old commit →
 *      updated to the pin, ComfyUI restarted to load the new code
 */

const assert = require('assert');
const path = require('path');
const { createMemoryFs } = require('../src/installer/engine/io');
const { createLogger } = require('../src/installer/engine/logger');
const owner = require('../src/installer/engine/comfy-owner');
const engine = require('../src/installer/engine/engine');
const overridesMod = require('../src/installer/engine/overrides');
const nodes = require('../src/installer/engine/nodes');
const probe = require('../src/installer/engine/probe');
const planMod = require('../src/installer/install-plan');
const resolver = require('../src/installer/compatibility-resolver');
const LINUX = require('../src/installer/platform/linux');
const cli = require('../src/installer/cli');
const REAL = require('../ai/install-manifests/audio/qwen-tts.json');

const REPO = 'https://github.com/Animastor/animastor-worker';
const SUB = 'comfyui-nodes/animastor-voice-ref';
const OLD = '6a88ad960e47df9fa6e76e4cce5308d9590297c3';
const NEW = '3e8faab16ca8168065e6b85e17ad49f7fdaf2638';
const marker = (commit, repository = REPO) => JSON.stringify({ repository, commit, subdirectory: SUB }, null, 2) + '\n';

const VREF = () => JSON.parse(JSON.stringify(REAL.dependencies.find((d) => d.id === 'custom-node:animastor-voice-ref')));

describe('0.2.15 U1 manifest', () => {
    it('U1: audio/qwen-tts pins animastor-voice-ref to the node 1.1.0 commit (whisper on CPU)', () => {
        const dep = VREF();
        assert.strictEqual(dep.install.source.commit, NEW);
        assert.strictEqual(dep.install.source.subdirectory, SUB);
        assert.strictEqual(dep.install.source.repository, REPO);
        assert.ok(dep.notes.some((n) => /CPU \(int8\) by default/.test(n)), dep.notes.join('\n'));
        assert.strictEqual(REAL.revision, '2026.12.05-r1');
        assert.strictEqual(require('../package.json').version, '0.2.17');
    });
});

describe('0.2.15 U2 resolver', () => {
    const env = (node) => ({ ...resolver.createEmptyEnvironment('/c'), custom_nodes: [node] });
    const entry = (node) => resolver.resolveInstallation({ manifests: [{ ...REAL, dependencies: [VREF()], workflows: { artifacts: [] } }], environment: env(node) })
        .entries.find((e) => e.id === 'custom-node:animastor-voice-ref');

    it('U2a: installer-copied node at an older commit → installed/outdated, action update (not a blocker)', () => {
        const fs = createMemoryFs({ [`/c/custom_nodes/animastor-voice-ref/__init__.py`]: '#', [`/c/custom_nodes/animastor-voice-ref/.animastor-source.json`]: marker(OLD) });
        const found = probe.probeCustomNodes({ fs, exec: () => ({ code: 1 }) }, '/c')[0];
        assert.strictEqual(found.animastor_source, true);
        const e = entry(found);
        assert.strictEqual(e.status, 'installed');
        assert.strictEqual(e.grade, 'outdated');
        assert.strictEqual(e.action, 'update');
        assert.strictEqual(e.expected, NEW);
        assert.strictEqual(e.found.commit, OLD);
        const report = resolver.resolveInstallation({ manifests: [{ ...REAL, dependencies: [VREF()], workflows: { artifacts: [] } }], environment: env(found) });
        assert.deepStrictEqual(report.summary.update_plan, ['custom-node:animastor-voice-ref']);
        assert.strictEqual(report.summary.incompatible, 0);
    });

    it('U2b: at the pin → canonical-version, skip', () => {
        const e = entry({ directory: 'animastor-voice-ref', repository: REPO, commit: NEW, is_git: true, animastor_source: true });
        assert.strictEqual(e.action, 'skip');
        assert.strictEqual(e.grade, 'canonical-version');
    });

    it('U2c: a git checkout at another commit (no marker) stays a review item — never replaced', () => {
        const e = entry({ directory: 'animastor-voice-ref', repository: REPO, commit: OLD, is_git: true });
        assert.strictEqual(e.status, 'incompatible');
        assert.strictEqual(e.action, 'review');
    });

    it('U2d: a marker of ANOTHER repository stays a review item', () => {
        const e = entry({ directory: 'animastor-voice-ref', repository: 'https://github.com/someone/fork', commit: OLD, is_git: true, animastor_source: true });
        assert.strictEqual(e.action, 'review');
    });
});

describe('0.2.15 U3 plan', () => {
    it('U3: the custom-nodes step carries the update, Actions list it, nothing is asked for it', () => {
        const manifests = [{ ...REAL, dependencies: [VREF()], workflows: { artifacts: [] } }];
        const environment = { ...resolver.createEmptyEnvironment('/c'), custom_nodes: [{ directory: 'animastor-voice-ref', repository: REPO, commit: OLD, is_git: true, animastor_source: true }] };
        const report = resolver.resolveInstallation({ manifests, environment });
        const plan = planMod.buildInstallPlan({ report, manifests, decisions: {} });
        const step = plan.steps.find((s) => s.id === 'custom-nodes');
        assert.deepStrictEqual(step.update, [{ id: 'custom-node:animastor-voice-ref', label: 'animastor-voice-ref', from: OLD, to: NEW }]);
        assert.deepStrictEqual(step.review, []);
        assert.strictEqual(step.kind, 'noop', 'no missing node — no question');
        const text = planMod.renderPlanText(plan, report);
        assert.ok(text.includes(`Update animastor-voice-ref: ${OLD.slice(0, 7)} → ${NEW.slice(0, 7)}`), text);
    });
});

// ── U4 updateCustomNode ───────────────────────────────────────────────────

function nodeIo({ files = {}, cloneFails = false, renameFailsFor = null } = {}) {
    const fs = createMemoryFs({ '/comfy/main.py': '', ...files });
    fs.mkdirSync('/comfy/custom_nodes', { recursive: true });
    if (renameFailsFor) {
        const orig = fs.renameSync;
        fs.renameSync = (a, b) => { if (a.endsWith(renameFailsFor)) throw new Error('EXDEV'); return orig(a, b); };
    }
    const calls = [];
    const io = {
        fs,
        exec(cmd, args = []) {
            calls.push(`${cmd} ${args.join(' ')}`);
            if (cmd === 'git' && args[0] === 'clone') {
                if (cloneFails) return { code: 128, stdout: '', stderr: 'network down' };
                fs.mkdirSync(`${args[2]}/${SUB}`, { recursive: true });
                fs.writeFileSync(`${args[2]}/${SUB}/__init__.py`, '# node 1.1.0');
                fs.writeFileSync(`${args[2]}/${SUB}/requirements.txt`, 'faster-whisper==1.2.1\n');
            }
            if (cmd === 'cp') {
                const [, from, dest] = args;
                fs.mkdirSync(dest, { recursive: true });
                for (const f of ['__init__.py', 'requirements.txt']) {
                    if (fs.existsSync(`${from}/${f}`)) fs.writeFileSync(`${dest}/${f}`, fs.readFileSync(`${from}/${f}`));
                }
            }
            return { code: 0, stdout: '', stderr: '' };
        },
    };
    return { io, fs, calls };
}
const OLD_NODE = {
    '/comfy/custom_nodes/animastor-voice-ref/__init__.py': '# node 1.0.0',
    '/comfy/custom_nodes/animastor-voice-ref/.animastor-source.json': marker(OLD),
};
const T = '/comfy/custom_nodes/animastor-voice-ref';
const BASE = '/comfy/.animastor-node-sources';

describe('0.2.15 U4 updateCustomNode', () => {
    it('U4a: old copy → pinned copy in place, marker = pin, old copy kept as .prev, staging removed, pip run', () => {
        const { io, fs, calls } = nodeIo({ files: OLD_NODE });
        const r = nodes.updateCustomNode(io, { root: '/comfy', dep: VREF(), python: '/comfy/venv/bin/python' });
        assert.deepStrictEqual(r, { status: 'installed', origin: 'updated', directory: 'animastor-voice-ref', from: OLD, to: NEW });
        assert.strictEqual(fs.readFileSync(`${T}/__init__.py`), '# node 1.1.0');
        assert.strictEqual(JSON.parse(fs.readFileSync(`${T}/.animastor-source.json`)).commit, NEW);
        assert.strictEqual(fs.readFileSync(`${BASE}/animastor-voice-ref.prev/__init__.py`), '# node 1.0.0');
        assert.strictEqual(JSON.parse(fs.readFileSync(`${BASE}/animastor-voice-ref.prev/.animastor-source.json`)).commit, OLD);
        assert.ok(!fs.existsSync(`${BASE}/animastor-voice-ref`), 'clone staging removed');
        assert.ok(!fs.existsSync(`${BASE}/animastor-voice-ref.new`), 'new staging consumed');
        assert.ok(calls.includes(`git -C ${BASE}/animastor-voice-ref checkout ${NEW}`), calls.join('\n'));
        assert.ok(calls.some((c) => c.startsWith('/comfy/venv/bin/python -m pip install -r /comfy/custom_nodes/animastor-voice-ref/requirements.txt')), calls.join('\n'));
    });

    it('U4b: already at the pin → nothing cloned', () => {
        const { io, calls } = nodeIo({ files: { ...OLD_NODE, [`${T}/.animastor-source.json`]: marker(NEW) } });
        const r = nodes.updateCustomNode(io, { root: '/comfy', dep: VREF() });
        assert.strictEqual(r.origin, 'pre-existing');
        assert.deepStrictEqual(calls, []);
    });

    it('U4c: a git checkout, a folder without the marker, or another repository is never replaced', () => {
        for (const files of [
            { ...OLD_NODE, [`${T}/.git/HEAD`]: 'ref' },
            { [`${T}/__init__.py`]: '# user copy' },
            { ...OLD_NODE, [`${T}/.animastor-source.json`]: marker(OLD, 'https://github.com/someone/fork') },
        ]) {
            const { io, fs, calls } = nodeIo({ files });
            const r = nodes.updateCustomNode(io, { root: '/comfy', dep: VREF() });
            assert.strictEqual(r.status, 'blocked', JSON.stringify(r));
            assert.deepStrictEqual(calls, []);
            assert.ok(fs.existsSync(`${T}/__init__.py`));
        }
    });

    it('U4d: a failed clone keeps the old copy untouched', () => {
        const { io, fs } = nodeIo({ files: OLD_NODE, cloneFails: true });
        const r = nodes.updateCustomNode(io, { root: '/comfy', dep: VREF() });
        assert.strictEqual(r.status, 'failed');
        assert.match(r.reason, /git clone .* failed: network down/);
        assert.strictEqual(fs.readFileSync(`${T}/__init__.py`), '# node 1.0.0');
        assert.ok(!fs.existsSync(`${BASE}/animastor-voice-ref.new`));
    });

    it('U4e: the swap fails → the old copy is put back', () => {
        const { io, fs } = nodeIo({ files: OLD_NODE, renameFailsFor: 'animastor-voice-ref.new' });
        const r = nodes.updateCustomNode(io, { root: '/comfy', dep: VREF() });
        assert.strictEqual(r.status, 'failed');
        assert.match(r.reason, /old copy restored/);
        assert.strictEqual(fs.readFileSync(`${T}/__init__.py`), '# node 1.0.0');
        assert.strictEqual(JSON.parse(fs.readFileSync(`${T}/.animastor-source.json`)).commit, OLD);
    });

    it('U4f: installCustomNodes runs planStep.update', () => {
        const { io } = nodeIo({ files: OLD_NODE });
        const manifests = [{ ...REAL, dependencies: [VREF()] }];
        const r = nodes.installCustomNodes(io, { root: '/comfy', manifests, planStep: { missing: [], review: [], update: [{ id: 'custom-node:animastor-voice-ref' }] } });
        assert.strictEqual(r.length, 1);
        assert.strictEqual(r[0].origin, 'updated');
    });
});

// ── U5 engine, mode existing, platform ComfyUI (E2E-like) ────────────────

const HOME = '/home/jovyan';
const ROOT = `${HOME}/ComfyUI`;
const WORKER_DIR = `${HOME}/animastor/worker`;
const STATE = `${ROOT}/.animastor-installer/install-state.json`;
const PY = '/usr/bin/python3';
const HUB = 'https://hub.test/gpu';
const VERIFY = 'https://hub.test/api/v1/worker/verify';
const COMFY = 'http://127.0.0.1:8888';
const KEY = 'wrk.good.secret';

const MANIFEST = () => ({
    profile: { id: 'audio/qwen-tts' },
    runtime_requirements: {},
    dependencies: [VREF()],
    workflows: { policy: 'editable-baseline', artifacts: [] },
    worker_bundle: {
        worker_type: 'audio', files: ['worker.cjs', 'package.json'],
        env: { required: ['HUB_URL', 'ANIMASTOR_WORKER_TOKEN', 'WORKER_TYPE', 'WORKER_ID'], secrets: ['ANIMASTOR_WORKER_TOKEN'] },
    },
});

function world({ restartAllowed = true } = {}) {
    const fs = createMemoryFs({
        [`${ROOT}/main.py`]: 'prestartup_script',
        [`${ROOT}/models/x`]: '',
        [`${ROOT}/.animastor-installer/x`]: '',
        [`${ROOT}/custom_nodes/animastor-voice-ref/__init__.py`]: '# node 1.0.0',
        [`${ROOT}/custom_nodes/animastor-voice-ref/requirements.txt`]: 'faster-whisper==1.2.1\n',
        [`${ROOT}/custom_nodes/animastor-voice-ref/.animastor-source.json`]: marker(OLD),
        [`${WORKER_DIR}/worker.cjs`]: 'fetch(`${HUB_URL}/v3/task/next`)',
        [`${WORKER_DIR}/package.json`]: '{"version":"3.0.0"}',
        [`${WORKER_DIR}/.env`]: `HUB_URL=${HUB}\nANIMASTOR_WORKER_TOKEN=${KEY}\nWORKER_TYPE=audio\nWORKER_ID=w1\n`,
        [`${HOME}/animastor/logs/x`]: '',
    });
    const w = { t: 1e12, pid: 370, alive: true, events: [], codeOf: { 370: '# node 1.0.0' } };
    const proc = (pid) => {
        fs.mkdirSync(`/proc/${pid}`, { recursive: true });
        fs.writeFileSync(`/proc/${pid}/cmdline`, [PY, 'main.py', '--port', '8888'].join('\0'));
        fs.writeFileSync(`/proc/${pid}/environ`, 'PATH=/usr/bin');
        fs.symlinkSync(ROOT, `/proc/${pid}/cwd`);
    };
    proc(370);
    const ok = (stdout = '') => ({ code: 0, stdout, stderr: '' });
    const io = {
        fs,
        now: () => w.t,
        kill: () => { w.alive = false; },
        pidAlive: (pid) => pid === w.pid && w.alive,
        exec(cmd, args = []) {
            if (cmd === 'pgrep') return /main/.test(args.join(' ')) && w.alive ? ok(String(w.pid)) : { code: 1, stdout: '', stderr: '' };
            if (cmd === 'ps') return ok('node worker.cjs');
            if (cmd === 'git' && args[0] === 'clone') {
                fs.mkdirSync(`${args[2]}/${SUB}`, { recursive: true });
                fs.writeFileSync(`${args[2]}/${SUB}/__init__.py`, '# node 1.1.0');
                fs.writeFileSync(`${args[2]}/${SUB}/requirements.txt`, 'faster-whisper==1.2.1\n');
                w.events.push('clone');
                return ok();
            }
            if (cmd === 'git' && args[2] === 'checkout') { w.events.push(`checkout:${args[3]}`); return ok(); }
            if (cmd === 'cp') {
                const [, from, dest] = args;
                fs.mkdirSync(dest, { recursive: true });
                for (const f of ['__init__.py', 'requirements.txt']) fs.writeFileSync(`${dest}/${f}`, fs.readFileSync(`${from}/${f}`));
                return ok();
            }
            if (args[0] === '-I' && /version_info/.test(args[2])) return ok('3.10\n');
            if (args[0] === '-I' && args[2] === overridesMod.OVERRIDES_SCRIPT) return ok('{"overrides":[],"nodes":[],"core":{}}');
            if (args[0] === '-I') return ok(JSON.stringify({ torch: {}, items: [{ name: 'faster-whisper', status: 'ok' }] }));
            if (args[1] === 'venv') {
                const d = args[args.length - 1];
                for (const [f, t] of [['bin/python', ''], ['pyvenv.cfg', 'x'], ['lib/python3.10/site-packages/x', '']]) {
                    fs.mkdirSync(`${d}/${f}`.replace(/\/[^/]+$/, ''), { recursive: true });
                    fs.writeFileSync(`${d}/${f}`, t);
                }
                return ok();
            }
            if (args[1] === 'pip') { w.events.push('pip'); return ok(); }
            if (args[0] === '--version') return ok(cmd.includes('python') ? 'Python 3.10.12' : 'v22.0.0');
            if (cmd === 'nvidia-smi') return ok('Tesla V100, 32768, 550.0');
            return ok();
        },
        spawnDaemon(cmd, args, opts) {
            if (args.includes('main.py')) {
                w.pid = 371; w.alive = true; proc(371);
                // the new process imports what is on disk now
                w.codeOf[371] = fs.readFileSync(`${ROOT}/custom_nodes/animastor-voice-ref/__init__.py`);
                w.events.push('comfy-restart');
                return 371;
            }
            w.events.push('worker');
            fs.writeFileSync(opts.logFile, '[t] [info] Worker audio started\n[t] [info] ComfyUI ready\n[t] [info] Hub heartbeat accepted\n');
            return 500;
        },
        hashFile: async () => 'x',
        http: {
            async download() { throw new Error('no download expected'); },
            async fetchJson(url, opts = {}) {
                if (url === VERIFY) return { status: 200, json: { verified: true, worker_id: 'w', worker_type: 'audio' } };
                if (url === `${HUB}/v3/task/next`) return { status: 401, json: null };
                if (url === `${HUB}/health`) return { status: 200, json: {} };
                if (url === `${COMFY}/system_stats` && w.alive) return { status: 200, json: { system: {} } };
                // the node classes are there before AND after: only the code differs
                if (url === `${COMFY}/object_info` && w.alive) return { status: 200, json: { SaveAudioAnimastorReference: {} } };
                return { status: 404, json: null };
            },
            async fetchText() { return { status: 404, text: '' }; },
        },
    };
    return { io, fs, w, restartAllowed, sleep: async (ms) => { w.t += ms; } };
}

async function run(env, { startWorker = true } = {}) {
    const logger = createLogger({ io: env.io, quiet: true });
    const comfyOwner = await owner.resolveComfyOwner(env.io, { state: null, root: ROOT });
    assert.strictEqual(comfyOwner.owner, 'foreign');
    const manifests = [MANIFEST()];
    const result = await engine.runInstallation({
        manifests, mode: 'existing', io: env.io,
        roots: { comfyuiRoot: ROOT, workerDir: WORKER_DIR, statePath: STATE, repoRoot: '/repo', hubUrl: HUB },
        decisions: { comfyui_update: 'yes', install_custom_nodes: true, install_models: true, workflows: 'none', worker_setup: true, worker_key_provided: true },
        logger, crypto: require('crypto'), platformAdapter: LINUX,
        options: {
            interruptGuard: false, currentUid: 1000, home: HOME, nodeBinary: { bin: '/n22', version: '22.0.0' }, startWorker,
            comfyOwner, sleep: env.sleep, pollIntervalMs: 1000,
            platformNodeDeps: async (instance, extra = {}) => {
                const g = await cli.platformNodeDepsGate(env.io, {
                    instance, root: ROOT, manifests, flags: { 'restart-platform-comfy': env.restartAllowed }, yes: true, waitMs: 60000,
                    sleep: env.sleep, statePath: STATE, workerDir: WORKER_DIR, logger, codeChanged: extra.codeChanged || [],
                });
                return { ...g, ownedServices: cli.nodeDepsOwnedServices(g) };
            },
        },
    });
    return { result, log: logger.lines.join('\n') };
}

describe('0.2.15 U5 engine, mode existing — node on the old commit is updated', function () {
    this.timeout(30000);
    it('U5a: old commit → updated to the pin; the platform ComfyUI restarted and runs the new code', async () => {
        const env = world();
        const { result, log } = await run(env);
        const m = JSON.parse(env.fs.readFileSync(`${ROOT}/custom_nodes/animastor-voice-ref/.animastor-source.json`));
        assert.strictEqual(m.commit, NEW, log);
        assert.strictEqual(env.fs.readFileSync(`${ROOT}/custom_nodes/animastor-voice-ref/__init__.py`), '# node 1.1.0');
        assert.ok(env.w.events.includes(`checkout:${NEW}`), env.w.events.join());
        const item = result.results.custom_nodes.find((x) => x.id === 'custom-node:animastor-voice-ref');
        assert.strictEqual(item.origin, 'updated', JSON.stringify(result.results.custom_nodes));
        assert.strictEqual(item.from, OLD);
        assert.ok(env.w.events.includes('comfy-restart'), `ComfyUI must be restarted for the new code: ${env.w.events.join()}\n${log}`);
        assert.strictEqual(env.w.codeOf[env.w.pid], '# node 1.1.0', 'the running ComfyUI has the new code');
        assert.ok(env.w.events.indexOf('comfy-restart') < env.w.events.indexOf('worker'), env.w.events.join());
        assert.match(log, /custom node updated: animastor-voice-ref 6a88ad9 → 3e8faab/);
        assert.match(log, /restarting the platform's ComfyUI \(pid 370\) so it loads the new code/);
        assert.ok(env.fs.existsSync(`${ROOT}/.animastor-node-sources/animastor-voice-ref.prev/__init__.py`));
    });

    it('U5b: a second run finds the node at the pin — nothing cloned, no restart', async () => {
        const env = world();
        await run(env);
        env.w.events.length = 0;
        // (the mock's worker from the first run is "running" — the second run does not start one)
        const { result } = await run(env, { startWorker: false });
        assert.ok(!env.w.events.includes('clone'), env.w.events.join());
        assert.ok(!env.w.events.includes('comfy-restart'), env.w.events.join());
        assert.ok(!(result.results.custom_nodes || []).some((x) => x.origin === 'updated'));
    });

    it('U5c: restart of the platform ComfyUI not allowed → updated on disk, the result says the old code still runs', async () => {
        const env = world({ restartAllowed: false });
        const { result, log } = await run(env);
        assert.strictEqual(JSON.parse(env.fs.readFileSync(`${ROOT}/custom_nodes/animastor-voice-ref/.animastor-source.json`)).commit, NEW);
        assert.ok(!env.w.events.includes('comfy-restart'), env.w.events.join());
        assert.match(log, /still runs the old code/);
    });
});
