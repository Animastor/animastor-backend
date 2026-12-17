'use strict';

/**
 * Installer 0.2.17 — hotfix: `animastor doctor` and `animastor boot` died with
 * "fatal: nodeBin is not defined".
 *
 * Fact (05.12.2026, node V100, installer 0.2.16): the curl install passed,
 * then `animastor doctor` → "fatal: nodeBin is not defined".
 * preflightSelfUpdateFromHub passed `nodeBin` to hubSelfUpdate without having
 * it among its parameters (ReferenceError) — on EVERY doctor and boot run.
 * The 0.2.16 tests stubbed the hub layer below / checked the wiring by source
 * text, so the real preflight was never executed from cmdDoctor / cmdBoot.
 *
 *  N1  cmdDoctor runs the REAL preflightSelfUpdateFromHub against a fake hub:
 *      current / updated (re-exec of the adopted CLI) / offline — no throw
 *  N2  cmdBoot the same: current / updated / offline — exit 0, the detached
 *      doctor is started (the adopted CLI when updated), the node binary of
 *      the run is used
 *  N3  any exception inside the self-update is a warning, not a fatal error:
 *      doctor and boot continue with the local version
 *  N4  the version is the current one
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

const HUB = 'https://hub.test/gpu';

describe('installer 0.2.17 hotfix — nodeBin', () => {
    let tmp;
    let savedMarker;
    let savedBoot;
    let savedExitCode;
    let savedHome;
    beforeEach(() => {
        tmp = realFs.mkdtempSync(path.join(os.tmpdir(), 'anim-0217-'));
        // HOME → tmp: nothing of a run under test may reach the real home
        // (~/.local/bin, dotfiles) even when an assertion is about to fail.
        savedHome = process.env.HOME;
        process.env.HOME = tmp;
        savedMarker = process.env[hub.SELF_UPDATE_ENV];
        delete process.env[hub.SELF_UPDATE_ENV];
        savedBoot = process.env.ANIMASTOR_BOOT;
        delete process.env.ANIMASTOR_BOOT;
        savedExitCode = process.exitCode;
    });
    afterEach(() => {
        process.env.HOME = savedHome;
        if (tmp) realFs.rmSync(tmp, { recursive: true, force: true });
        tmp = null;
        if (savedMarker === undefined) delete process.env[hub.SELF_UPDATE_ENV];
        else process.env[hub.SELF_UPDATE_ENV] = savedMarker;
        if (savedBoot === undefined) delete process.env.ANIMASTOR_BOOT;
        else process.env.ANIMASTOR_BOOT = savedBoot;
        process.exitCode = savedExitCode;
    });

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
        return { tgz, sha256, version };
    }

    /**
     * Real fs/exec + a fake hub HTTP layer:
     *   current — the hub serves THIS installer version
     *   updated — the hub serves a newer, downloadable, verified installer
     *   offline — every request fails
     */
    function hubIo(mode) {
        const io = createRealIo();
        const calls = { fetch: [], download: [] };
        const artifact = mode === 'updated' ? makeHubBundle(tmp) : null;
        const installer = mode === 'updated'
            ? { version: artifact.version, sha256: artifact.sha256 }
            : { version: pkg.version, sha256: 'a'.repeat(64) };
        io.http = {
            async fetchJson(url) {
                calls.fetch.push(url);
                if (mode === 'offline') throw new Error('getaddrinfo ENOTFOUND animastor.org');
                if (/\/installer\/sha256$/.test(url)) return { status: 200, json: installer };
                if (/\/worker-bundle\/sha256$/.test(url)) return { status: 200, json: { version: '3.0.1', sha256: 'b'.repeat(64) } };
                return { status: 404, json: null };
            },
            async fetchText() {
                if (mode === 'offline') throw new Error('getaddrinfo ENOTFOUND animastor.org');
                return { status: 404, text: '' };
            },
            async download({ url, dest }) {
                calls.download.push(url);
                if (mode !== 'updated') return { status: 404 };
                realFs.copyFileSync(artifact.tgz, dest);
                return { status: 200 };
            },
        };
        return { io, calls };
    }

    /** A recorded installation in tmp: state with a profile, worker, persistent installer copy. */
    function layout() {
        const base = path.join(tmp, 'animastor');
        const root = path.join(tmp, 'ComfyUI');
        const workerDir = path.join(base, 'worker');
        const toolsDir = path.join(base, 'tools');
        const persistentDir = path.join(base, 'installer');
        const statePath = path.join(root, '.animastor-installer', 'install-state.json');
        realFs.mkdirSync(workerDir, { recursive: true });
        realFs.writeFileSync(path.join(workerDir, 'package.json'), JSON.stringify({ version: '3.0.1' }));
        realFs.mkdirSync(path.join(persistentDir, 'src', 'installer'), { recursive: true });
        realFs.writeFileSync(path.join(persistentDir, 'package.json'), JSON.stringify({ version: pkg.version }));
        realFs.writeFileSync(path.join(persistentDir, 'src', 'installer', 'cli.js'), `// ${pkg.version}`);
        realFs.mkdirSync(path.dirname(statePath), { recursive: true });
        realFs.writeFileSync(statePath, JSON.stringify({
            state_version: 1, created: '2026-11-01T00:00:00.000Z', updated: '2026-11-01T00:00:00.000Z',
            mode: 'existing', profiles: ['audio/qwen-tts'], root,
            decisions: {}, artifacts: {}, components: {}, checkpoints: [],
        }));
        const flags = {
            profiles: [], root, state: statePath, 'worker-dir': workerDir, 'tools-dir': toolsDir,
            'hub-url': HUB, 'boot-log': path.join(base, 'logs', 'bootstrap.log'),
        };
        return { base, root, workerDir, toolsDir, persistentDir, statePath, flags };
    }

    /** Silence console output of the run under test; returns the captured lines. */
    async function quiet(fn) {
        const lines = [];
        const orig = { log: console.log, error: console.error, warn: console.warn };
        const write = process.stdout.write;
        console.log = (...a) => lines.push(a.join(' '));
        console.error = (...a) => lines.push(a.join(' '));
        console.warn = (...a) => lines.push(a.join(' '));
        process.stdout.write = (chunk, ...rest) => { lines.push(String(chunk)); const cb = rest.find((r) => typeof r === 'function'); if (cb) cb(); return true; };
        try {
            return { result: await fn(), lines };
        } finally {
            Object.assign(console, orig);
            process.stdout.write = write;
        }
    }

    function fakeSpawn() {
        const calls = [];
        const spawn = (bin, args, opts) => { calls.push({ bin, args, opts }); return { pid: 4242, unref() {} }; };
        return { spawn, calls };
    }

    // ---------------------------------------------------------------------------
    // N1  cmdDoctor through the real hub preflight
    // ---------------------------------------------------------------------------

    describe('0.2.17 N1 cmdDoctor runs the real hub preflight (no stub)', () => {
        it('N1a: hub current → status current, no download, no re-exec, no throw', async () => {
            const L = layout();
            const { io, calls } = hubIo('current');
            let reexecs = 0;
            const { result } = await quiet(() => cli.cmdDoctor(L.flags, { io, reexec: async () => { reexecs += 1; }, stopAfterHubPreflight: true }));
            assert.strictEqual(result.hubPreflight.status, 'current', JSON.stringify(result.hubPreflight.notes));
            assert.strictEqual(reexecs, 0);
            assert.deepStrictEqual(calls.download, []);
            assert.ok(calls.fetch.some((u) => /\/installer\/sha256$/.test(u)), 'the hub was asked');
        });

        it('N1b: hub newer → verified bundle adopted, the adopted CLI is re-executed', async () => {
            const L = layout();
            const { io, calls } = hubIo('updated');
            const reexecs = [];
            const { result } = await quiet(() => cli.cmdDoctor(L.flags, { io, reexec: async (o) => { reexecs.push(o); return 0; }, stopAfterHubPreflight: true }));
            assert.strictEqual(result.hubPreflight.status, 'updated', JSON.stringify(result.hubPreflight.notes));
            assert.strictEqual(result.reexec, true);
            assert.strictEqual(calls.download.length, 1);
            assert.strictEqual(reexecs.length, 1);
            assert.ok(reexecs[0].cliPath.startsWith(L.persistentDir), reexecs[0].cliPath);
            assert.strictEqual(JSON.parse(realFs.readFileSync(path.join(L.persistentDir, 'package.json'), 'utf8')).version, '0.2.99');
        });

        it('N1c: hub offline → warning, status offline, the local version continues', async () => {
            const L = layout();
            const { io } = hubIo('offline');
            let reexecs = 0;
            const { result, lines } = await quiet(() => cli.cmdDoctor(L.flags, { io, reexec: async () => { reexecs += 1; }, stopAfterHubPreflight: true }));
            assert.strictEqual(result.hubPreflight.status, 'offline');
            assert.strictEqual(reexecs, 0);
            assert.ok(lines.join('\n').includes('not reachable'), lines.join('\n'));
            assert.strictEqual(JSON.parse(realFs.readFileSync(path.join(L.persistentDir, 'package.json'), 'utf8')).version, pkg.version);
        });
    });

    // ---------------------------------------------------------------------------
    // N2  cmdBoot through the real hub preflight
    // ---------------------------------------------------------------------------

    describe('0.2.17 N2 cmdBoot runs the real hub preflight (no stub)', () => {
        for (const mode of ['current', 'offline']) {
            it(`N2 ${mode}: boot exits 0 and detaches the LOCAL doctor with the run's node`, async () => {
                const L = layout();
                const { io } = hubIo(mode);
                const sp = fakeSpawn();
                const { result } = await quiet(() => cli.cmdBoot(L.flags, { io, spawn: sp.spawn, execPath: '/opt/node22/bin/node', cliPath: '/local/cli.js' }));
                assert.strictEqual(result.error, undefined, result.error);
                assert.strictEqual(process.exitCode, 0);
                assert.strictEqual(sp.calls.length, 1);
                assert.strictEqual(sp.calls[0].bin, '/opt/node22/bin/node');
                assert.strictEqual(sp.calls[0].args[0], '/local/cli.js');
                assert.strictEqual(sp.calls[0].opts.env[hub.SELF_UPDATE_ENV], undefined, 'not adopted: the detached doctor checks again');
                const log = realFs.readFileSync(L.flags['boot-log'], 'utf8');
                assert.ok(!/nodeBin is not defined/.test(log), log);
            });
        }

        it('N2 updated: boot exits 0 and detaches the ADOPTED doctor', async () => {
            const L = layout();
            const { io } = hubIo('updated');
            const sp = fakeSpawn();
            const { result } = await quiet(() => cli.cmdBoot(L.flags, { io, spawn: sp.spawn, execPath: process.execPath, cliPath: '/local/cli.js' }));
            assert.strictEqual(result.error, undefined, result.error);
            assert.strictEqual(process.exitCode, 0);
            assert.strictEqual(sp.calls.length, 1);
            assert.ok(sp.calls[0].args[0].startsWith(L.persistentDir), sp.calls[0].args[0]);
            assert.strictEqual(sp.calls[0].opts.env[hub.SELF_UPDATE_ENV], '1');
            assert.ok(/installer 0\.2\.99 adopted/.test(realFs.readFileSync(L.flags['boot-log'], 'utf8')));
        });
    });

    // ---------------------------------------------------------------------------
    // N3  an exception inside the self-update never kills doctor/boot
    // ---------------------------------------------------------------------------

    describe('0.2.17 N3 a throwing self-update is a warning', () => {
        let orig;
        beforeEach(() => {
            orig = hub.hubSelfUpdate;
            hub.hubSelfUpdate = async () => { throw new ReferenceError('nodeBin is not defined'); };
        });
        afterEach(() => { hub.hubSelfUpdate = orig; });

        it('N3a: preflightSelfUpdateFromHub → status failed + warning, no throw', async () => {
            const L = layout();
            const { io } = hubIo('current');
            const { result: res } = await quiet(() => cli.preflightSelfUpdateFromHub(io, { flags: L.flags, hubUrl: HUB }));
            assert.strictEqual(res.status, 'failed');
            assert.strictEqual(res.cliPath, null);
            assert.ok(res.notes.some((n) => n.level === 'warn' && /nodeBin is not defined/.test(n.text) && /continuing with the local installer/.test(n.text)));
        });

        it('N3b: cmdDoctor continues with the local version', async () => {
            const L = layout();
            const { io } = hubIo('current');
            let reexecs = 0;
            const { result } = await quiet(() => cli.cmdDoctor(L.flags, { io, reexec: async () => { reexecs += 1; }, stopAfterHubPreflight: true }));
            assert.strictEqual(result.hubPreflight.status, 'failed');
            assert.strictEqual(reexecs, 0);
        });

        it('N3c: cmdBoot exits 0 and detaches the local doctor', async () => {
            const L = layout();
            const { io } = hubIo('current');
            const sp = fakeSpawn();
            const { result } = await quiet(() => cli.cmdBoot(L.flags, { io, spawn: sp.spawn, execPath: process.execPath, cliPath: '/local/cli.js' }));
            assert.strictEqual(result.error, undefined, result.error);
            assert.strictEqual(process.exitCode, 0);
            assert.strictEqual(sp.calls[0].args[0], '/local/cli.js');
            assert.ok(/hub self-update failed/.test(realFs.readFileSync(L.flags['boot-log'], 'utf8')));
        });
    });

    describe('0.2.17 N4 version', () => {
        it('N4a: the version is 0.2.19', () => {
            assert.strictEqual(pkg.version, '0.2.19');
        });
    });
});
