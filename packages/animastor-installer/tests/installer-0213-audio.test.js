'use strict';

/**
 * Installer 0.2.13 — run audio/qwen-tts, mode existing, installer 0.2.12:
 *  A1  the plan lists models/workflows → they are really downloaded, before the worker start
 *  A2  a node installed by this run gets its requirements into the overlay
 *  A3  deps-missing is known at once → no waiting for node classes
 *  A4  hub auth / hub protocol / ComfyUI are three different diagnoses
 *  A5  hub protocol compatibility is checked before the worker start
 *  A6  host build packages only after a failed source build
 *  A7  --restart-platform-comfy always comes with a warning
 *  A8  Worker Key preflight: revoked key in .env → prompt → new key → worker registers
 */

const assert = require('assert');
const { createMemoryFs } = require('../src/installer/engine/io');
const { createLogger } = require('../src/installer/engine/logger');
const owner = require('../src/installer/engine/comfy-owner');
const engine = require('../src/installer/engine/engine');
const overridesMod = require('../src/installer/engine/overrides');
const preflight = require('../src/installer/engine/hub-preflight');
const prereq = require('../src/installer/engine/prereq');
const summary = require('../src/installer/engine/summary');
const planMod = require('../src/installer/install-plan');
const resolver = require('../src/installer/compatibility-resolver');
const LINUX = require('../src/installer/platform/linux');
const cli = require('../src/installer/cli');

const HOME = '/home/jovyan';
const ROOT = `${HOME}/ComfyUI`;
const WORKER_DIR = `${HOME}/animastor/worker`;
const STATE = `${ROOT}/.animastor-installer/install-state.json`;
const PY = '/usr/bin/python3';
const OVERLAY_PY = `${HOME}/animastor/pydeps/py3.10/bin/python`;
const OVERLAY_SP = `${HOME}/animastor/pydeps/py3.10/lib/python3.10/site-packages`;
const HUB = 'https://hub.test/gpu';
const VERIFY = 'https://hub.test/api/v1/worker/verify';
const COMFY = 'http://127.0.0.1:8888';
const BAD = 'wrk.old.revoked-secret';
const GOOD = 'wrk.new.good-secret';
const MODEL = `${ROOT}/models/whisper/model.bin`;
const WF_TEXT = '{"1":{"class_type":"KSampler","inputs":{}}}';
const WF = `${ROOT}/user/default/workflows/animastor/audio/tts.json`;

const MANIFEST = () => ({
    profile: { id: 'audio/qwen-tts' },
    runtime_requirements: {},
    dependencies: [
        {
            id: 'custom-node:voice-ref', kind: 'custom_node', name: 'voice-ref', requirement: 'required',
            install: { directory: 'voice-ref', source: { kind: 'github', repository: 'https://g/voice-ref' } }, provides_classes: ['SaveRef'],
        },
        {
            id: 'model:whisper', kind: 'model', name: 'whisper/model.bin', filename: 'model.bin', target_dir: 'models/whisper', requirement: 'required',
            size_bytes_approx: 4, source: { kind: 'huggingface', repository: 'S/w', file_path: 'model.bin', verification: 'confirmed' },
        },
    ],
    workflows: {
        policy: 'editable-baseline',
        artifacts: [{
            id: 'workflow:tts', name: 'tts', filename: 'tts.json', requirement: 'optional', target_dir: 'user/default/workflows/animastor/audio',
            baseline_sha256: require('crypto').createHash('sha256').update(WF_TEXT).digest('hex'),
            source: { kind: 'animastor', repository_path: 'backend/ai/workflows/tts.json' },
        }],
    },
    worker_bundle: {
        worker_type: 'audio', files: ['worker.cjs', 'package.json'],
        env: { required: ['HUB_URL', 'ANIMASTOR_WORKER_TOKEN', 'WORKER_TYPE', 'WORKER_ID'], secrets: ['ANIMASTOR_WORKER_TOKEN'] },
    },
});

/** Type A node: the platform's ComfyUI (pid 370) runs without the profile node. */
function world({ key = GOOD, hubV3 = true, pipFails = false } = {}) {
    const fs = createMemoryFs({
        [`${ROOT}/main.py`]: 'prestartup_script',
        [`${ROOT}/custom_nodes/x`]: '', [`${ROOT}/models/x`]: '',
        [`${ROOT}/.animastor-installer/x`]: '',
        [`${WORKER_DIR}/worker.cjs`]: 'fetch(`${HUB_URL}/v3/task/next`)',
        [`${WORKER_DIR}/package.json`]: '{"version":"3.0.0"}',
        [`${WORKER_DIR}/.env`]: `HUB_URL=${HUB}\nANIMASTOR_WORKER_TOKEN=${key}\nWORKER_TYPE=audio\nWORKER_ID=w1\n`,
        [`${HOME}/animastor/logs/x`]: '',
        '/repo/backend/ai/workflows/tts.json': WF_TEXT,
    });
    const w = { t: 1e12, pid: 370, alive: true, overlay: false, events: [], loaded: false, requests: [] };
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
                fs.mkdirSync(args[2], { recursive: true });
                fs.writeFileSync(`${args[2]}/requirements.txt`, 'faster-whisper==1.2.1\n');
                w.events.push('clone');
                return ok();
            }
            if (args[0] === '-I' && /version_info/.test(args[2])) return ok('3.10\n');
            if (args[0] === '-I' && args[2] === overridesMod.OVERRIDES_SCRIPT) return ok('{"overrides":[],"nodes":[],"core":{}}');
            if (args[0] === '-I') {
                const have = w.overlay && args.slice(4).includes(OVERLAY_SP);
                return ok(JSON.stringify({ torch: {}, items: [{ name: 'faster-whisper', status: have ? 'ok' : 'missing' }] }));
            }
            if (args[1] === 'venv') {
                const d = args[args.length - 1];
                for (const [f, t] of [['bin/python', ''], ['pyvenv.cfg', 'x'], ['lib/python3.10/site-packages/x', '']]) {
                    fs.mkdirSync(`${d}/${f}`.replace(/\/[^/]+$/, ''), { recursive: true });
                    fs.writeFileSync(`${d}/${f}`, t);
                }
                return ok();
            }
            if (args[1] === 'pip' && args[2] === 'install') {
                w.events.push(`pip:${cmd}`);
                if (pipFails) return { code: 1, stdout: '', stderr: pipFails };
                if (cmd === OVERLAY_PY) w.overlay = true;
                return ok();
            }
            if (args[0] === '-c' && /torch/.test(args[1])) return ok('2.6.0+cu124');
            if (args[0] === '--version') return ok(cmd.includes('python') ? 'Python 3.10.12' : 'v22.0.0');
            if (cmd === 'nvidia-smi') return ok('Tesla V100, 32768, 550.0');
            return ok();
        },
        spawnDaemon(cmd, args, opts) {
            if (args.includes('main.py')) { w.pid = 371; w.alive = true; w.loaded = w.overlay; proc(371); w.events.push('comfy-restart'); return 371; }
            w.events.push('worker');
            w.startedWith = /ANIMASTOR_WORKER_TOKEN=(.*)/.exec(fs.readFileSync(`${WORKER_DIR}/.env`))[1];
            fs.writeFileSync(opts.logFile, '[t] [info] Worker audio started\n[t] [info] ComfyUI ready\n[t] [info] Hub heartbeat accepted\n');
            return 500;
        },
        hashFile: async () => 'x',
        http: {
            async download({ dest }) { w.events.push('model'); fs.writeFileSync(dest, 'data'); return { status: 200, bytes: 4, total: 4, resumed: false }; },
            async fetchJson(url, opts = {}) {
                w.requests.push({ url, opts });
                if (url === VERIFY) {
                    return opts.headers.Authorization === `Bearer ${GOOD}`
                        ? { status: 200, json: { verified: true, worker_id: 'new', worker_type: 'audio' } }
                        : { status: 401, json: { code: 'worker_credential_invalid' } };
                }
                if (url === `${HUB}/v3/task/next`) return { status: hubV3 ? 401 : 404, json: null };
                if (url === `${HUB}/health`) return { status: 200, json: {} };
                if (url === `${COMFY}/system_stats` && w.alive) return { status: 200, json: { system: {} } };
                if (url === `${COMFY}/object_info` && w.alive) return { status: 200, json: w.loaded ? { SaveRef: {} } : { KSampler: {} } };
                return { status: 404, json: null };
            },
            async fetchText() { return { status: 404, text: '' }; },
        },
    };
    return { io, fs, w, sleep: async (ms) => { w.t += ms; } };
}

async function run(env, { decisions = {}, options = {} } = {}) {
    const logger = createLogger({ io: env.io, quiet: true });
    const comfyOwner = await owner.resolveComfyOwner(env.io, { state: null, root: ROOT });
    assert.strictEqual(comfyOwner.owner, 'foreign');
    const manifests = [MANIFEST()];
    const result = await engine.runInstallation({
        manifests, mode: 'existing', io: env.io,
        roots: { comfyuiRoot: ROOT, workerDir: WORKER_DIR, statePath: STATE, repoRoot: '/repo', hubUrl: HUB },
        decisions: { comfyui_update: 'yes', install_custom_nodes: true, install_models: true, workflows: 'all', worker_setup: true, worker_key_provided: true, ...decisions },
        logger, crypto: require('crypto'), platformAdapter: LINUX,
        options: {
            interruptGuard: false, currentUid: 1000, home: HOME, nodeBinary: { bin: '/n22', version: '22.0.0' }, startWorker: true,
            comfyOwner, sleep: env.sleep, pollIntervalMs: 1000,
            platformNodeDeps: async (instance) => {
                const g = await cli.platformNodeDepsGate(env.io, {
                    instance, root: ROOT, manifests, flags: { 'restart-platform-comfy': true }, yes: true, waitMs: 60000,
                    sleep: env.sleep, statePath: STATE, workerDir: WORKER_DIR, logger,
                });
                return { ...g, ownedServices: cli.nodeDepsOwnedServices(g) };
            },
            ...options,
        },
    });
    return { result, log: logger.lines.join('\n') };
}
const check = (result, id) => result.e2e.find((c) => c.id === id);

describe('0.2.13 A1 what the plan lists is done', () => {
    it('A1a: models and opted-in workflows are on disk before the worker starts', async () => {
        const env = world();
        const { log } = await run(env);
        assert.ok(env.fs.existsSync(MODEL), log);
        assert.ok(env.fs.existsSync(WF), log);
        assert.ok(env.w.events.indexOf('model') >= 0 && env.w.events.indexOf('model') < env.w.events.indexOf('worker'), env.w.events.join());
    });

    it('A1b: a "no" recorded by an earlier run is asked again; unattended doctor keeps it; optional workflows stay declined', () => {
        const st = { decisions: { install_models: false, install_custom_nodes: false, workflows: 'none' } };
        assert.deepStrictEqual(cli.applicableDecisions(st, {}), { workflows: 'none' });
        assert.deepStrictEqual(cli.applicableDecisions(st, { yes: true }), { workflows: 'none' });
        assert.deepStrictEqual(cli.applicableDecisions(st, { doctor: true }), { workflows: 'none' });
        assert.strictEqual(cli.applicableDecisions(st, { doctor: true, yes: true }).install_models, false);
    });

    it('A1c: declined files are not under "Actions", and the engine says it skips them', async () => {
        const decisions = { install_models: false, workflows: 'none' };
        const report = resolver.resolveInstallation({
            manifests: [MANIFEST()], mode: 'existing',
            environment: { root: ROOT, comfyui: { present: true, version: '0.3.40' }, device: 'cuda', custom_nodes: [], models: [], workflows: [] },
        });
        const text = planMod.buildInstallPlan({ report, manifests: [MANIFEST()], decisions }).plan_text;
        const actions = text.split('Actions:')[1].split('\n\n')[0];
        assert.ok(!/Download/.test(actions), text);
        assert.ok(/Declined earlier[^]*Download model whisper[^]*Download optional profile workflow tts/.test(text), text);
        const env = world();
        const { log } = await run(env, { decisions });
        assert.ok(!env.fs.existsSync(MODEL) && !env.fs.existsSync(WF));
        assert.ok(/model downloads skipped — declined/.test(log), log);
    });
});

describe('0.2.13 A2 requirements of a freshly installed node', () => {
    it('A2: faster-whisper of the new node is in the overlay, ComfyUI restarted, then the worker', async () => {
        const env = world();
        const { result, log } = await run(env);
        assert.deepStrictEqual(env.w.events.filter((e) => e !== 'model'), ['clone', `pip:${OVERLAY_PY}`, 'comfy-restart', 'worker'], log);
        assert.strictEqual(env.w.overlay, true);
        assert.strictEqual(check(result, 'worker').ok, true, JSON.stringify(result.e2e));
        const st = JSON.parse(env.fs.readFileSync(STATE));
        assert.strictEqual(st.installer_options.nodeDeps.overlay, OVERLAY_SP);
        assert.ok(st.components.services.some((s) => s.id === 'node-deps-overlay'));
    });

    it('A2b: pip fails → cause and fix in the result, the worker is not started, models are still downloaded', async () => {
        const env = world({ pipFails: 'ERROR: No matching distribution' });
        const { result } = await run(env);
        assert.ok(!env.w.events.includes('worker'));
        assert.ok(env.fs.existsSync(MODEL));
        assert.strictEqual(check(result, 'node-deps').ok, false);
        assert.ok(/No matching distribution/.test(check(result, 'node-deps').detail));
        assert.strictEqual(result.status, 'failed');
    });
});

describe('0.2.13 A3 node classes', () => {
    it('A3: packages missing → reported at once, the wait window is not used', async () => {
        const env = world();
        const comfyOwner = await owner.resolveComfyOwner(env.io, { state: null, root: ROOT });
        env.fs.mkdirSync(`${ROOT}/custom_nodes/voice-ref`, { recursive: true });
        env.fs.writeFileSync(`${ROOT}/custom_nodes/voice-ref/requirements.txt`, 'faster-whisper\n');
        const t0 = env.w.t;
        const ver = await engine.runVerification({
            io: env.io, manifests: [MANIFEST()], roots: { comfyuiRoot: ROOT, workerDir: WORKER_DIR, hubUrl: null },
            options: { comfyUrl: COMFY, comfyOwner, nodeClassesDeadline: t0 + 120000, sleep: env.sleep }, log: createLogger({ io: env.io, quiet: true }),
        });
        assert.strictEqual(env.w.t, t0, 'no waiting');
        assert.strictEqual(ver.checks.find((c) => c.label === 'ComfyUI node classes').cause.kind, 'deps-missing');
    });
});

describe('0.2.13 A4/A5 hub auth, hub protocol, ComfyUI', () => {
    it('A4: a key rejected by the hub is not a ComfyUI problem', async () => {
        const env = world();
        const checks = await engine.endToEndChecks(env.io, {
            mode: 'existing', comfyUrl: COMFY, hubUrl: HUB, workerWanted: true, workerReady: { comfy_ready: false, auth_failed: true, reason: 'the Worker Key was rejected' },
        });
        assert.deepStrictEqual(checks.map((c) => [c.id, c.ok]), [['comfyui', true], ['hub-auth', false], ['worker', null], ['heartbeat', null]]);
    });

    it('A5a: hub without the worker\'s protocol → said before the start, the key is not blamed', async () => {
        const env = world({ hubV3: false });
        const { result } = await run(env);
        assert.ok(!env.w.events.includes('worker'));
        const c = check(result, 'hub-protocol');
        assert.strictEqual(c.ok, false);
        assert.ok(/3\.0\.0 speaks job protocol 3/.test(c.detail) && !/--new-key/.test(c.fix), JSON.stringify(c));
        assert.strictEqual(check(result, 'hub-auth'), undefined);
    });

    it('A5b: the protocol probe carries no credential; an unreachable hub is not a mismatch', async () => {
        const env = world();
        assert.strictEqual((await preflight.checkHubProtocol(env.io, { hubUrl: HUB, workerDir: WORKER_DIR })).status, 'ok');
        assert.ok(env.w.requests.every((r) => !r.opts.headers));
        env.io.http.fetchJson = async () => { throw new Error('ECONNREFUSED'); };
        assert.strictEqual((await preflight.checkHubProtocol(env.io, { hubUrl: HUB, workerDir: WORKER_DIR })).status, 'unreachable');
    });
});

describe('0.2.13 A6 host build packages', () => {
    const io = { exec: (cmd) => (cmd === 'gcc' || cmd === 'pkg-config' ? { code: 1, stdout: '', stderr: '' } : { code: 0, stdout: 'Python 3.10.1', stderr: '' }) };
    const rem = (output) => prereq.buildToolsRemediation(io, { output, platformAdapter: LINUX });
    it('A6: no gcc, but wheels exist → nothing is required; only a failed source build asks for packages', async () => {
        assert.strictEqual(rem(''), null);
        assert.strictEqual(rem('ERROR: No matching distribution found for x'), null);
        assert.strictEqual(rem("ERROR: Failed building wheel for x\nunable to execute 'gcc'").package, 'build-essential');
        assert.strictEqual(rem('Failed building wheel for soundfile\nsndfile.h: No such file').package, 'build-essential libsndfile1-dev');
        const env = world();
        const exec = env.io.exec;
        env.io.exec = (c, a) => (c === 'gcc' || c === 'pkg-config' ? { code: 1, stdout: '', stderr: '' } : exec(c, a));
        assert.ok(!(await run(env)).result.remediation);
    });
});

describe('0.2.13 A7 restart of someone else\'s ComfyUI', () => {
    it('A7: every fix with --restart-platform-comfy carries the warning', () => {
        const e2e = [{ id: 'x', ok: false, label: 'L', detail: 'd', fix: 'animastor doctor --restart-platform-comfy' }];
        const text = summary.renderFinalSummary({ e2e, comfyPid: 370 }).text;
        assert.ok(/fix: animastor doctor --restart-platform-comfy\n\s+WARNING: .*started outside the installer \(pid 370\)/.test(text), text);
        assert.ok(!/WARNING/.test(summary.renderFinalSummary({ e2e: [{ ...e2e[0], fix: 'animastor doctor' }] }).text));
    });
});

describe('0.2.13 A8 Worker Key preflight', () => {
    it('A8a: revoked key in .env → asked (a wrong answer again) → new key in .env → the worker registers', async () => {
        const env = world({ key: BAD });
        const answers = ['wrk.x.typo', GOOD];
        const { result, log } = await run(env, { options: { askWorkerKey: async () => answers.shift() } });
        assert.strictEqual(answers.length, 0);
        assert.strictEqual(env.w.startedWith, GOOD);
        assert.strictEqual(result.results.registration.registered, true);
        assert.strictEqual(check(result, 'heartbeat').ok, true, JSON.stringify(result.e2e));
        for (const secret of [BAD, GOOD, 'wrk.x.typo']) assert.ok(!log.includes(secret), 'no key in the log');
    });

    it('A8b: no terminal → not asked, not started, the fix is `doctor --new-key`, .env unchanged', async () => {
        const env = world({ key: BAD });
        const { result } = await run(env);
        assert.ok(!env.w.events.includes('worker'));
        assert.ok(check(result, 'hub-auth').fix.endsWith('animastor doctor --new-key'));
        assert.strictEqual(result.status, 'failed');
        assert.ok(env.fs.readFileSync(`${WORKER_DIR}/.env`).includes(BAD));
    });

    it('A8c: network error, 5xx, missing endpoint → the key is not asked for', async () => {
        for (const [answer, want] of [[null, 'unreachable'], [{ status: 503 }, 'unavailable'], [{ status: 404 }, 'protocol'], [{ status: 401, json: { code: 'worker_auth_failed' } }, 'unavailable']]) {
            const io = { http: { fetchJson: async () => { if (!answer) throw new Error('ETIMEDOUT'); return answer; } } };
            const r = await preflight.ensureWorkerKey(io, { apiUrl: 'https://h/api/v1', token: BAD, ask: async () => assert.fail('asked') });
            assert.strictEqual(r.status, want);
        }
    });
});
