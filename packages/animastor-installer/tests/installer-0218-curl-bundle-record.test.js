'use strict';

/**
 * Installer 0.2.18 — a `curl | bash` install records the sha256 of the hub
 * bundle it came from.
 *
 * Fact (17.12.2026, node n-c0ff8487, installed with curl): the hub rebuilt
 * installer 0.2.17 with new manifests; `animastor doctor` kept the old ones,
 * because only the self-update itself wrote install-state `self_update`.
 *
 *  C1  the real `install` command, started the way the hub's script starts it,
 *      over an existing installation → the record; the next doctor sees a
 *      rebuilt bundle of the same version
 *  C2  a new node: no state yet → nothing written; written once it exists
 *  C3  no archive / another version in the persistent copy → no record
 *  C4  the engine keeps the record in install-state
 */

const assert = require('assert');
const crypto = require('crypto');
const realFs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const { createRealIo, createMemoryFs } = require('../src/installer/engine/io');
const { createLogger } = require('../src/installer/engine/logger');
const engine = require('../src/installer/engine/engine');
const hub = require('../src/installer/engine/hub-self-update');
const manifest = require('../src/installer/install-manifest');
const LINUX = require('../src/installer/platform/linux');
const pkg = require('../package.json');

const PKG_ROOT = path.resolve(__dirname, '..');
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

describe('installer 0.2.18 — curl install records the hub bundle', () => {
    let tmp;
    beforeEach(() => { tmp = realFs.mkdtempSync(path.join(os.tmpdir(), 'anim-0218-')); });
    afterEach(() => { realFs.rmSync(tmp, { recursive: true, force: true }); });

    /** <tmp>/dl as the hub's script leaves it: the archive and the unpacked package. */
    function unpacked({ archive = 'bundle bytes' } = {}) {
        const pkgDir = path.join(tmp, 'dl', 'animastor-installer');
        realFs.mkdirSync(pkgDir, { recursive: true });
        for (const f of ['src', 'ai', 'package.json']) realFs.cpSync(path.join(PKG_ROOT, f), path.join(pkgDir, f), { recursive: true });
        if (archive) realFs.writeFileSync(path.join(tmp, 'dl', 'animastor-installer.tar.gz'), archive);
        return pkgDir;
    }
    function state() {
        const statePath = path.join(tmp, 'ComfyUI', '.animastor-installer', 'install-state.json');
        realFs.mkdirSync(path.dirname(statePath), { recursive: true });
        realFs.writeFileSync(statePath, JSON.stringify({
            state_version: 1, mode: 'existing', profiles: ['image/qwen-image'], decisions: {}, artifacts: {}, components: {}, checkpoints: [],
        }));
        return statePath;
    }
    const recordOf = (p) => JSON.parse(realFs.readFileSync(p, 'utf8')).self_update;

    it('C1: install from the unpacked bundle → record → doctor adopts a rebuilt bundle of the same version', function () {
        this.timeout(60000);
        const pkgDir = unpacked();
        const statePath = state();
        const base = path.join(tmp, 'animastor');
        realFs.mkdirSync(path.join(base, 'worker'), { recursive: true });
        // no hub and no terminal: the run stops after the preflight, as an aborted install would
        const run = spawnSync(process.execPath, [path.join(pkgDir, 'src', 'installer', 'cli.js'), 'install',
            '--profile', 'image/qwen-image', '--hub-url', 'http://127.0.0.1:9/gpu', '--state', statePath,
            '--root', path.join(tmp, 'ComfyUI'), '--worker-dir', path.join(base, 'worker'), '--tools-dir', path.join(base, 'tools'),
        ], { env: { PATH: process.env.PATH, HOME: tmp }, input: '', encoding: 'utf8', timeout: 50000, detached: true });
        const rec = recordOf(statePath);
        assert.ok(rec, `no self_update record; output: ${run.stdout}${run.stderr}`);
        assert.strictEqual(rec.installer_sha256, sha('bundle bytes'));
        assert.strictEqual(rec.installer_version, pkg.version);
        assert.ok(rec.manifest_revisions.includes(manifest.loadManifest('image/qwen-image').revision));

        const decide = (hubSha) => hub.decideHubSelfUpdate({
            ownVersion: pkg.version, recorded: rec, hub: { installer: { version: pkg.version, sha256: hubSha } },
        });
        assert.strictEqual(decide(sha('bundle bytes')).needed, false);
        assert.strictEqual(decide(sha('rebuilt')).needed, true);
    });

    it('C2: a new node — no state, nothing written; recorded as soon as the state exists', async () => {
        const pkgDir = unpacked();
        const args = { pkgDir, persistentDir: pkgDir, statePath: path.join(tmp, 'ComfyUI', '.animastor-installer', 'install-state.json') };
        assert.strictEqual(await hub.recordInstalledBundle(createRealIo(), args), false);
        assert.strictEqual(realFs.existsSync(args.statePath), false);
        state();
        assert.strictEqual(await hub.recordInstalledBundle(createRealIo(), args), true);
        assert.strictEqual(recordOf(args.statePath).installer_sha256, sha('bundle bytes'));
    });

    it('C3: no archive (doctor, repo, npm) or an outdated persistent copy → no record', async () => {
        const statePath = state();
        const bare = unpacked({ archive: null });
        assert.strictEqual(await hub.recordInstalledBundle(createRealIo(), { statePath, pkgDir: bare, persistentDir: bare }), false);
        const pkgDir = unpacked();
        const old = path.join(tmp, 'old');
        realFs.mkdirSync(old);
        realFs.writeFileSync(path.join(old, 'package.json'), '{"version":"0.2.1"}');
        assert.strictEqual(await hub.recordInstalledBundle(createRealIo(), { statePath, pkgDir, persistentDir: old }), false);
        assert.strictEqual(recordOf(statePath), undefined);
    });

    it('C4: the engine run after it keeps the record', async () => {
        const ROOT = '/h/ComfyUI';
        const statePath = `${ROOT}/.animastor-installer/install-state.json`;
        const record = { installer_version: pkg.version, installer_sha256: 'a'.repeat(64) };
        const io = {
            fs: createMemoryFs({
                [`${ROOT}/main.py`]: '#',
                [statePath]: JSON.stringify({ state_version: 1, mode: 'existing', profiles: ['image/qwen-image'], decisions: {}, artifacts: {}, components: {}, checkpoints: [], self_update: record }),
            }),
            exec(cmd, args = []) {
                if (/python/.test(cmd) && args[0] === '--version') return { code: 0, stdout: 'Python 3.10.12', stderr: '' };
                return { code: /pgrep|-smi$/.test(cmd) ? 1 : 0, stdout: '2.10.0+cu128', stderr: '' };
            },
            http: { async fetchJson() { return { status: 404, json: null }; }, async fetchText() { return { status: 404, text: '' }; } },
            now: () => 5,
        };
        await engine.runInstallation({
            manifests: [{ ...manifest.loadManifest('image/qwen-image'), dependencies: [], workflows: { artifacts: [] } }], mode: 'existing', io,
            roots: { comfyuiRoot: ROOT, workerDir: null, statePath },
            decisions: { worker_setup: false, workflows: 'none', comfyui_update: 'no' },
            logger: createLogger({ io, quiet: true }), crypto, platformAdapter: LINUX,
            options: { interruptGuard: false, startWorker: false, startComfyui: false, currentUid: 1000, home: '/h', pollIntervalMs: 1, verifyTimeoutMs: 1 },
        });
        const st = JSON.parse(String(io.fs.readFileSync(statePath, 'utf8')));
        assert.strictEqual(st.updated, new Date(5).toISOString(), 'the engine saved the state');
        assert.deepStrictEqual(st.self_update, record);
    });
});
