'use strict';

/**
 * Installer 0.2.16 — doctor/boot update the installer itself from the hub.
 *
 * Fact (05.12.2026): after hub v0.4.4 (installer 0.2.15, worker bundle 3.0.1)
 * `animastor doctor --yes --restart-platform-comfy` on the voice-ref node ran
 * the local installer 0.2.14 with manifest 2026.11.12-r1 — the node stayed on
 * 0.2.14; only a repeated curl bootstrap installed 0.2.15. Up to 0.2.15
 * `preflightSelfUpdate` brought the tools/bundle to the version of the RUNNING
 * installer and never asked the hub about that installer.
 *
 *  H1  fetchHubVersions: /installer/sha256 + /worker-bundle/sha256 → versions;
 *      any failure → offline (no version, nothing updated)
 *  H2  decideHubSelfUpdate: newer hub → adopt; older hub → never a downgrade;
 *      same version + another bundle sha256 (recorded) → adopt (manifests changed)
 *  H3  applyHubSelfUpdate: the bundle sha256 is verified and the layout checked
 *  H4  hubSelfUpdate: download → verify → unpack → replace the persistent copy
 *      → record the adopted sha256; the manifests revision is compared
 *  H5  offline / failed update: the local version continues, a warning says so,
 *      the persistent copy and install-state are untouched
 *  H6  wiring: cmdInstall (doctor) runs the hub preflight BEFORE the banner,
 *      the preflight and every early result, and re-execs the adopted version;
 *      cmdBoot awaits it and detaches `doctor --yes` of the adopted version
 *  H7  no loop: --no-self-update / ANIMASTOR_SELF_UPDATE skip the check
 */

const assert = require('assert');
const realFs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const { createRealIo } = require('../src/installer/engine/io');
const hub = require('../src/installer/engine/hub-self-update');
const cli = require('../src/installer/cli');
const pkg = require('../package.json');

const CLI = path.join(__dirname, '..', 'src', 'installer', 'cli.js');

let tmp;
function mkTmp() {
    tmp = realFs.mkdtempSync(path.join(os.tmpdir(), 'anim-0216-'));
    return tmp;
}
function rmTmp() {
    if (tmp) realFs.rmSync(tmp, { recursive: true, force: true });
    tmp = null;
}

/** A real tar.gz shaped like the hub installer bundle (/installer/bundle). */
function makeHubBundle(dir, { version = '0.2.99', revision = '2026.12.05-r1' } = {}) {
    const src = path.join(dir, 'bundle-src', 'animastor-installer');
    realFs.mkdirSync(path.join(src, 'src', 'installer'), { recursive: true });
    realFs.mkdirSync(path.join(src, 'ai', 'install-manifests', 'audio'), { recursive: true });
    realFs.writeFileSync(path.join(src, 'package.json'), JSON.stringify({ name: '@animastor/installer', version, private: true }));
    realFs.writeFileSync(path.join(src, 'src', 'installer', 'cli.js'), `// installer ${version}\n`);
    realFs.writeFileSync(path.join(src, 'ai', 'install-manifests', 'audio', 'qwen-tts.json'), JSON.stringify({ revision, profile: { id: 'audio/qwen-tts' } }));
    const tgz = path.join(dir, `installer-${version}.tar.gz`);
    execFileSync('tar', ['-czf', tgz, '-C', path.join(dir, 'bundle-src'), 'animastor-installer']);
    const sha256 = execFileSync('sha256sum', [tgz]).toString().split(/\s+/)[0];
    return { tgz, sha256, version, revision };
}

/** Real fs + a stubbed HTTP layer (the hub) and a counting download. */
function hubIo({ installer = null, bundle = null, fail = false, download = null } = {}) {
    const io = createRealIo();
    const calls = { fetch: [], download: [] };
    io.http = {
        async fetchJson(url) {
            calls.fetch.push(url);
            if (fail) throw new Error('getaddrinfo ENOTFOUND animastor.org');
            if (/\/installer\/sha256$/.test(url)) return { status: installer ? 200 : 404, json: installer };
            if (/\/worker-bundle\/sha256$/.test(url)) return { status: bundle ? 200 : 404, json: bundle };
            return { status: 404, json: null };
        },
        async download({ url, dest }) {
            calls.download.push(url);
            if (!download) return { status: 404 };
            return download({ url, dest });
        },
    };
    return { io, calls };
}

function installState(statePath) {
    const base = path.dirname(statePath);
    realFs.mkdirSync(base, { recursive: true });
    realFs.writeFileSync(statePath, JSON.stringify({
        state_version: 1, created: '2026-11-01T00:00:00.000Z', updated: '2026-11-01T00:00:00.000Z',
        mode: 'existing', profiles: ['audio/qwen-tts'], root: path.join(base, '..'),
        decisions: {}, artifacts: {}, components: {}, checkpoints: [],
    }));
}

const MANIFEST = { revision: '2026.11.12-r1', profile: { id: 'audio/qwen-tts' } };

// ---------------------------------------------------------------------------
// H1  hub versions
// ---------------------------------------------------------------------------

describe('0.2.16 H1 hub versions', () => {
    it('H1a: both checksum endpoints → versions, sha256 and bytes', async () => {
        const { io, calls } = hubIo({
            installer: { version: '0.2.16', sha256: 'a'.repeat(64), bytes: 260868 },
            bundle: { version: '3.0.1', sha256: 'b'.repeat(64), bytes: 100 },
        });
        const res = await hub.fetchHubVersions(io, { hubUrl: 'https://hub.test/gpu/' });
        assert.strictEqual(res.status, 'ok');
        assert.strictEqual(res.installer.version, '0.2.16');
        assert.strictEqual(res.worker_bundle.version, '3.0.1');
        assert.deepStrictEqual(calls.fetch, ['https://hub.test/gpu/installer/sha256', 'https://hub.test/gpu/worker-bundle/sha256']);
    });

    it('H1b: an unreachable hub → offline with the reason, no version invented', async () => {
        const { io } = hubIo({ fail: true });
        const res = await hub.fetchHubVersions(io, { hubUrl: 'https://hub.test/gpu' });
        assert.strictEqual(res.status, 'offline');
        assert.strictEqual(res.installer, null);
        assert.ok(/not reachable/.test(res.reason), res.reason);
    });

    it('H1c: only the worker bundle endpoint answers → partial (no installer version)', async () => {
        const { io } = hubIo({ bundle: { version: '3.0.1', sha256: 'b'.repeat(64) } });
        const res = await hub.fetchHubVersions(io, { hubUrl: 'https://hub.test/gpu' });
        assert.strictEqual(res.status, 'partial');
        assert.strictEqual(res.installer, null);
        assert.strictEqual(res.worker_bundle.version, '3.0.1');
    });
});

// ---------------------------------------------------------------------------
// H2  decision
// ---------------------------------------------------------------------------

describe('0.2.16 H2 decision', () => {
    const hubMeta = (iv, sha = 'a'.repeat(64), bv = '3.0.1') => ({
        status: 'ok',
        installer: { version: iv, sha256: sha },
        worker_bundle: { version: bv, sha256: 'b'.repeat(64) },
    });

    it('H2a: the hub serves a newer installer → adopt (the 05.12 case: 0.2.14 vs 0.2.15)', () => {
        const d = hub.decideHubSelfUpdate({ ownVersion: '0.2.14', bundleVersion: '3.0.1', hub: hubMeta('0.2.15') });
        assert.strictEqual(d.needed, true);
        assert.deepStrictEqual(d.reasons, [{ kind: 'installer', have: '0.2.14', want: '0.2.15' }]);
    });

    it('H2b: same version → nothing to do', () => {
        const d = hub.decideHubSelfUpdate({ ownVersion: '0.2.16', bundleVersion: '3.0.1', hub: hubMeta('0.2.16') });
        assert.strictEqual(d.needed, false);
        assert.deepStrictEqual(d.reasons, []);
        assert.deepStrictEqual(d.warnings, []);
    });

    it('H2c: a LOCAL installer newer than the hub is never downgraded', () => {
        const d = hub.decideHubSelfUpdate({ ownVersion: '0.2.17', bundleVersion: '3.0.1', hub: hubMeta('0.2.16') });
        assert.strictEqual(d.needed, false);
        assert.strictEqual(d.warnings.length, 1);
        assert.ok(/never downgraded/.test(d.warnings[0]), d.warnings[0]);
    });

    it('H2d: same version, another bundle sha256 than the recorded one → adopt (the hub rebuilt the bundle: other manifests)', () => {
        const recorded = { installer_version: '0.2.16', installer_sha256: 'c'.repeat(64), manifest_revision: '2026.11.12-r1' };
        const d = hub.decideHubSelfUpdate({ ownVersion: '0.2.16', bundleVersion: '3.0.1', recorded, hub: hubMeta('0.2.16', 'd'.repeat(64)) });
        assert.strictEqual(d.needed, true);
        assert.strictEqual(d.reasons[0].kind, 'installer-content');
    });

    it('H2e: same version and the recorded sha256 → nothing to do', () => {
        const sha = 'a'.repeat(64);
        const recorded = { installer_version: '0.2.16', installer_sha256: sha };
        const d = hub.decideHubSelfUpdate({ ownVersion: '0.2.16', bundleVersion: '3.0.1', recorded, hub: hubMeta('0.2.16', sha) });
        assert.strictEqual(d.needed, false);
    });

    it('H2f: an installed worker bundle behind the hub is reported, not a second installer download', () => {
        const d = hub.decideHubSelfUpdate({ ownVersion: '0.2.16', bundleVersion: '3.0.0', hub: hubMeta('0.2.16') });
        assert.strictEqual(d.needed, false);
        assert.strictEqual(d.bundle_outdated, true);
    });
});

// ---------------------------------------------------------------------------
// H3/H4  download, verify, unpack, adopt
// ---------------------------------------------------------------------------

describe('0.2.16 H3 verified download + H4 adoption', () => {
    beforeEach(() => mkTmp());
    afterEach(() => rmTmp());

    function layout() {
        const home = tmp;
        const base = path.join(home, 'animastor');
        const workerDir = path.join(base, 'worker');
        const toolsDir = path.join(base, 'tools');
        const persistentDir = path.join(base, 'installer');
        const statePath = path.join(home, 'ComfyUI', '.animastor-installer', 'install-state.json');
        realFs.mkdirSync(workerDir, { recursive: true });
        realFs.writeFileSync(path.join(workerDir, 'worker.cjs'), '// worker');
        realFs.writeFileSync(path.join(workerDir, 'package.json'), JSON.stringify({ version: '3.0.1' }));
        // the node runs installer 0.2.14 from the persistent copy
        realFs.mkdirSync(path.join(persistentDir, 'src', 'installer'), { recursive: true });
        realFs.writeFileSync(path.join(persistentDir, 'package.json'), JSON.stringify({ version: '0.2.14' }));
        realFs.writeFileSync(path.join(persistentDir, 'src', 'installer', 'cli.js'), '// 0.2.14');
        installState(statePath);
        return { home, base, workerDir, toolsDir, persistentDir, statePath };
    }

    it('H3a: a sha256 mismatch is refused — nothing is unpacked or installed', async () => {
        const L = layout();
        const artifact = makeHubBundle(tmp);
        const bad = 'f'.repeat(64);
        const { io } = hubIo({
            installer: { version: artifact.version, sha256: bad },
            bundle: { version: '3.0.1', sha256: 'b'.repeat(64) },
            download: ({ dest }) => { realFs.copyFileSync(artifact.tgz, dest); return { status: 200 }; },
        });
        const res = await hub.applyHubSelfUpdate(io, { hubUrl: 'https://hub.test/gpu', hub: await hub.fetchHubVersions(io, { hubUrl: 'https://hub.test/gpu' }), tmpRoot: tmp });
        assert.strictEqual(res.ok, false);
        assert.ok(/sha256 mismatch/.test(res.reason), res.reason);
        assert.strictEqual(JSON.parse(realFs.readFileSync(path.join(L.persistentDir, 'package.json'), 'utf8')).version, '0.2.14');
    });

    it('H4a: newer hub installer → verified bundle replaces the persistent copy, sha256 recorded, manifests compared', async () => {
        const L = layout();
        const artifact = makeHubBundle(tmp, { version: '0.2.15', revision: '2026.12.05-r1' });
        let fetchedHub = null;
        const { io } = hubIo({
            installer: { version: artifact.version, sha256: artifact.sha256 },
            bundle: { version: '3.0.1', sha256: 'b'.repeat(64) },
            download: ({ dest }) => { realFs.copyFileSync(artifact.tgz, dest); return { status: 200 }; },
        });
        fetchedHub = await hub.fetchHubVersions(io, { hubUrl: 'https://hub.test/gpu' });
        const res = await hub.hubSelfUpdate(io, {
            hubUrl: 'https://hub.test/gpu', ownVersion: '0.2.14', bundleVersion: '3.0.1',
            manifests: [MANIFEST], statePath: L.statePath, persistentDir: L.persistentDir, tmpRoot: tmp,
        });
        assert.strictEqual(res.status, 'updated', res.notes.map((n) => n.text).join('\n'));
        assert.strictEqual(res.version, '0.2.15');
        assert.strictEqual(res.manifest_revision, '2026.12.05-r1');
        assert.ok(res.cliPath && realFs.existsSync(res.cliPath), 'the adopted CLI exists');
        assert.ok(res.cliPath.startsWith(L.persistentDir), res.cliPath);
        assert.strictEqual(JSON.parse(realFs.readFileSync(path.join(L.persistentDir, 'package.json'), 'utf8')).version, '0.2.15');
        const text = res.notes.map((n) => `${n.level}: ${n.text}`).join('\n');
        assert.ok(/installer updated: installer 0\.2\.14 → 0\.2\.15/.test(text), text);
        assert.ok(/install manifests 2026\.11\.12-r1 → 2026\.12\.05-r1/.test(text), text);
        const st = JSON.parse(realFs.readFileSync(L.statePath, 'utf8'));
        assert.strictEqual(st.self_update.installer_version, '0.2.15');
        assert.strictEqual(st.self_update.installer_sha256, artifact.sha256);
        assert.strictEqual(st.self_update.manifest_revision, '2026.12.05-r1');
        // the temp workspace is gone — only the persistent copy remains (the
        // tools of the adopted version are written by preflightSelfUpdate next)
        assert.deepStrictEqual(realFs.readdirSync(path.join(L.base)).sort(), ['installer', 'worker'].sort());
        assert.ok(fetchedHub.status === 'ok');
    });

    it('H4b: nothing is downloaded when the versions match', async () => {
        const L = layout();
        const { io, calls } = hubIo({
            installer: { version: '0.2.14', sha256: 'a'.repeat(64) },
            bundle: { version: '3.0.1', sha256: 'b'.repeat(64) },
        });
        const res = await hub.hubSelfUpdate(io, {
            hubUrl: 'https://hub.test/gpu', ownVersion: '0.2.14', bundleVersion: '3.0.1',
            manifests: [MANIFEST], statePath: L.statePath, persistentDir: L.persistentDir, tmpRoot: tmp,
        });
        assert.strictEqual(res.status, 'current');
        assert.deepStrictEqual(calls.download, []);
    });
});

// ---------------------------------------------------------------------------
// H5  offline / failure: the local version continues
// ---------------------------------------------------------------------------

describe('0.2.16 H5 offline and failure keep the local version', () => {
    beforeEach(() => mkTmp());
    afterEach(() => rmTmp());

    function layout() {
        const base = path.join(tmp, 'animastor');
        const persistentDir = path.join(base, 'installer');
        const statePath = path.join(tmp, 'ComfyUI', '.animastor-installer', 'install-state.json');
        realFs.mkdirSync(path.join(persistentDir, 'src', 'installer'), { recursive: true });
        realFs.writeFileSync(path.join(persistentDir, 'package.json'), JSON.stringify({ version: '0.2.14' }));
        realFs.writeFileSync(path.join(persistentDir, 'src', 'installer', 'cli.js'), '// 0.2.14');
        installState(statePath);
        return { base, persistentDir, statePath };
    }

    it('H5a: the hub is unreachable → warning, status offline, local copy and state untouched', async () => {
        const L = layout();
        const { io, calls } = hubIo({ fail: true });
        const res = await hub.hubSelfUpdate(io, {
            hubUrl: 'https://hub.test/gpu', ownVersion: '0.2.14', bundleVersion: '3.0.1',
            manifests: [MANIFEST], statePath: L.statePath, persistentDir: L.persistentDir,
        });
        assert.strictEqual(res.status, 'offline');
        assert.deepStrictEqual(calls.download, []);
        const warn = res.notes.filter((n) => n.level === 'warn').map((n) => n.text).join('\n');
        assert.ok(/not reachable/.test(warn), warn);
        assert.ok(/nothing was updated/.test(warn), warn);
        assert.ok(/local installer 0\.2\.14/.test(warn), warn);
        assert.strictEqual(JSON.parse(realFs.readFileSync(path.join(L.persistentDir, 'package.json'), 'utf8')).version, '0.2.14');
        assert.strictEqual(JSON.parse(realFs.readFileSync(L.statePath, 'utf8')).self_update, undefined);
    });

    it('H5b: a failed download → status failed, warning, the running version continues', async () => {
        const L = layout();
        const { io } = hubIo({
            installer: { version: '0.2.15', sha256: 'a'.repeat(64) },
            bundle: { version: '3.0.1', sha256: 'b'.repeat(64) },
            download: () => ({ status: 500 }),
        });
        const res = await hub.hubSelfUpdate(io, {
            hubUrl: 'https://hub.test/gpu', ownVersion: '0.2.14', bundleVersion: '3.0.1',
            manifests: [MANIFEST], statePath: L.statePath, persistentDir: L.persistentDir, tmpRoot: tmp,
        });
        assert.strictEqual(res.status, 'failed');
        assert.ok(/HTTP 500/.test(res.reason), res.reason);
        assert.ok(res.notes.some((n) => n.level === 'warn' && /continuing with the local installer 0\.2\.14/.test(n.text)));
        assert.strictEqual(JSON.parse(realFs.readFileSync(path.join(L.persistentDir, 'package.json'), 'utf8')).version, '0.2.14');
    });
});

// ---------------------------------------------------------------------------
// H6 wiring: doctor first, boot before the detach
// ---------------------------------------------------------------------------

describe('0.2.16 H6 wiring in cmdInstall/cmdBoot', () => {
    it('H6a: doctor runs the hub preflight before the banner, the tools preflight and every early result', () => {
        const src = realFs.readFileSync(CLI, 'utf8');
        const body = src.slice(src.indexOf('async function cmdInstall('), src.indexOf('function installOptions('));
        const hubAt = body.indexOf('await preflightSelfUpdateFromHub(realIo');
        assert.ok(hubAt > 0, 'the hub preflight is called in cmdInstall');
        for (const marker of ["const hubVersion = doctor", 'renderBanner(', 'await preflightSelfUpdate(realIo', 'platformComfyGate(realIo', 'platformNodeDepsGate(realIo', 'runHostGates(realIo', 'printResult(', 'printFinal(', 'runInstallation(']) {
            const at = body.indexOf(marker);
            assert.ok(at > hubAt, `${marker} comes after the hub preflight`);
        }
        const reexecAt = body.indexOf('await reexec({ cliPath: selfUpdate.cliPath');
        assert.ok(reexecAt > hubAt, 'the adopted version runs the command line');
        const guard = body.slice(Math.max(0, hubAt - 200), hubAt + 60);
        assert.ok(/doctor && !dryRun/.test(guard), guard);
    });

    it('H6b: cmdBoot awaits the hub preflight and detaches `doctor --yes` of the adopted version', () => {
        const src = realFs.readFileSync(CLI, 'utf8');
        const body = src.slice(src.indexOf('async function cmdBoot('), src.indexOf('/** This installer\'s version (package.json next to src/). */'));
        const hubAt = body.indexOf('await preflightSelfUpdateFromHub(io');
        assert.ok(hubAt > 0, 'boot checks the hub');
        assert.ok(body.indexOf("bootChildArgs(flags, { cliPath: childCli })") > hubAt, 'the child uses the adopted CLI');
        assert.ok(/childCli = selfUpdate\.cliPath/.test(body), 'the adopted CLI replaces the child CLI');
        assert.ok(/SELF_UPDATE_ENV\]: '1'/.test(body), 'the detached doctor does not repeat the check');
    });

    it('H6c: reexecCli starts the adopted CLI with the same argv, same stdio and the no-loop marker', async () => {
        const calls = [];
        const status = await cli.reexecCli({
            cliPath: '/base/installer/src/installer/cli.js',
            argv: ['node', 'cli.js', 'doctor', '--yes', '--restart-platform-comfy'],
            nodeBin: '/usr/bin/node',
            spawn: (bin, args, opts) => {
                calls.push({ bin, args, opts });
                return { on: (ev, fn) => { if (ev === 'exit') setTimeout(() => fn(0, null), 0); } };
            },
            exit: (code) => { calls.push({ exit: code }); },
            env: { PATH: '/usr/bin' },
        });
        assert.strictEqual(status, 0);
        assert.deepStrictEqual(calls[0].args, ['/base/installer/src/installer/cli.js', 'doctor', '--yes', '--restart-platform-comfy']);
        assert.strictEqual(calls[0].opts.stdio, 'inherit');
        assert.strictEqual(calls[0].opts.env[hub.SELF_UPDATE_ENV], '1');
        assert.deepStrictEqual(calls.find((c) => c.exit !== undefined), { exit: 0 });
    });
});

// ---------------------------------------------------------------------------
// H7  no loop / opt-out
// ---------------------------------------------------------------------------

describe('0.2.16 H7 no loop, opt-out', () => {
    it('H7a: --no-self-update and the re-exec marker skip the check entirely', async () => {
        const io = createRealIo();
        let asked = 0;
        io.http = { async fetchJson() { asked += 1; return { status: 404, json: null }; } };
        const off = await cli.preflightSelfUpdateFromHub(io, { flags: { 'no-self-update': true }, hubUrl: 'https://hub.test/gpu' });
        assert.strictEqual(off.status, 'skipped');
        const prev = process.env[hub.SELF_UPDATE_ENV];
        process.env[hub.SELF_UPDATE_ENV] = '1';
        try {
            const marker = await cli.preflightSelfUpdateFromHub(io, { flags: {}, hubUrl: 'https://hub.test/gpu' });
            assert.strictEqual(marker.status, 'skipped');
        } finally {
            if (prev === undefined) delete process.env[hub.SELF_UPDATE_ENV];
            else process.env[hub.SELF_UPDATE_ENV] = prev;
        }
        assert.strictEqual(asked, 0, 'no request is made');
    });

    it('H7b: `--no-self-update` is a known option of this version', () => {
        const parsed = cli.parseArgs(['node', 'cli.js', 'doctor', '--no-self-update']);
        assert.deepStrictEqual(parsed.errors, []);
        assert.strictEqual(parsed.flags['no-self-update'], true);
    });

    it('H7c: the version is 0.2.18 (manifest image/qwen-image-edit r5)', () => {
        assert.strictEqual(pkg.version, '0.2.18');
    });
});
