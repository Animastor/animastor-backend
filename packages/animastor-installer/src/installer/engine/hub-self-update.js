'use strict';

/**
 * Hub self-update (installer 0.2.16).
 *
 * Fact (05.12.2026): after hub v0.4.4 (installer 0.2.15, worker bundle 3.0.1)
 * `animastor doctor --yes --restart-platform-comfy` on a node ran the LOCAL
 * installer 0.2.14 with manifest 2026.11.12-r1 — the node stayed on 0.2.14 and
 * only a repeated curl bootstrap brought 0.2.15, while every report told the
 * user to run `animastor doctor` to update.
 *
 * `preflightSelfUpdate` (0.2.5) brings the management tools and the installed
 * worker bundle to THIS installer's version; it never asks the hub whether THIS
 * installer is old. That question is answered here, FIRST, for `doctor` and
 * `boot`:
 *
 *   GET <hub>/installer/sha256      { version, sha256, bytes }
 *   GET <hub>/worker-bundle/sha256  { version, sha256, bytes, files }
 *
 * and compared with the local installer, the installed worker bundle and the
 * loaded install manifests. A newer hub installer → the hub bundle
 * (`GET <hub>/installer/bundle`) is downloaded, verified against the published
 * sha256, unpacked, and the persistent installer copy (`<base>/installer` —
 * what the `animastor` command runs) is replaced; the caller then re-execs the
 * run in the new version (`doctor`) or detaches the new version (`boot`).
 *
 * The install manifests travel INSIDE that bundle (ai/install-manifests), so
 * their revision is compared there — the hub publishes no separate manifest
 * revision. The hub bundle sha256 is recorded in install-state, so a bundle
 * rebuilt at the SAME installer version (changed manifests) is still adopted on
 * the next run. A `curl | bash` install records it too (0.2.18) — before, only
 * the self-update did, and a node installed with curl never noticed a rebuilt
 * bundle of the same version (17.12.2026, node n-c0ff8487).
 *
 * Honest failure modes (never a half-installed update):
 *   - offline / 5xx / missing endpoint → `offline`: doctor and boot continue
 *     with the local version and SAY SO;
 *   - a local installer NEWER than the hub → never downgraded;
 *   - a sha256 mismatch, an unexpected layout or an unwritable tools dir →
 *     `failed`: the running version continues, the persistent copy is untouched.
 */

const os = require('os');
const path = require('path');

const management = require('../management');
const stateStore = require('./state');
const worker = require('./worker');
const { compareVersions } = require('../compatibility-resolver');

/** Endpoints the hub publishes versions/checksums at. */
const HUB_ROUTES = Object.freeze({
    installer: '/installer/sha256',
    installer_bundle: '/installer/bundle',
    worker_bundle: '/worker-bundle/sha256',
});

/** Set for the re-executed run: its version was just adopted, no second check. */
const SELF_UPDATE_ENV = 'ANIMASTOR_SELF_UPDATE';

/** The archive name in the hub's bootstrap script (animastor-gpu-hub bootstrap.js). */
const BOOTSTRAP_ARCHIVE = 'animastor-installer.tar.gz';

const TIMEOUT_MS = 15000;

/** The repo-checkout / bundled package root of a CLI file (…/src/installer/cli.js). */
function packageRootOf(cliPath) {
    return path.resolve(path.dirname(cliPath || __filename), '..', '..');
}

function hubBase(hubUrl) {
    return String(hubUrl || '').replace(/\/+$/, '');
}

/**
 * What the hub publishes about its installer and worker bundle.
 * A network error, a 5xx or a missing endpoint is `offline` — it says nothing
 * about the versions, so nothing is updated from it.
 * @returns {Promise<{ status: 'ok'|'partial'|'offline', hub_url: string|null,
 *   installer: {version: string, sha256: string|null, bytes: number|null}|null,
 *   worker_bundle: {version: string, sha256: string|null, bytes: number|null}|null,
 *   reason: string|null }>}
 */
async function fetchHubVersions(io, { hubUrl, timeoutMs = TIMEOUT_MS } = {}) {
    const base = hubBase(hubUrl);
    const out = { status: 'offline', hub_url: base || null, installer: null, worker_bundle: null, reason: null };
    if (!base) { out.reason = 'no hub URL'; return out; }
    if (!io.http || typeof io.http.fetchJson !== 'function') {
        out.reason = 'the io layer cannot reach the hub';
        return out;
    }
    const fetchOne = async (route) => {
        try {
            const res = await io.http.fetchJson(`${base}${route}`, { signal: AbortSignal.timeout(timeoutMs) });
            if (!res || res.status !== 200) return { ok: false, reason: `${route} answered HTTP ${res && res.status}` };
            const json = res.json || {};
            if (typeof json.version !== 'string' || !json.version) return { ok: false, reason: `${route} published no version` };
            return {
                ok: true,
                version: json.version,
                sha256: typeof json.sha256 === 'string' && /^[0-9a-f]{64}$/i.test(json.sha256) ? json.sha256.toLowerCase() : null,
                bytes: typeof json.bytes === 'number' ? json.bytes : null,
            };
        } catch (err) {
            return { ok: false, reason: `${route} is not reachable: ${err && err.message ? err.message : err}` };
        }
    };
    const [installer, bundle] = await Promise.all([fetchOne(HUB_ROUTES.installer), fetchOne(HUB_ROUTES.worker_bundle)]);
    if (installer.ok) out.installer = { version: installer.version, sha256: installer.sha256, bytes: installer.bytes };
    if (bundle.ok) out.worker_bundle = { version: bundle.version, sha256: bundle.sha256, bytes: bundle.bytes };
    const reasons = [installer.reason, bundle.reason].filter(Boolean);
    if (installer.ok && bundle.ok) out.status = 'ok';
    else if (installer.ok || bundle.ok) out.status = 'partial';
    else { out.status = 'offline'; out.reason = reasons.join('; ') || 'the hub is not reachable'; }
    return out;
}

/** Every `revision` of the manifests in <pkgDir>/ai/install-manifests (sorted, unique). */
function readManifestRevisions(io, pkgDir) {
    const root = path.join(pkgDir, 'ai', 'install-manifests');
    const revisions = [];
    const walk = (dir) => {
        let names = [];
        try { names = io.fs.readdirSync(dir); } catch (_) { return; }
        for (const name of names.sort()) {
            const full = path.join(dir, name);
            if (io.fs.isDirectory(full)) { walk(full); continue; }
            if (!name.endsWith('.json')) continue;
            try {
                const json = JSON.parse(String(io.fs.readFileSync(full, 'utf8')));
                if (json && typeof json.revision === 'string' && json.revision) revisions.push(json.revision);
            } catch (_) { /* an unreadable manifest says nothing about the revision */ }
        }
    };
    walk(root);
    return Array.from(new Set(revisions)).sort();
}

/** Version + manifest revisions of an unpacked installer package. */
function readBundleInfo(io, pkgDir) {
    let version = null;
    try { version = JSON.parse(String(io.fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8'))).version || null; } catch (_) { version = null; }
    const revisions = readManifestRevisions(io, pkgDir);
    return { version, manifest_revisions: revisions, manifest_revision: revisions[0] || null };
}

/** Local manifests of this installation (revisions of the recorded profiles). */
function localManifestRevisions(manifests) {
    return Array.from(new Set((manifests || []).map((m) => m && m.revision).filter(Boolean))).sort();
}

/** Recorded outcome of the last hub self-update (install-state `self_update`). */
function readRecordedSelfUpdate(io, statePath) {
    if (!statePath) return null;
    const st = stateStore.loadState(io, statePath);
    return st && st.self_update && typeof st.self_update === 'object' ? st.self_update : null;
}

/** Remember which hub installer (version + sha256) this installation adopted. */
function recordSelfUpdate(io, statePath, info) {
    if (!statePath) return false;
    const st = stateStore.loadState(io, statePath);
    if (!st) return false; // no recorded installation — doctor creates none
    st.self_update = {
        installer_version: info.installer_version || null,
        installer_sha256: info.installer_sha256 || null,
        manifest_revision: info.manifest_revision || null,
        manifest_revisions: info.manifest_revisions || [],
        worker_bundle_version: info.worker_bundle_version || null,
        updated_at: new Date(io.now ? io.now() : Date.now()).toISOString(),
    };
    stateStore.saveState(io, statePath, st, io.now || Date.now);
    return true;
}

/**
 * The installer that came from the hub's `curl | bash` script: remember the
 * sha256 of its bundle, as the self-update does. The script verifies the
 * archive and unpacks it next to itself (<tmp>/animastor-installer.tar.gz and
 * <tmp>/animastor-installer/), so the hash is taken from the bytes this
 * process really runs from. Anything else (doctor from the persistent copy, a
 * repo checkout, npm) has no archive there and records nothing.
 * Advisory: never throws. No-op until install-state exists.
 * @returns {Promise<boolean>} true when the record was written
 */
async function recordInstalledBundle(io, { statePath, pkgDir, persistentDir, workerBundleVersion = null } = {}) {
    try {
        if (!statePath || !pkgDir || !persistentDir) return false;
        const archive = path.join(path.dirname(pkgDir), BOOTSTRAP_ARCHIVE);
        if (!io.fs.existsSync(archive)) return false;
        // the record describes the copy `animastor` runs: not updated → not recorded
        const info = readBundleInfo(io, pkgDir);
        if (!info.version || readBundleInfo(io, persistentDir).version !== info.version) return false;
        return recordSelfUpdate(io, statePath, {
            installer_version: info.version,
            installer_sha256: String(await io.hashFile(archive)).toLowerCase(),
            manifest_revision: info.manifest_revision,
            manifest_revisions: info.manifest_revisions,
            worker_bundle_version: workerBundleVersion,
        });
    } catch (_) {
        return false;
    }
}

/**
 * Pure decision: is this installation behind the hub?
 *
 *   installer  — the hub publishes a NEWER installer version → adopt it;
 *                an OLDER hub version than the local one is never a downgrade;
 *   content    — same version, but the hub bundle sha256 differs from the one
 *                this installation adopted → the hub rebuilt the bundle (its
 *                manifests changed) → adopt it;
 *   bundle     — an installed worker bundle behind the hub is reported;
 *                it is refreshed by preflightSelfUpdate / the engine (the
 *                installer bundle carries the same files), not by a second
 *                installer download.
 *
 * @returns {{ needed: boolean, reasons: Array<{kind: string, have: *|null, want: *|null}>,
 *   warnings: string[], bundle_outdated: boolean }}
 */
function decideHubSelfUpdate({ ownVersion = null, bundleVersion = null, manifestRevisions = [], recorded = null, hub = null } = {}) {
    const out = { needed: false, reasons: [], warnings: [], bundle_outdated: false };
    const hubInstaller = hub && hub.installer ? hub.installer : null;
    if (!hubInstaller || !hubInstaller.version) {
        out.warnings.push('the hub did not publish an installer version — nothing can be compared');
        return out;
    }
    const cmp = ownVersion ? compareVersions(hubInstaller.version, ownVersion) : 1;
    if (cmp > 0) {
        out.needed = true;
        out.reasons.push({ kind: 'installer', have: ownVersion, want: hubInstaller.version });
    } else if (cmp < 0) {
        out.warnings.push(`the local installer ${ownVersion} is newer than the hub's ${hubInstaller.version} — left as is (an installer is never downgraded)`);
    } else if (recorded && recorded.installer_sha256 && hubInstaller.sha256
        && String(recorded.installer_sha256) !== String(hubInstaller.sha256)) {
        // same version, different bundle: rebuilt with other manifests
        out.needed = true;
        out.reasons.push({ kind: 'installer-content', have: String(recorded.installer_sha256).slice(0, 12), want: String(hubInstaller.sha256).slice(0, 12) });
    }
    const hubBundle = hub && hub.worker_bundle ? hub.worker_bundle : null;
    if (hubBundle && hubBundle.version && bundleVersion && hubBundle.version !== bundleVersion) {
        out.bundle_outdated = true;
    }
    return out;
}

/**
 * Download the hub installer bundle, verify the published sha256, unpack it.
 * The caller owns `tmpDir` (persist first, then remove it).
 * @returns {Promise<{ ok: boolean, pkgDir?: string, tmpDir?: string, version?: string|null,
 *   manifest_revisions?: string[], manifest_revision?: string|null, sha256?: string, reason?: string }>}
 */
async function applyHubSelfUpdate(io, { hubUrl, hub, tmpRoot = null } = {}) {
    const base = hubBase(hubUrl);
    const expected = hub && hub.installer ? hub.installer.sha256 : null;
    if (!base) return { ok: false, reason: 'no hub URL' };
    if (!expected) return { ok: false, reason: 'the hub published no installer sha256 — refusing an unverified installer' };
    if (!io.http || typeof io.http.download !== 'function' || typeof io.hashFile !== 'function' || typeof io.exec !== 'function') {
        return { ok: false, reason: 'the io layer cannot download and unpack the hub installer' };
    }
    const tmpDir = path.join(tmpRoot || os.tmpdir(), `animastor-installer-${process.pid}-${Date.now()}`);
    const tarPath = path.join(tmpDir, 'installer-bundle.tar.gz');
    try {
        io.fs.mkdirSync(tmpDir, { recursive: true });
        const dl = await io.http.download({ url: `${base}${HUB_ROUTES.installer_bundle}`, dest: tarPath });
        if (!dl || dl.status !== 200) {
            return { ok: false, tmpDir, reason: `installer bundle download failed (HTTP ${dl && dl.status})` };
        }
        const actual = await io.hashFile(tarPath);
        if (String(actual).toLowerCase() !== String(expected).toLowerCase()) {
            return { ok: false, tmpDir, reason: `installer bundle sha256 mismatch (expected ${String(expected).slice(0, 12)}…, got ${String(actual).slice(0, 12)}…) — the download was NOT used` };
        }
        const untar = io.exec('tar', ['-xzf', tarPath, '-C', tmpDir]);
        if (!untar || untar.code !== 0) {
            return { ok: false, tmpDir, reason: `installer bundle unpack failed: ${String((untar && (untar.stderr || untar.error)) || '').slice(-200)}` };
        }
        const pkgDir = path.join(tmpDir, 'animastor-installer');
        const cli = path.join(pkgDir, 'src', 'installer', 'cli.js');
        if (!io.fs.isDirectory(pkgDir) || !io.fs.existsSync(cli)) {
            return { ok: false, tmpDir, reason: 'installer bundle layout unexpected (animastor-installer/src/installer/cli.js missing)' };
        }
        const info = readBundleInfo(io, pkgDir);
        if (!info.version) return { ok: false, tmpDir, reason: 'installer bundle carries no package.json version' };
        return { ok: true, pkgDir, tmpDir, version: info.version, manifest_revisions: info.manifest_revisions, manifest_revision: info.manifest_revision, sha256: String(actual).toLowerCase() };
    } catch (err) {
        return { ok: false, tmpDir, reason: `installer bundle fetch failed: ${err && err.message ? err.message : err}` };
    } finally {
        try { if (io.fs.existsSync(tarPath)) io.fs.unlinkSync(tarPath); } catch (_) { /* best effort */ }
    }
}

/** Human line for the version comparison (doctor/boot prints it). */
function versionsLine({ ownVersion, bundleVersion, manifestRevisions = [], hub }) {
    const hubInstaller = hub && hub.installer ? hub.installer.version : 'unknown';
    const hubBundle = hub && hub.worker_bundle ? hub.worker_bundle.version : 'unknown';
    const manifests = manifestRevisions.length > 0 ? manifestRevisions.join(', ') : 'unknown';
    return `hub: installer ${hubInstaller}, worker bundle ${hubBundle}; local: installer ${ownVersion || 'unknown'}, worker bundle ${bundleVersion || 'unknown'}, manifests ${manifests}`;
}

/**
 * The whole check: hub versions → decision → download/verify/unpack → replace
 * the persistent installer copy → record the adopted sha256 in install-state.
 * Never throws; never leaves a half-installed update behind.
 *
 * @returns {Promise<{ status: 'skipped'|'current'|'offline'|'updated'|'failed',
 *   reason: string|null, hub: object|null, decision: object|null,
 *   notes: Array<{level: 'info'|'warn', text: string}>,
 *   cliPath: string|null, version: string|null, manifest_revision: string|null }>}
 */
async function hubSelfUpdate(io, {
    hubUrl, ownVersion = null, bundleVersion = null, manifests = [], statePath = null,
    persistentDir, timeoutMs = TIMEOUT_MS, tmpRoot = null, record = true,
} = {}) {
    const notes = [];
    const result = { status: 'skipped', reason: null, hub: null, decision: null, notes, cliPath: null, version: null, manifest_revision: null };
    const manifestRevisions = localManifestRevisions(manifests);
    if (!persistentDir) {
        result.reason = 'no persistent installer directory';
        notes.push({ level: 'warn', text: `hub self-update skipped: ${result.reason}` });
        return result;
    }
    const hub = await fetchHubVersions(io, { hubUrl, timeoutMs });
    result.hub = hub;
    if (hub.status === 'offline') {
        result.status = 'offline';
        result.reason = hub.reason;
        notes.push({ level: 'warn', text: `the hub ${hub.hub_url || ''} is not reachable (${hub.reason}) — continuing with the local installer ${ownVersion || 'unknown'} and worker bundle ${bundleVersion || 'unknown'}; nothing was updated` });
        return result;
    }
    const recorded = readRecordedSelfUpdate(io, statePath);
    const decision = decideHubSelfUpdate({ ownVersion, bundleVersion, manifestRevisions, recorded, hub });
    result.decision = decision;
    notes.push({ level: 'info', text: versionsLine({ ownVersion, bundleVersion, manifestRevisions, hub }) });
    for (const w of decision.warnings) notes.push({ level: 'warn', text: w });
    if (hub.status === 'partial' && !(hub.installer && hub.installer.version)) {
        result.status = 'failed';
        result.reason = hub.reason || 'the hub did not publish an installer version';
        notes.push({ level: 'warn', text: `hub self-update skipped: ${result.reason} — continuing with the local installer ${ownVersion || 'unknown'}` });
        return result;
    }
    if (decision.bundle_outdated) {
        notes.push({ level: 'info', text: `worker bundle ${bundleVersion} → ${hub.worker_bundle.version} is updated by the install preflight (the hub installer bundle carries the same files)` });
    }
    if (!decision.needed) {
        result.status = 'current';
        result.reason = decision.warnings.length > 0 ? decision.warnings[0] : null;
        return result;
    }

    const applied = await applyHubSelfUpdate(io, { hubUrl, hub, tmpRoot });
    if (!applied.ok) {
        if (applied.tmpDir) { try { io.fs.rmSync(applied.tmpDir, { recursive: true, force: true }); } catch (_) { /* best effort */ } }
        result.status = 'failed';
        result.reason = applied.reason;
        notes.push({ level: 'warn', text: `hub self-update failed: ${applied.reason} — continuing with the local installer ${ownVersion || 'unknown'}` });
        return result;
    }
    let cliPath = null;
    try {
        cliPath = management.persistInstaller(io, { srcRoot: applied.pkgDir, destRoot: persistentDir });
    } catch (err) {
        result.status = 'failed';
        result.reason = `the persistent installer copy ${persistentDir} could not be replaced: ${err.message}`;
        notes.push({ level: 'warn', text: `hub self-update failed: ${result.reason} — continuing with the local installer ${ownVersion || 'unknown'}` });
        return result;
    } finally {
        try { io.fs.rmSync(applied.tmpDir, { recursive: true, force: true }); } catch (_) { /* best effort */ }
    }
    result.status = 'updated';
    result.cliPath = cliPath;
    result.version = applied.version;
    result.manifest_revision = applied.manifest_revision;
    if (record) {
        recordSelfUpdate(io, statePath, {
            installer_version: applied.version,
            installer_sha256: applied.sha256,
            manifest_revision: applied.manifest_revision,
            manifest_revisions: applied.manifest_revisions,
            worker_bundle_version: hub.worker_bundle ? hub.worker_bundle.version : null,
        });
    }
    const why = decision.reasons.map((r) => (r.kind === 'installer'
        ? `installer ${r.have || 'unknown'} → ${r.want}`
        : `the hub rebuilt installer ${applied.version} (suite sha256 ${r.have}… → ${r.want}…, its manifests changed)`));
    notes.push({ level: 'info', text: `installer updated: ${why.join('; ')}` });
    if (applied.manifest_revision && !manifestRevisions.includes(applied.manifest_revision)) {
        notes.push({ level: 'info', text: `install manifests ${manifestRevisions.join(', ') || 'unknown'} → ${applied.manifest_revisions.join(', ')}` });
    }
    return result;
}

module.exports = {
    HUB_ROUTES,
    SELF_UPDATE_ENV,
    TIMEOUT_MS,
    packageRootOf,
    fetchHubVersions,
    readManifestRevisions,
    readBundleInfo,
    localManifestRevisions,
    readRecordedSelfUpdate,
    recordSelfUpdate,
    recordInstalledBundle,
    decideHubSelfUpdate,
    applyHubSelfUpdate,
    versionsLine,
    hubSelfUpdate,
};
