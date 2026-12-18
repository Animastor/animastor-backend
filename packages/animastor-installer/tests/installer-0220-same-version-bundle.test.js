'use strict';

/**
 * Installer 0.2.20 on a node — a worker bundle released WITHOUT a new installer
 * version (worker 3.1.0, IMAGE_REFERENCES §8.1, 18.12.2026).
 *
 * The hub packs the worker bundle into the installer bundle
 * (`animastor-installer/worker/worker/*`); its fingerprint includes the bundle
 * dir, so the published installer sha256 changes while the version stays 0.2.20.
 * doctor/boot of 0.2.20 then:
 *   S1  decides `installer-content` (recorded sha256 ≠ hub sha256) → adopts the
 *       rebuilt installer bundle and re-execs it;
 *   S2  the adopted copy carries bundle 3.1.0 → refreshInstalledWorkerBundle
 *       updates the installed 3.0.1 → 3.1.0 (.env kept);
 *   S3  precondition: with no recorded sha256 (a node installed by curl with
 *       installer < 0.2.18 and never self-updated) nothing is adopted, and the
 *       old local copy keeps bundle 3.0.1 ("current" against its own copy).
 */

const assert = require('assert');
const realFs = require('fs');
const os = require('os');
const path = require('path');

const { createRealIo } = require('../src/installer/engine/io');
const hub = require('../src/installer/engine/hub-self-update');
const engine = require('../src/installer/engine/engine');

const BUNDLE_FILES = ['worker.cjs', 'package.json'];

function writeBundle(dir, version) {
    realFs.mkdirSync(dir, { recursive: true });
    realFs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'animastor-worker', version, private: true }));
    realFs.writeFileSync(path.join(dir, 'worker.cjs'), `// worker ${version}\n`);
}

describe('installer 0.2.20 — a worker bundle rebuilt at the same installer version (worker 3.1.0)', () => {
    let tmp;
    beforeEach(() => { tmp = realFs.mkdtempSync(path.join(os.tmpdir(), 'anim-0220-wb-')); });
    afterEach(() => { realFs.rmSync(tmp, { recursive: true, force: true }); });

    const hubAnswer = { installer: { version: '0.2.20', sha256: 'b'.repeat(64), bytes: 1 }, worker_bundle: { version: '3.1.0', sha256: 'c'.repeat(64), bytes: 1 } };

    it('S1: same installer version, another bundle sha256 than the recorded one → adopt (installer-content)', () => {
        const d = hub.decideHubSelfUpdate({ ownVersion: '0.2.20', bundleVersion: '3.0.1', recorded: { installer_sha256: 'a'.repeat(64) }, hub: hubAnswer });
        assert.strictEqual(d.needed, true);
        assert.deepStrictEqual(d.reasons.map((r) => r.kind), ['installer-content']);
        assert.strictEqual(d.bundle_outdated, true);
    });

    it('S2: the adopted copy carries 3.1.0 → the installed 3.0.1 is updated, .env kept', async () => {
        const adopted = path.join(tmp, 'installer');                // <base>/installer after the self-update
        writeBundle(path.join(adopted, 'worker', 'worker'), '3.1.0');  // hub tar layout animastor-installer/worker/worker/*
        const workerDir = path.join(tmp, 'worker');
        writeBundle(workerDir, '3.0.1');
        realFs.writeFileSync(path.join(workerDir, '.env'), 'WORKER_TYPE=image\n');
        const r = await engine.refreshInstalledWorkerBundle(createRealIo(), {
            workerDir, manifest: { worker_bundle: { files: BUNDLE_FILES } }, repoRoot: adopted, hubUrl: null,
        });
        assert.strictEqual(r.status, 'updated', JSON.stringify(r));
        assert.deepStrictEqual([r.have, r.want], ['3.0.1', '3.1.0']);
        assert.match(realFs.readFileSync(path.join(workerDir, 'worker.cjs'), 'utf8'), /worker 3\.1\.0/);
        assert.strictEqual(realFs.readFileSync(path.join(workerDir, '.env'), 'utf8'), 'WORKER_TYPE=image\n');
    });

    it('S3: no recorded sha256 → nothing adopted; the old local copy keeps 3.0.1', async () => {
        const d = hub.decideHubSelfUpdate({ ownVersion: '0.2.20', bundleVersion: '3.0.1', recorded: null, hub: hubAnswer });
        assert.strictEqual(d.needed, false);
        assert.strictEqual(d.bundle_outdated, true, 'only reported');
        const local = path.join(tmp, 'installer');
        writeBundle(path.join(local, 'worker', 'worker'), '3.0.1');
        const workerDir = path.join(tmp, 'worker');
        writeBundle(workerDir, '3.0.1');
        const r = await engine.refreshInstalledWorkerBundle(createRealIo(), {
            workerDir, manifest: { worker_bundle: { files: BUNDLE_FILES } }, repoRoot: local, hubUrl: 'http://hub.invalid',
        });
        assert.strictEqual(r.status, 'current', 'the local copy wins over the hub version');
    });
});
