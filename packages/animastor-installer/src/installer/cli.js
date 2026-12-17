#!/usr/bin/env node
'use strict';

/**
 * Animastor GPU Worker Installer CLI — Phase 2.
 *
 * Usage:
 *   animastor-installer detect     [--root PATH] [--worker-dir PATH]
 *   animastor-installer plan       --profile P[,P2] [--mode managed|existing|shared] [--root PATH]
 *   animastor-installer install    --profile P[,P2] [--mode ...] [--root PATH] [--yes] [--dry-run] [--worker-dir PATH] [--hub-url URL]
 *                                  [--start-comfy] [--comfy-port N] [--start-worker]
 *                                  [--accept-reference-runtime]
 *   animastor-installer verify     [--profile P[,P2]] [--root PATH] [--worker-dir PATH] [--hub-url URL]
 *   animastor-installer resume
 *   animastor-installer uninstall  [--all] [--yes] [--dry-run] [--state PATH] [--home PATH]
 *   animastor-installer start | stop | status | logs [-f] [--lines N] | doctor [--new-key] [--wait-job-ms N] [--force]
 *   animastor-installer boot       (node startup script: detaches `doctor --yes`, exits 0 at once)
 *                                  (what the `animastor` command in PATH runs)
 *
 * Flags:
 *   --profile P        Generation profile id (repeatable or comma-separated)
 *   --mode MODE        managed | existing | shared (default: existing when a ComfyUI
 *                      is found — in ~/ComfyUI or as a running process — else managed)
 *   --root PATH        ComfyUI root directory (default: ~/ComfyUI)
 *   --worker-dir PATH  Worker bundle directory (default: ~/animastor/worker)
 *   --hub-url URL      GPU Hub base URL (default: https://animastor.org/gpu)
 *   --repo-root PATH   Animastor repo root (default: derived from cli.js location)
 *   --state PATH       Install state file path
 *   --yes              Auto-confirm all prompts
 *   --dry-run          Show plan only; never perform real changes
 *   --all              uninstall: full uninstall (everything recorded in the manifest)
 *   --wait-job-ms N    install/doctor: when the worker must be restarted (its .env or bundle
 *                      changed) but is busy with a task, wait up to N ms for the task to
 *                      finish (default 600000); still busy → FAILED, exit 1
 *   --force            install/doctor: restart the worker for a changed configuration even
 *                      when it is busy (the task's result is lost)
 *   --no-self-update   doctor/boot: skip the hub version check (an OFFLINE run does it
 *                      automatically: it never waits for an unreachable hub)
 */

const fs = require('fs');
const path = require('path');

const { createRealIo, createDryRunIo } = require('./engine/io');
const { createLogger } = require('./engine/logger');
const { createTermRenderer } = require('./engine/term');
const platforms = require('./platform');
const probeMod = require('./engine/probe');
const { probeEnvironment, renderDetection } = probeMod;
const { runInstallation, loadResumableState, renderResumeSummary } = require('./engine/engine');
const prereq = require('./engine/prereq');
const stateStore = require('./engine/state');
const management = require('./management');
const resolver = require('./compatibility-resolver');
const { buildInstallPlan, renderPlanText, planNeedsPythonRuntime } = require('./install-plan');
const manifest = require('./install-manifest');
const uninstaller = require('./uninstaller');
const { createPrompt, NoTerminalError } = require('./engine/tty');
const { renderBanner, renderFinalSummary, foreignRestartNote } = require('./engine/summary');
const fixes = require('./engine/fixes');
const workerMod = require('./engine/worker');
const comfyuiMod = require('./engine/comfyui');
const comfyOwner = require('./engine/comfy-owner');
const nodeDeps = require('./engine/node-deps');
const pydepsMod = require('./engine/pydeps');
const overridesMod = require('./engine/overrides');
const downloader = require('./engine/downloader');
const { resolveRepoBundleDir } = require('./worker-bundle-source');
const engineMod = require('./engine/engine');
const hubSelfUpdateMod = require('./engine/hub-self-update');

// ---------------------------------------------------------------------------
// Paths (platform-specific defaults; the platform adapter owns them)
// ---------------------------------------------------------------------------

const CLI_ROOT = path.resolve(__dirname, '..', '..');
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..', '..');

/**
 * The platform adapter is auto-detected ONCE at CLI startup. An unsupported
 * host (e.g. macOS) fails here — clearly, early, before any side effect —
 * instead of somewhere inside a Linux-only code path.
 * (Resolution is silent; support notices are printed by main().)
 */
function bootPlatform() {
    return platforms.resolveRuntime();
}

const PLATFORM_RUNTIME = bootPlatform();
const PLATFORM_ADAPTER = PLATFORM_RUNTIME.adapter;

/** Support notices: preview platform / experimental deployment. */
function printPlatformNotices() {
    if (!PLATFORM_ADAPTER.productionReady) {
        console.error('=========================================================================');
        console.error(`  PREVIEW PLATFORM: ${PLATFORM_ADAPTER.displayName}`);
        console.error(`  ${PLATFORM_ADAPTER.previewNotice || 'This platform is not production-supported yet.'}`);
        console.error('=========================================================================');
    }
    if (PLATFORM_RUNTIME.deployment === 'docker' && !PLATFORM_RUNTIME.deploymentAdapter.productionReady) {
        console.error(`[notice] docker deployment detected (${PLATFORM_RUNTIME.deploymentAdapter.displayName}) — experimental, NOT production-supported yet.`);
    }
}

/** Home directory, respecting the platform's env variable. */
function homeDir() {
    return process.env[PLATFORM_ADAPTER.HOME_ENV]
        || require('os').homedir();
}

const DEFAULT_ROOT = PLATFORM_ADAPTER.defaultRoot(homeDir());
const DEFAULT_WORKER_DIR = PLATFORM_ADAPTER.defaultWorkerDir(homeDir());
const DEFAULT_HUB_URL = 'https://animastor.org/gpu';

// ---------------------------------------------------------------------------
// Argument parsing
// ---------------------------------------------------------------------------

const BOOLEAN_FLAGS = ['yes', 'dry-run', 'resume', 'start-comfy', 'start-worker', 'no-start-comfy', 'no-start-worker', 'all', 'accept-reference-runtime', 'accept-runtime-change', 'install-tools', 'no-tools', 'new-key', 'follow', 'no-fix', 'restart-platform-comfy', 'no-restart-platform-comfy', 'accept-node-deps-overrides', 'force', 'no-self-update', 'help'];

/**
 * Every option that takes a value. Installer 0.2.5: an option that is in
 * neither list is an ERROR (exit 2) — installer 0.2.3 silently swallowed
 * `doctor --restart-platform-comfy` (a flag it did not know) and ran a plain
 * doctor, which printed the same fix again (live E2E 02.11).
 */
const VALUE_FLAGS = ['profile', 'mode', 'root', 'worker-dir', 'hub-url', 'repo-root', 'state', 'tools-dir',
    'comfy-port', 'comfy-wait-ms', 'verify-timeout-ms', 'port', 'lines', 'history-max', 'home', 'boot-log', 'wait-job-ms'];

/** Commands main() dispatches. */
const COMMANDS = ['detect', 'plan', 'install', 'verify', 'validate', 'resume', 'uninstall', 'start', 'stop', 'status',
    'logs', 'doctor', 'boot', 'monitor', 'reboot-worker', 'reboot-comfyui'];

/** Exit code of a command line the CLI does not understand. */
const USAGE_EXIT = 2;

function parseArgs(argv) {
    const args = argv.slice(2);
    const parsed = { command: null, profiles: [], flags: {}, errors: [] };
    const positional = [];
    for (let i = 0; i < args.length; i++) {
        const a = args[i];
        if (a.startsWith('--')) {
            let key = a.slice(2);
            let inline = null;
            const eq = key.indexOf('=');
            if (eq > 0) { inline = key.slice(eq + 1); key = key.slice(0, eq); }
            if (BOOLEAN_FLAGS.includes(key)) {
                if (inline !== null) parsed.errors.push(`option --${key} takes no value (got --${key}=${inline})`);
                parsed.flags[key] = true;
            } else if (VALUE_FLAGS.includes(key)) {
                let val = inline;
                if (val === null) {
                    const next = args[i + 1];
                    if (next === undefined || (next.startsWith('--') && next.length > 2)) {
                        parsed.errors.push(`option --${key} needs a value`);
                        val = '';
                    } else {
                        val = next;
                        i += 1;
                    }
                }
                parsed.flags[key] = val;
            } else {
                parsed.errors.push(`unknown option --${key}`);
            }
        } else if (a === '-f') {
            parsed.flags.follow = true;
        } else if (a === '-y') {
            parsed.flags.yes = true;
        } else if (a === '-h') {
            parsed.flags.help = true;
        } else if (a.startsWith('-') && a.length > 1) {
            parsed.errors.push(`unknown option ${a}`);
        } else {
            positional.push(a);
        }
    }
    const wj = parsed.flags['wait-job-ms'];
    if (wj !== undefined && wj !== '' && !(/^\d+$/.test(String(wj)))) {
        parsed.errors.push(`option --wait-job-ms needs a number of milliseconds >= 0 (got ${wj})`);
    }
    parsed.command = positional[0] || null;
    if (positional.length > 1) parsed.errors.push(`unexpected argument(s): ${positional.slice(1).join(' ')}`);
    // An unknown COMMAND keeps its old behaviour: usage + exit 1 (main()).
    parsed.unknownCommand = parsed.command !== null && !COMMANDS.includes(parsed.command);
    const profileFlag = parsed.flags.profile || '';
    if (profileFlag) {
        parsed.profiles = profileFlag.split(',').map((s) => s.trim()).filter(Boolean);
    }
    // Normalize: every cmd* receives `flags` and reads flags.profiles
    parsed.flags.profiles = parsed.profiles;
    return parsed;
}

function resolveRoot(flags) {
    return flags.root || DEFAULT_ROOT;
}

function resolveWorkerDir(flags) {
    return flags['worker-dir'] || DEFAULT_WORKER_DIR;
}

function resolveHubUrl(flags) {
    return flags['hub-url'] || DEFAULT_HUB_URL;
}

/**
 * Root that holds the bundled worker files and workflows. In the hub
 * installer tarball that is the unpacked `animastor-installer/` itself
 * (worker/worker/, backend/ai/workflows/ next to src/); in a repo checkout
 * it is the repository root. (The tarball case used to resolve OUTSIDE the
 * unpacked bundle, so the bundled worker could never be found.)
 */
function resolveRepoRoot(flags) {
    if (flags['repo-root']) return flags['repo-root'];
    if (resolveRepoBundleDir(fs, CLI_ROOT)) return CLI_ROOT;
    return REPO_ROOT;
}

function resolveStatePath(flags) {
    return flags.state || path.join(resolveRoot(flags), '.animastor-installer', 'install-state.json');
}

/**
 * Management tools install directory: next to the worker/runtime
 * (<workerDir parent>/tools, e.g. ~/animastor/tools). Overridable.
 */
function resolveToolsDir(flags) {
    return flags['tools-dir'] || path.join(path.dirname(resolveWorkerDir(flags)), 'tools');
}

/**
 * Resolve the management runtime targets for the tool subcommands
 * (status / monitor / reboot-*). Explicit flags win over the install state;
 * a missing worker dir falls back to the documented default layout.
 */
function managementTargets(io, flags) {
    const targets = management.resolveTargets(io, {
        statePath: resolveStatePath(flags),
        root: flags.root || null,
        workerDir: flags['worker-dir'] || null,
        port: flags.port ? Number(flags.port) : null,
    });
    if (!targets.workerDir) targets.workerDir = DEFAULT_WORKER_DIR;
    return targets;
}

/**
 * Shared ownership guard for every management command: blocks a sudo run
 * against a user-owned installation and any cross-tenant access (same rules
 * as the installer gates). Prints the violations and sets the exit code.
 * @returns {boolean} true when access is allowed
 */
function guardManagementAccess(io, targets) {
    const access = management.checkAccess(io, targets);
    if (!access.ok) {
        console.error('Management tools stopped because of an ownership mismatch:');
        for (const v of access.violations) console.error(`  ${v.message}`);
        process.exitCode = 1;
        return false;
    }
    return true;
}

/**
 * Management-tools decision: explicit flags win; a decision recorded by a
 * previous run is kept (tools are part of the installation state and are
 * refreshed idempotently); otherwise ask / default to Yes (interactive runs
 * prompt "Install command-line management tools?").
 */
async function resolveToolsDecision({ flags, prompt = null, prior = null }) {
    if (flags['no-tools']) return false;
    if (flags['install-tools']) return true;
    if (prior === true || prior === false) return prior;
    if (prompt) return prompt.confirm('Install command-line management tools?');
    return true; // non-interactive default: tools are part of a normal installation
}

function priorToolsDecision(io, statePath) {
    const st = statePath ? stateStore.loadState(io, statePath) : null;
    return st && st.decisions && typeof st.decisions.install_management_tools === 'boolean'
        ? st.decisions.install_management_tools
        : null;
}

/**
 * Host gates that run BEFORE any heavy change (plan execution, venv, clone,
 * model downloads): Python venv/ensurepip/pip prerequisites and ownership
 * mixing (sudo vs. normal user). On failure prints the exact remediation
 * and exits — the installer never ploughs on into an unrecoverable state.
 */
async function runHostGates(realIo, { paths, dryRun = false, stateUid = null, venvDir = null, needVenv = true, prompt = null, yes = false, log = null }) {
    const uid = prereq.currentUid();
    const ownership = prereq.checkOwnership(realIo, {
        paths,
        home: prereq.currentHome(),
        currentUid: uid,
        stateUid,
    });
    if (!ownership.ok) {
        console.error('\nInstallation stopped because of an ownership mismatch:');
        for (const v of ownership.violations) console.error(`  ${v.message}`);
        console.error('\nDo not mix sudo and normal-user installs in the same home directory.');
        process.exit(1);
    }
    if (dryRun) return;
    // Only what the plan will ACTUALLY use is checked: a working `existing`
    // ComfyUI with every model/node present never touches a venv, so a
    // missing python3.X-venv must not block (or be installed for) nothing.
    if (!needVenv) return;
    const gateOpts = { python: 'python3', deep: true, existingVenvDir: venvDir };
    const gate = prereq.checkPythonPrerequisites(realIo, gateOpts);
    if (gate.ok) return;
    // root / passwordless sudo: install the package on consent and CONTINUE
    // in this same run ("Install python3.12-venv now? [Y/n]"); --yes installs
    // without asking. Without the privileges the exact command is printed.
    const resolved = await prereq.resolveHostPrerequisite(realIo, {
        failure: gate.failure, opts: gateOpts, prompt, yes, log,
    });
    if (resolved.ok) {
        console.log(`✓ ${resolved.installed.packages.join(' ')} installed — continuing`);
        return;
    }
    console.error('');
    for (const line of prereq.renderRemediation(resolved.failure)) console.error(line);
    if (resolved.install && resolved.install.message) console.error(resolved.install.message);
    process.exit(1);
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

/**
 * Resolve the environment against the manifests and build the install plan —
 * the ONLY call shape that produces a plan in the CLI. The plan is ALWAYS
 * built from a freshly resolved report passed under the `report` key, so
 * buildInstallPlan can never be invoked with a missing/undefined report.
 * The plan is re-derived after the interactive prompts because decisions
 * change it; the report is re-resolved at the same time (single source).
 */
function resolveAndPlan({ manifests, env, mode, decisions }) {
    const report = resolver.resolveInstallation({ manifests, environment: env, mode });
    const plan = buildInstallPlan({ report, manifests, decisions });
    return { report, plan };
}

/**
 * Same as resolveAndPlan, plus the real download size of incomplete model
 * repos (ModelScope listing) so the plan shows exactly what will be
 * downloaded. Network failures leave the size unknown.
 */
async function resolveAndPlanWithSizes({ io, manifests, env, mode, decisions }) {
    const report = resolver.resolveInstallation({ manifests, environment: env, mode });
    try { await downloader.annotateMissingModelSizes(io, report, manifests); } catch (_) { /* size unknown */ }
    const plan = buildInstallPlan({ report, manifests, decisions });
    return { report, plan };
}

/**
 * The question asked for a plan step. Component lists are already printed
 * in the plan (Missing/Actions) — list-type questions get one short line
 * instead of a second copy of the menu; context questions (ComfyUI version
 * decisions) are shown in full because the plan does not contain them.
 */
function stepQuestion(step) {
    switch (step.id) {
        case 'custom-nodes': return 'Install the missing custom node(s) listed above?';
        case 'models': return 'Download the missing model file(s) listed above?';
        case 'workflows': return 'Install the optional profile workflows (not required for Animastor)?';
        case 'worker-setup': return 'Install and configure the Animastor worker (listed above)?';
        default: return String(step.prompt.question).replace(/\n\n+/g, '\n');
    }
}

/** Versions shown in the banner. Hub/bootstrap versions come from the bootstrap env. */
function bannerVersions(manifests, flags, { hub = null } = {}) {
    const pkg = require('../../package.json');
    let worker = process.env.ANIMASTOR_WORKER_BUNDLE_VERSION || null;
    if (!worker) {
        const dir = resolveRepoBundleDir(fs, resolveRepoRoot(flags));
        if (dir) worker = workerMod.readPkgVersion({ fs: { readFileSync: fs.readFileSync } }, dir);
    }
    return {
        installer: pkg.version,
        worker,
        profile: manifests.map((m) => m.profile.id).join(' + '),
        profileRevision: manifests.length === 1 ? manifests[0].revision : null,
        hub: process.env.ANIMASTOR_HUB_VERSION || hub || null,
        bootstrap: process.env.ANIMASTOR_BOOTSTRAP_VERSION || null,
        platform: `${PLATFORM_RUNTIME.platform}/${PLATFORM_RUNTIME.deployment}`,
    };
}

/** Absolute path of the `animastor` command of this installation. */
function toolCommandPath(flags) {
    const linkDir = management.defaultLinkDir();
    if (linkDir) {
        const link = path.join(linkDir, 'animastor');
        if (fs.existsSync(link)) return link;
    }
    return path.join(resolveToolsDir(flags), 'animastor');
}

/**
 * Hub version for the banner. The bootstrap exports ANIMASTOR_HUB_VERSION;
 * the install state remembers it; otherwise the hub is asked: GET
 * <hub>/health (when it publishes a version) or the served installer script,
 * whose `export ANIMASTOR_HUB_VERSION="…"` line is exactly what a fresh
 * install receives. Never "hub unknown" while the hub is reachable.
 */
async function detectHubVersion(io, hubUrl, { known = null } = {}) {
    if (known) return String(known);
    const base = String(hubUrl || '').replace(/\/$/, '');
    if (!base || !io.http) return null;
    try {
        const health = await io.http.fetchJson(`${base}/health`);
        if (health && health.status === 200 && health.json && health.json.version) return String(health.json.version);
    } catch (_) { /* older hub without a version field */ }
    try {
        const res = await io.http.fetchText(`${base}/installer`);
        const text = res && res.status === 200 ? String(res.text || res.body || '') : '';
        const m = /ANIMASTOR_HUB_VERSION="?([0-9][^"\n]*)"?/.exec(text);
        if (m) return m[1].trim();
    } catch (_) { /* offline — the banner falls back to "unknown" */ }
    return null;
}

/**
 * Decisions of a previous run that are reused as the STARTING point of this
 * one: a re-run does not ask again about steps the user already answered
 * (optional workflows declined once stay declined — also for `doctor --yes`
 * on every boot). Secret-related facts are never stored, so nothing leaked
 * can be reused here.
 */
const REUSED_DECISION_KEYS = ['comfyui_update', 'install_custom_nodes', 'install_models', 'workflows', 'worker_setup', 'accept_reference_runtime', 'accept_runtime_change'];
function priorReusableDecisions(state) {
    const out = {};
    const d = state && state.decisions;
    if (!d) return out;
    for (const k of REUSED_DECISION_KEYS) if (d[k] !== undefined) out[k] = d[k];
    return out;
}

/**
 * Recorded answers that apply to THIS run (0.2.13). A recorded "no" to REQUIRED
 * files (models, custom nodes) is kept only by `doctor --yes` / boot — the
 * unattended path never downloads behind the user's back. Everywhere else it
 * is forgotten: the question is asked again (`install --yes` answers yes).
 * Before, one "no" made every later run list "Download model …" and skip it.
 */
function applicableDecisions(state, { doctor = false, yes = false } = {}) {
    const out = priorReusableDecisions(state);
    if (doctor && yes) return out;
    for (const k of ['install_models', 'install_custom_nodes']) if (out[k] === false || out[k] === 'no') delete out[k];
    return out;
}

/**
 * The boot script (`animastor doctor --yes`, no TTY): one line of output and
 * an exit code, nothing else. `ANIMASTOR_BOOT=1` forces it on a TTY too.
 */
function isBootRun(flags, doctor) {
    if (!doctor || flags.yes !== true) return false;
    if (process.env.ANIMASTOR_BOOT === '1') return true;
    return !process.stdout.isTTY;
}

/** Host packages the boot path must restore when the image dropped them. */
function missingRequiredHostPackages(io) {
    const out = [];
    if (!probeMod.pickNodeBinary(io)) out.push('nodejs');
    return out;
}

/**
 * Should this run wait for the platform's ComfyUI before anything else?
 * (installer 0.2.3) Yes when a wait is configured, no verified foreign
 * instance answers yet, and either nothing runs at all or the recorded
 * installation says the ComfyUI belongs to the platform (type A) — the
 * latter holds even when some other main.py is visible, so the worker is
 * never started before the platform's ComfyUI answers.
 */
function shouldWaitForPlatformComfy({ waitMs, instance, state }) {
    if (!(waitMs > 0) || !instance || instance.owner === 'foreign') return false;
    // Type B (installer 0.2.4): the installer created this ComfyUI and starts
    // it itself — there is no platform instance to wait for (with the 600 s
    // default of `animastor boot` that would be ten idle minutes).
    const owned = !!(state && state.components && state.components.comfyui && state.components.comfyui.owned);
    if (owned && !comfyOwner.platformOwnedByRecord(state)) return false;
    return instance.owner === 'none' || comfyOwner.platformOwnedByRecord(state);
}

/**
 * The boot gate (installer 0.2.3): wait for the platform's ComfyUI when
 * shouldWaitForPlatformComfy() says so — progress in the log every 30 s —
 * and decide whether the run may continue.
 * @returns {Promise<{ instance: object, waited: object|null, failed: boolean }>}
 */
async function platformComfyGate(io, { state = null, root = null, waitMs = 0, instance = null, logger = null, sleep = null, intervalMs = 3000, progressMs = 30000 } = {}) {
    let inst = instance || await comfyOwner.resolveComfyOwner(io, { state, root });
    if (!shouldWaitForPlatformComfy({ waitMs, instance: inst, state })) return { instance: inst, waited: null, failed: false };
    const info = (line) => { if (logger) logger.info(line); };
    info(`waiting up to ${Math.round(waitMs / 1000)} s for the platform's ComfyUI (process + GET /system_stats)`);
    const waited = await comfyOwner.waitForPlatformComfyUI(io, {
        state, root, timeoutMs: waitMs, intervalMs, progressMs, sleep, onProgress: info,
    });
    inst = waited.instance;
    if (waited.ok) {
        info(`the platform's ComfyUI answers at ${inst.url} (pid ${inst.pid}, after ${Math.round(waited.waited_ms / 1000)} s)`);
        return { instance: inst, waited, failed: false };
    }
    // Nobody will start a ComfyUI for this installation (type A / existing):
    // stop here instead of wiring the worker to the previous boot's address.
    const failed = comfyOwner.platformOwnedByRecord(state) || inst.mode === 'existing';
    if (failed && logger) logger.error(comfyOwner.platformComfyMissingReason(waited.waited_ms, waited.last_seen));
    return { instance: inst, waited, failed };
}

/**
 * Type A, the platform's ComfyUI never came up within --comfy-wait-ms: the
 * result is FAILED with one cause and one fix; the engine (worker start,
 * .env rewrite) does not run, so the worker is never started against the
 * address of a previous boot.
 */
function platformComfyMissingResult({ waited, tool, mode }) {
    const reason = comfyOwner.platformComfyMissingReason(waited.waited_ms, waited.last_seen);
    return {
        status: 'failed',
        mode,
        warnings: [],
        blocked: [],
        verification: null,
        results: { comfy_owner: { owner: 'none', mode, url: null }, worker: [] },
        e2e: engineMod.platformComfyMissingChecks({ reason, tool }),
    };
}

/**
 * May this run restart the PLATFORM's ComfyUI (installer 0.2.4)? An
 * explicit flag wins, then the recorded answer (install-state
 * installer_options.restartPlatformComfy), then the boot default: yes on
 * type A — the node is unattended and nothing else brings the node classes
 * back. An interactive run without a record asks (default Yes) and records
 * the answer. A plain `--yes` is NOT consent to stop a process the installer
 * does not own (installer 0.2.5 ADR): it needs the flag, a recorded yes, or
 * the boot run.
 * @returns {{ allowed: boolean|null, source: 'flag'|'state'|'boot'|'unset' }}
 */
function restartPlatformComfyDecision(flags, state, { boot = false } = {}) {
    if (flags['restart-platform-comfy']) return { allowed: true, source: 'flag' };
    if (flags['no-restart-platform-comfy']) return { allowed: false, source: 'flag' };
    const rec = state && state.installer_options ? state.installer_options.restartPlatformComfy : undefined;
    if (rec === true || rec === false) return { allowed: rec, source: 'state' };
    if (boot) return { allowed: true, source: 'boot' };
    return { allowed: null, source: 'unset' };
}

const RESTART_PLATFORM_QUESTION = 'When the custom-node dependencies have to be (re)installed, may animastor (also `animastor boot`) restart the platform\'s ComfyUI with the same command line so the nodes load?';

/**
 * The custom-node dependency gate for a ComfyUI that the PLATFORM runs
 * (type A; installer 0.2.4, persistence + restart reworked in 0.2.5):
 *
 *   1. the pip requirements of every required profile node are checked in
 *      the Python of the running main.py — with the persistent overlay
 *      (~/animastor/pydeps, engine/pydeps.js) in front of sys.path, exactly
 *      as ComfyUI sees it after the generated prestartup script;
 *   2. missing ones are installed (boot / --yes / --restart-platform-comfy:
 *      no question; interactive: one question that also records the restart
 *      option) INTO THE OVERLAY — it lives in /home and survives a node
 *      restart; only when the overlay is impossible (old ComfyUI without
 *      prestartup scripts, no venv module) into the platform Python as in
 *      0.2.4 (lost with a restart — boot reinstalls them);
 *   3. the running ComfyUI loads new packages only on a restart: when the
 *      node classes are not in its /object_info and restarting the
 *      platform's ComfyUI is allowed, it is restarted with the same command
 *      line, cwd and environment (node-deps restartForeignComfyUI).
 * @returns {Promise<{ instance, checked: boolean, installed: string[], restarted: boolean, pid_changed: boolean, failed: boolean, reason: string|null, fix?: string, record: object, persistence: object|null, prestartup: object|null }>}
 */
/**
 * Compare the overlay with the platform Python and log every replacement
 * (installer 0.2.6): "[i] <pkg> platform X → overlay Y (needed by <node>)",
 * a major change as a warning. Null when the comparison itself failed.
 * @returns {{ overrides: object[], conflicts: object[] }|null}
 */
function overridesStep(io, { python, sitePackages, root, manifests = [], otherManifests = [], info, warn }) {
    const all = [...(manifests || []), ...(otherManifests || [])];
    const nodes = overridesMod.nodesOfProfiles(io, { root, manifests: all });
    const raw = overridesMod.inspectOverlay(io, { python, sitePackages, root, nodes });
    if (!raw.ok) {
        warn(`overlay version comparison failed: ${raw.error}`);
        return null;
    }
    const res = overridesMod.analyzeOverrides(raw, nodes, { profileCount: overridesMod.profileIds(all).length });
    for (const o of res.overrides) {
        const line = `node-deps overlay replaces a platform package: ${overridesMod.describeOverride(o)}`;
        if (o.major) warn(`${line}${overridesMod.majorNote(o)}`);
        else info(line);
    }
    return res;
}

/** Manifests of the profiles recorded on this ComfyUI that this run does not install (unknown ids are skipped). */
function otherProfileManifests(priorState, profiles, { load = manifest.loadManifest, logger = null } = {}) {
    const ids = new Set();
    for (const p of (priorState && Array.isArray(priorState.profiles) ? priorState.profiles : [])) ids.add(p);
    const nd = priorState && priorState.installer_options && priorState.installer_options.nodeDeps;
    for (const o of (nd && Array.isArray(nd.overrides) ? nd.overrides : [])) for (const p of o.profiles || []) ids.add(p);
    const out = [];
    for (const id of ids) {
        if ((profiles || []).includes(id)) continue;
        try { out.push(load(id)); } catch (err) {
            if (logger) logger.warn(`profile ${id} recorded on this ComfyUI is unknown to this installer — not checked for version replacements (${err.message})`);
        }
    }
    return out;
}

async function platformNodeDepsGate(io, {
    instance, state = null, root, manifests, flags = {}, boot = false, yes = false, prompt = null,
    waitMs = 600000, logger = null, statePath = null, sleep = null, intervalMs = 3000, progressMs = 30000,
    workerDir = null, platformGraceMs = 30000, otherManifests = [], command = 'doctor',
    codeChanged = [],
} = {}) {
    const out = {
        instance, checked: false, installed: [], restarted: false, pid_changed: false, failed: false, reason: null, record: {},
        persistence: null, prestartup: null, overrides: [], conflicts: [],
    };
    if (!instance || instance.owner !== 'foreign' || !instance.pid) return out;
    const info = (line) => { if (logger) logger.info(line); };
    const warn = (line) => { if (logger) logger.warn(line); };
    const decision = restartPlatformComfyDecision(flags, state, { boot });
    let restartAllowed = decision.allowed;
    const interactive = !boot && !yes && !!(prompt && prompt.available);
    const tool = toolCommandPath(flags);

    const py = nodeDeps.pythonOfProcess(io, instance.pid);
    if (!py.python) {
        warn(`custom-node dependencies not checked: the Python of the ComfyUI process (pid ${instance.pid}) is unknown (${py.source})`);
        return out;
    }
    const base = workerDir ? pydepsMod.overlayBase(workerDir) : null;
    let persist = pydepsMod.planPersistence(io, { python: py.python, root, base, create: false });
    const overlayReady = () => persist.kind === 'overlay' && persist.paths && io.fs.existsSync(persist.paths.cfg);
    const extraPaths = () => (overlayReady() ? [persist.sitePackages] : []);
    const ensurePrestartup = () => {
        if (!overlayReady()) return null;
        const r = pydepsMod.ensurePrestartupNode(io, { root, base });
        if (r.status === 'created' || r.status === 'updated') info(`prestartup node ${r.dir}: ${r.status} — ComfyUI adds ${persist.sitePackages} before it imports the custom nodes`);
        else if (r.status === 'foreign' || r.status === 'failed') warn(`prestartup node not written: ${r.reason}`);
        return r;
    };
    out.prestartup = ensurePrestartup();

    const check = nodeDeps.checkNodeDeps(io, { python: py.python, root, manifests, extraPaths: extraPaths() });
    out.checked = true;
    for (const e of check.errors) warn(`custom-node dependency check: ${e}`);
    let needRestart = !!(out.prestartup && (out.prestartup.status === 'created' || out.prestartup.status === 'updated'));
    if (Array.isArray(codeChanged) && codeChanged.length > 0) needRestart = true; // 0.2.15: updated node code
    let snapshotOf = null;
    const dropSnap = () => { if (snapshotOf) overridesMod.dropSnapshot(io, snapshotOf); snapshotOf = null; };
    if (check.nodes.length === 0) {
        info(`custom-node dependencies satisfied in ${py.python}${overlayReady() ? ` (+ overlay ${persist.sitePackages})` : ''} (ComfyUI pid ${instance.pid})`);
        if (interactive && restartAllowed === null) {
            // Asked once and recorded: the unattended boot run must know it.
            restartAllowed = await prompt.confirm(RESTART_PLATFORM_QUESTION, { defaultYes: true });
            out.record.restartPlatformComfy = restartAllowed;
        }
    } else {
        const what = nodeDeps.describeUnsatisfied(check.nodes);
        info(`custom-node dependencies missing in ${py.python} (ComfyUI pid ${instance.pid}): ${what}`);
        let install = boot || yes || !!flags['restart-platform-comfy'];
        if (interactive && !install) {
            const restartPart = restartAllowed === false ? '' : ` and restart the platform's ComfyUI (pid ${instance.pid}) so it loads them`;
            install = await prompt.confirm(`Install the missing Python packages — ${what} — for ${py.python}${restartPart}?`, { defaultYes: true });
            if (restartAllowed === null) {
                restartAllowed = install;
                out.record.restartPlatformComfy = install;
            }
        }
        if (!install) {
            out.failed = true;
            out.reason = `custom-node dependencies missing in the ComfyUI Python ${py.python}: ${what}`;
            out.fix = `${tool} doctor --yes --restart-platform-comfy`;
            return out;
        }
        if (persist.kind === 'overlay') {
            persist = pydepsMod.planPersistence(io, { python: py.python, root, base, create: true });
            if (persist.kind === 'overlay') {
                const pr = ensurePrestartup();
                if (pr && (pr.status === 'foreign' || pr.status === 'failed')) {
                    persist = { ...persist, kind: 'system', reason: pr.reason };
                } else if (pr && !out.prestartup) out.prestartup = pr;
            }
        }
        if (persist.kind !== 'overlay') {
            warn(`node dependencies go into ${py.python} itself (${persist.reason}) — they are lost with a node restart; \`${tool} boot\` reinstalls them`);
        }
        // Another profile on this ComfyUI (installer 0.2.6): a replacement it
        // refuses must be undone — the overlay venv is copied aside first.
        if (persist.kind === 'overlay' && overridesMod.profileIds([...(manifests || []), ...(otherManifests || [])]).length > 1) {
            const snap = overridesMod.snapshotOverlay(io, persist.paths.dir);
            if (snap.ok) snapshotOf = persist.paths.dir;
            else warn(`overlay snapshot not taken (${snap.reason}) — a refused version replacement cannot be undone`);
        }
        const constraintsPath = statePath ? path.join(path.dirname(statePath), 'node-deps-constraints.txt') : null;
        const inst = nodeDeps.installNodeDeps(io, {
            python: py.python, nodes: check.nodes, torch: check.torch, constraintsPath, log: logger,
            pipPython: persist.kind === 'overlay' ? persist.paths.python : null,
        });
        out.installed = inst.installed;
        if (!inst.ok) {
            dropSnap();
            out.failed = true;
            out.reason = inst.failed.map((f) => `${f.directory}: ${f.reason}`).join('; ');
            const build = prereq.buildToolsRemediation(io, { output: inst.failed.map((f) => f.output).join('\n'), python: py.python });
            out.fix = build
                ? `${build.summary}: ${build.command} && ${tool} doctor --yes --restart-platform-comfy`
                : `fix the pip error above (network, disk space, a package conflict), then run: ${tool} doctor --yes --restart-platform-comfy`;
            return out;
        }
        const again = nodeDeps.checkNodeDeps(io, { python: py.python, root, manifests, extraPaths: extraPaths() });
        if (again.nodes.length > 0) {
            dropSnap();
            out.failed = true;
            out.reason = `pip finished, but the requirements are still not satisfied in ${py.python}: ${nodeDeps.describeUnsatisfied(again.nodes)}`;
            out.fix = `install them by hand: ${persist.kind === 'overlay' ? persist.paths.python : py.python} -m pip install -r <requirements.txt>, then run: ${tool} doctor --restart-platform-comfy`;
            return out;
        }
        info(`custom-node dependencies installed: ${inst.installed.join(', ')} → ${persist.kind === 'overlay' ? persist.sitePackages : py.python}`);
        needRestart = true;
    }
    out.persistence = { kind: persist.kind, base: persist.base, site_packages: persist.sitePackages || null, reason: persist.reason || null, python: py.python };
    const prevDeps = (state && state.installer_options && state.installer_options.nodeDeps) || {};
    let accepted = Array.isArray(prevDeps.accepted) ? prevDeps.accepted.slice() : [];
    out.record.nodeDeps = { target: persist.kind, overlay: persist.sitePackages || null, python: py.python, overrides: [], accepted };
    // Version replacements by the overlay (installer 0.2.6): logged, shown in
    // RESULT, recorded; a replacement that touches another profile or the
    // ComfyUI core needs consent.
    if (overlayReady()) {
        const ov = overridesStep(io, {
            python: py.python, sitePackages: persist.sitePackages, root, manifests, otherManifests, info, warn,
        });
        if (ov) {
            out.overrides = ov.overrides;
            out.conflicts = ov.conflicts;
            out.record.nodeDeps.overrides = ov.overrides.map(overridesMod.recordOf);
            const pending = overridesMod.pendingConflicts(ov.conflicts, accepted);
            if (pending.length > 0) {
                const lines = pending.map(overridesMod.describeConflict);
                for (const l of lines) warn(`version replacement affects another profile: ${l}`);
                let consent = !!flags['accept-node-deps-overrides'];
                if (!consent && interactive) {
                    consent = await prompt.confirm(`The node-deps overlay is first in sys.path of the whole ComfyUI. It replaces packages that another profile or ComfyUI itself uses:\n  - ${lines.join('\n  - ')}\nKeep these replacements (the other profile may stop working)?`, { defaultYes: false });
                }
                if (consent) {
                    const at = new Date(typeof io.now === 'function' ? io.now() : Date.now()).toISOString();
                    accepted = [...accepted, ...pending.map((c) => overridesMod.acceptedEntry(c, at))];
                    out.record.nodeDeps.accepted = accepted;
                    info(`version replacements accepted (${flags['accept-node-deps-overrides'] ? '--accept-node-deps-overrides' : 'answer'}): ${pending.map(overridesMod.conflictKey).join(', ')}`);
                    dropSnap();
                } else {
                    let undone = '';
                    if (snapshotOf) {
                        const rs = overridesMod.restoreOverlay(io, snapshotOf);
                        snapshotOf = null;
                        if (rs.ok) {
                            undone = '; the overlay was restored to its state before this run';
                            info(`overlay ${persist.paths.dir} restored from the snapshot — the replacements were not kept`);
                            const back = overridesStep(io, { python: py.python, sitePackages: persist.sitePackages, root, manifests, otherManifests, info: () => {}, warn: () => {} });
                            out.record.nodeDeps.overrides = back ? back.overrides.map(overridesMod.recordOf) : [];
                            out.overrides = back ? back.overrides : [];
                        } else {
                            undone = `; restoring the overlay failed: ${rs.reason}`;
                            warn(rs.reason);
                        }
                    }
                    out.failed = true;
                    const why = boot ? 'boot never consents' : (interactive ? 'not accepted' : 'no consent (--yes is not consent; use --accept-node-deps-overrides)');
                    out.reason = `the node-deps overlay would replace packages another profile on this ComfyUI uses (${why}): ${lines.join('; ')}${undone}. One GPU node — one profile`;
                    const profileArg = command === 'install' && Array.isArray(flags.profiles) && flags.profiles.length > 0 ? ` --profile ${flags.profiles.join(',')}` : '';
                    out.fix = `install this profile on a separate GPU node, or accept the replacements: ${tool} ${command === 'install' ? 'install' : 'doctor'}${profileArg} --accept-node-deps-overrides`;
                    return out;
                }
            }
        }
    }
    dropSnap();
    // The running process imported the custom nodes at its start: the
    // remedy for missing classes with the packages in place is a restart —
    // decided by FACT (/object_info), not only by "installed just now":
    // `doctor --restart-platform-comfy` must restart even when nothing was
    // installed in this run (otherwise the printed fix loops).
    const expectClasses = nodeDeps.profileNodeRequirements(io, { root, manifests }).flatMap((n) => n.classes);
    if (expectClasses.length === 0) return out;
    const have = instance.url ? await comfyuiMod.objectInfoClasses(io, instance.url) : null;
    if (!have && !needRestart) return out; // not answering — the platform gate/verification reports it
    const missingNow = have ? expectClasses.filter((c) => !have.has(c)) : expectClasses;
    // 0.2.15: an updated node keeps its classes, but the running process still
    // has the OLD code — it is loaded only by a restart
    const codeUpdated = Array.isArray(codeChanged) && codeChanged.length > 0;
    if (missingNow.length === 0 && !codeUpdated) {
        if (needRestart) info(`the running ComfyUI (pid ${instance.pid}) already has the node classes — no restart needed`);
        return out;
    }
    if (!needRestart && decision.source !== 'flag') {
        // A node that fails for another reason (syntax error, CUDA, …) is
        // not fixed by restarting it on every boot: report the cause.
        const diag = await nodeDeps.diagnoseMissingClasses(io, {
            missingClasses: missingNow, manifests, root, url: instance.url, pid: instance.pid, python: py.python,
            extraPaths: extraPaths(), logFiles: workerDir ? [path.join(path.dirname(path.resolve(workerDir)), 'logs', 'comfyui-restart.log')] : [],
        });
        if (diag.kind === 'import-failed') {
            out.failed = true;
            out.reason = `node classes missing: ${missingNow.join(', ')} — ${diag.detail}`;
            out.fix = `fix the import error of the custom node (ComfyUI log: ${diag.log_source}), then run: ${tool} doctor --restart-platform-comfy`;
            return out;
        }
        info(`node classes missing in the running ComfyUI (pid ${instance.pid}): ${missingNow.join(', ')} — ${diag.detail}`);
    }
    if (restartAllowed === null && interactive) {
        const why = missingNow.length === 0
            ? `runs the old code of the updated custom node(s) ${codeChanged.join(', ')}`
            : 'loaded the custom nodes before their dependencies were in place';
        restartAllowed = await prompt.confirm(`The running ComfyUI (pid ${instance.pid}) ${why}. Restart it now (same command line, working directory and environment)?`, { defaultYes: true });
        out.record.restartPlatformComfy = restartAllowed;
    }
    if (restartAllowed !== true) {
        // A ComfyUI that is not ours is never stopped without the option.
        out.failed = true;
        out.reason = missingNow.length === 0
            ? `custom node(s) ${codeChanged.join(', ')} updated on disk, but the platform's ComfyUI (pid ${instance.pid}) still runs the old code and was not restarted (restart of the platform's ComfyUI is off)`
            : `custom-node dependencies are in place, but the platform's ComfyUI (pid ${instance.pid}) imported the nodes before that and was not restarted (restart of the platform's ComfyUI is off): ${missingNow.join(', ')} missing`;
        out.fix = `restart the ComfyUI from the platform console, or run: ${tool} doctor --restart-platform-comfy`;
        return out;
    }
    if (codeUpdated) info(`custom node(s) updated: ${codeChanged.join(', ')} — restarting the platform's ComfyUI (pid ${instance.pid}) so it loads the new code`);
    const restartLog = workerDir ? path.join(path.dirname(path.resolve(workerDir)), 'logs', 'comfyui-restart.log') : null;
    const rr = await nodeDeps.restartForeignComfyUI(io, {
        pid: instance.pid, timeoutMs: waitMs, intervalMs, expectClasses: missingNow.length > 0 ? missingNow : expectClasses, sleep, log: logger, onProgress: info, progressMs,
        platformGraceMs, logFile: restartLog,
    });
    out.restarted = rr.stopped;
    out.restart = { started_by: rr.started_by, log_file: rr.log_file };
    if (!rr.ok) {
        out.failed = true;
        out.reason = rr.reason;
        out.fix = rr.stopped
            ? `${rr.log_file ? `see ${rr.log_file}; ` : ''}when ComfyUI answers again, run: ${tool} doctor`
            : `restart the ComfyUI from the platform console, then run: ${tool} doctor`;
        if (rr.stopped) out.pid_changed = rr.pid != null;
        if (rr.missing_classes && rr.missing_classes.length > 0 && rr.pid) {
            const diag = await nodeDeps.diagnoseMissingClasses(io, {
                missingClasses: rr.missing_classes, manifests, root, url: rr.url, pid: rr.pid, python: py.python,
                extraPaths: extraPaths(), logFiles: [restartLog].filter(Boolean),
            });
            out.reason = `${rr.reason} — ${diag.detail}`;
            if (diag.kind === 'import-failed') out.fix = `fix the import error of the custom node (log: ${diag.log_source}), then run: ${tool} doctor --restart-platform-comfy`;
        }
        return out;
    }
    const who = rr.started_by === 'installer' ? 'the installer started ComfyUI again (same command line, cwd and environment)' : 'the platform started ComfyUI again';
    info(`${who}: pid ${rr.old_pid} → ${rr.pid} at ${rr.url} (after ${Math.round(rr.waited_ms / 1000)} s), node classes present`);
    out.pid_changed = true;
    out.instance = await comfyOwner.resolveComfyOwner(io, { state, root });
    return out;
}

/** Owned paths created by the dependency gate (overlay venv base, prestartup node). */
function nodeDepsOwnedServices(gate) {
    const out = [];
    if (!gate || !gate.persistence || gate.persistence.kind !== 'overlay') return out;
    if (gate.persistence.base) out.push({ id: 'node-deps-overlay', path: gate.persistence.base });
    if (gate.prestartup && gate.prestartup.dir && gate.prestartup.status !== 'foreign' && gate.prestartup.status !== 'failed') {
        out.push({ id: 'node-deps-prestartup-node', path: gate.prestartup.dir });
    }
    return out;
}

/** Register owned service paths in an existing install-state.json (no-op without one). */
function recordOwnedServices(io, statePath, entries) {
    if (!entries || entries.length === 0) return false;
    const st = stateStore.loadState(io, statePath);
    if (!st) return false;
    for (const e of entries) stateStore.addOwnedComponent(st, 'services', e);
    stateStore.saveState(io, statePath, st, io.now);
    return true;
}

/** FAILED result of the dependency gate (the engine — worker start — does not run). */
function nodeDepsFailedResult({ gate, mode }) {
    return {
        status: 'failed',
        mode,
        warnings: [],
        blocked: [],
        verification: null,
        results: { comfy_owner: { owner: gate.instance && gate.instance.owner, mode, pid: (gate.instance && gate.instance.pid) || null, url: (gate.instance && gate.instance.url) || null }, worker: [] },
        e2e: [
            { id: 'node-deps', ok: false, label: 'Custom-node dependencies', detail: gate.reason, fix: gate.fix || null },
            { id: 'worker', ok: null, label: 'Worker → ComfyUI', detail: 'not started — the ComfyUI has no node classes for this profile', fix: null },
        ],
    };
}

/** installer 0.2.10: install-state worker.bundle_files (fallback files_installed) of THIS dir, or null. */
function previousBundleFilesFromState(io, statePath, workerDir) {
    try {
        const st = stateStore.loadState(io, statePath);
        return engineMod.previousBundleFilesOf(st && st.components && st.components.worker, workerDir);
    } catch (_) { return null; }
}

/** After a bundle update: record the new bundle file list and the copied files; drop removed ones. */
function recordWorkerBundle(io, statePath, workerDir, res) {
    try {
        const st = stateStore.loadState(io, statePath);
        const w = st && st.components && st.components.worker;
        if (!w || !w.dir || path.resolve(w.dir) !== path.resolve(workerDir)) return false;
        const removed = new Set(res.files_removed || []);
        w.files_installed = [...new Set([...(w.files_installed || []), ...(res.files_installed || [])])].filter((f) => !removed.has(f));
        if (Array.isArray(res.bundle_files)) w.bundle_files = res.bundle_files.slice();
        stateStore.saveState(io, statePath, st, io.now);
        return true;
    } catch (_) { return false; }
}

/**
 * Register a file the installer wrote into the worker dir (uninstall removes
 * it). Only for the recorded worker of THIS dir; no-op without a state.
 */
function recordWorkerFile(io, statePath, workerDir, file) {
    try {
        const st = stateStore.loadState(io, statePath);
        const w = st && st.components && st.components.worker;
        if (!w || !w.dir || path.resolve(w.dir) !== path.resolve(workerDir)) return false;
        const files = new Set(w.files_installed || []);
        if (files.has(file)) return false;
        files.add(file);
        w.files_installed = Array.from(files);
        stateStore.saveState(io, statePath, st, io.now);
        return true;
    } catch (_) { return false; }
}

/** Store one installer option in install-state.json (a recorded answer). */
function recordInstallerOption(io, statePath, key, value) {
    const st = stateStore.loadState(io, statePath);
    if (!st) return false;
    st.installer_options = { ...(st.installer_options || {}), [key]: value };
    stateStore.saveState(io, statePath, st, io.now);
    return true;
}

/** ~/animastor/logs/bootstrap.log — the boot log next to the worker dir. */
function bootLogPath(flags) {
    return flags['boot-log'] || path.join(path.dirname(resolveWorkerDir(flags)), 'logs', 'bootstrap.log');
}

/**
 * Copy the log of an install/doctor/resume run to bootstrap.log (0.2.14) —
 * before, only `animastor boot` wrote there and an interactive install left no
 * trace. Not when stdout already IS that file (the boot run). Called after the
 * ownership gates, so nothing is created as the wrong user. Never fatal.
 */
function teeToBootLog(logger, { io, flags, command, stdoutFd = 1 }) {
    const logFile = bootLogPath(flags);
    try {
        const out = fs.fstatSync(stdoutFd);
        const log = fs.statSync(logFile);
        if (out.ino === log.ino && out.dev === log.dev) return false;
    } catch (_) { /* no log file yet */ }
    try {
        io.fs.mkdirSync(path.dirname(logFile), { recursive: true });
        io.fs.appendFileSync(logFile, `\n===== animastor ${command} ${new Date(io.now()).toISOString()} (installer ${ownVersion()}) =====\n`);
    } catch (err) {
        logger.warn(`${logFile} is not writable: ${err.message}`);
        return false;
    }
    logger.teeTo((line) => { try { io.fs.appendFileSync(logFile, `${line}\n`); } catch (_) { /* the run goes on */ } });
    return true;
}

/** System boot time from /proc/stat (btime) as ISO, or null. */
function systemBootTime(io) {
    try {
        const m = /^btime\s+(\d+)/m.exec(String(io.fs.readFileSync('/proc/stat', 'utf8')));
        return m ? new Date(Number(m[1]) * 1000).toISOString() : null;
    } catch (_) { return null; }
}

/** The argv of the detached `doctor --yes` that `animastor boot` starts. */
function bootChildArgs(flags, { cliPath = __filename, defaultWaitMs = 600000 } = {}) {
    const args = [cliPath, 'doctor', '--yes'];
    for (const [k, v] of Object.entries(flags)) {
        if (k === 'profiles' || k === 'yes' || k === 'boot-log' || v === undefined || v === null || v === false) continue;
        if (v === true) args.push(`--${k}`);
        else args.push(`--${k}`, String(v));
    }
    if (flags['comfy-wait-ms'] === undefined || flags['comfy-wait-ms'] === '') {
        if (!process.env.ANIMASTOR_COMFY_WAIT_MS) args.push('--comfy-wait-ms', String(defaultWaitMs));
    }
    return args;
}

/**
 * `animastor boot` (installer 0.2.4) — the WHOLE node startup script. TIR
 * starts its own ComfyUI only AFTER the startup script has finished, so any
 * wait inside the script is a deadlock (live 31.10: doctor gave up 05:19:06,
 * main.py started 05:19:35). boot therefore detaches at once — new session
 * (setsid), stdin /dev/null, stdout/stderr appended to
 * ~/animastor/logs/bootstrap.log under a header with the boot time — and
 * exits 0; the detached `doctor --yes` waits (600 s by default), restores the
 * node dependencies, restarts the platform's ComfyUI when needed and starts
 * the worker.
 */
async function cmdBoot(flags, { io = createRealIo(), spawn = require('child_process').spawn, execPath = process.execPath, cliPath = __filename, now = () => new Date() } = {}) {
    const logFile = bootLogPath(flags);
    let fd = null;
    try {
        io.fs.mkdirSync(path.dirname(logFile), { recursive: true });
        fd = fs.openSync(logFile, 'a');
        const btime = systemBootTime(io);
        fs.writeSync(fd, `\n===== animastor boot ${now().toISOString()} (system boot ${btime || 'unknown'}) =====\n`);
        // Installer 0.2.16 — the hub version check runs BEFORE the detach: the
        // detached `doctor --yes` must be the adopted version, so a node that
        // boots after a hub release updates itself (live 05.12: boot detached
        // the local 0.2.14 doctor while the hub served 0.2.15).
        let childCli = cliPath;
        const selfUpdate = await preflightSelfUpdateFromHub(io, {
            flags,
            statePath: resolveStatePath(flags),
            workerDir: resolveWorkerDir(flags),
            hubUrl: resolveHubUrl(flags),
            manifests: recordedManifests(io, flags),
            boot: true,
            nodeBin: execPath,
            // the platform's startup script waits for this process: a
            // blackholed network must not stall it for the doctor timeout
            timeoutMs: 8000,
        });
        for (const n of selfUpdate.notes || []) {
            fs.writeSync(fd, `[${n.level === 'warn' ? '!' : 'i'}] ${n.text}\n`);
        }
        const adopted = selfUpdate.status === 'updated' && !!selfUpdate.cliPath;
        if (adopted) {
            childCli = selfUpdate.cliPath;
            fs.writeSync(fd, `animastor boot: installer ${selfUpdate.version || '?'} adopted — the detached doctor runs it\n`);
        }
        const args = bootChildArgs(flags, { cliPath: childCli });
        const child = spawn(execPath, args, {
            detached: true,
            stdio: ['ignore', fd, fd],
            cwd: homeDir(),
            // An ADOPTED version needs no second check in the detached doctor.
            // Anything else (offline, a failed download) is retried there —
            // the boot check never blocks the node startup script on it.
            env: adopted
                ? { ...process.env, ANIMASTOR_BOOT: '1', [hubSelfUpdateMod.SELF_UPDATE_ENV]: '1' }
                : { ...process.env, ANIMASTOR_BOOT: '1' },
        });
        if (child && typeof child.unref === 'function') child.unref();
        const pid = child && child.pid;
        fs.writeSync(fd, `animastor boot: doctor --yes detached (pid ${pid || '?'}): ${args.slice(1).join(' ')}\n`);
        console.log(`animastor boot: started in the background (pid ${pid || '?'}), log ${logFile}`);
        process.exitCode = 0;
        return { pid: pid || null, logFile, args };
    } catch (err) {
        console.error(`animastor boot: could not start the background run: ${err.message} (log ${logFile})`);
        process.exitCode = 1;
        return { pid: null, logFile, error: err.message };
    } finally {
        if (fd != null) { try { fs.closeSync(fd); } catch (_) { /* closed */ } }
    }
}

/** This installer's version (package.json next to src/). */
function ownVersion() {
    try { return require('../../package.json').version; } catch (_) { return null; }
}

/** Version of the persistent installer copy behind the `animastor` command (<base>/installer), or null. */
function installedToolsVersion(io, flags) {
    const dir = path.join(path.dirname(resolveToolsDir(flags)), 'installer');
    try { return JSON.parse(String(io.fs.readFileSync(path.join(dir, 'package.json'), 'utf8'))).version || null; } catch (_) { return null; }
}

/** The persistent installer copy the `animastor` command runs (<base>/installer). */
function persistentInstallerDir(flags) {
    return path.join(path.dirname(resolveToolsDir(flags)), 'installer');
}

/** Manifests of the profiles recorded in install-state (the boot path has no --profile). */
function recordedManifests(io, flags) {
    const st = stateStore.loadState(io, resolveStatePath(flags));
    const profiles = st && Array.isArray(st.profiles) ? st.profiles : [];
    const out = [];
    for (const id of profiles) {
        try { out.push(manifest.loadManifest(id)); } catch (_) { /* a manifest removed by a release says nothing about the version */ }
    }
    return out;
}

/**
 * Installer 0.2.16 — the FIRST step of `doctor` and `boot`: compare the local
 * installer / worker bundle / install manifests with the hub
 * (`/installer/sha256`, `/worker-bundle/sha256`) and adopt a newer hub
 * installer (verified bundle → persistent copy → re-exec by the caller).
 *
 * Offline (no network, a 5xx, a missing endpoint) is NOT an error: the run
 * continues with the local version and says so. So does a failed update — the
 * running version keeps working, the persistent copy is untouched.
 *
 * @returns {Promise<object>} hubSelfUpdate result ({ status, notes, cliPath, … })
 */
async function preflightSelfUpdateFromHub(io, {
    flags = {}, statePath = null, workerDir = null, hubUrl = null, manifests = [], logger = null,
    boot = false, timeoutMs = undefined, nodeBin = process.execPath,
} = {}) {
    const skip = (reason) => ({ status: 'skipped', reason, notes: [], hub: null, decision: null, cliPath: null, version: null });
    if (flags['no-self-update']) return skip('--no-self-update');
    if (process.env[hubSelfUpdateMod.SELF_UPDATE_ENV]) return skip(`already updated in this run (${hubSelfUpdateMod.SELF_UPDATE_ENV})`);
    let res;
    try {
        res = await hubSelfUpdateMod.hubSelfUpdate(io, {
            hubUrl,
            ownVersion: ownVersion(),
            bundleVersion: workerDir ? workerMod.readPkgVersion(io, workerDir) : null,
            manifests,
            statePath,
            persistentDir: persistentInstallerDir(flags),
            nodeBin: nodeBin || process.execPath,
            timeoutMs,
        });
    } catch (err) {
        // Installer 0.2.17 — the self-update is advisory: ANY error in it
        // (0.2.16 on 05.12: a ReferenceError here killed every doctor/boot)
        // leaves the run on the local version with a warning.
        const reason = (err && err.message) || String(err);
        res = {
            status: 'failed', reason, hub: null, decision: null, cliPath: null, version: null, manifest_revision: null,
            notes: [{ level: 'warn', text: `hub self-update failed: ${reason} — continuing with the local installer ${ownVersion() || 'unknown'}` }],
        };
    }
    // The boot path writes its own log lines (its stdout is bootstrap.log);
    // with a logger the lines go through the run's renderer.
    for (const n of res.notes || []) {
        if (logger) { if (n.level === 'warn') logger.warn(n.text); else logger.info(n.text); }
        else if (!boot) console.log(`[${n.level === 'warn' ? '!' : 'i'}] ${n.text}`);
    }
    return res;
}

/**
 * Re-execute THIS command line in the just-adopted installer version. The
 * code of the running process cannot be replaced in place, and every fix
 * command of the result must belong to the version that produced it.
 * The child starts from the persistent copy (`<base>/installer`), gets the
 * same stdio and the SELF_UPDATE_ENV marker (no second check, no loop).
 * @returns {Promise<number|null>} null when the child could not be started
 */
function reexecCli({
    cliPath, argv = process.argv, nodeBin = process.execPath, env = process.env,
    spawn = require('child_process').spawn, exit = (code) => process.exit(code),
} = {}) {
    return new Promise((resolve) => {
        let done = false;
        const finish = (status) => { if (done) return; done = true; exit(status); resolve(status); };
        let child;
        try {
            child = spawn(nodeBin, [cliPath, ...argv.slice(2)], {
                stdio: 'inherit',
                env: { ...env, [hubSelfUpdateMod.SELF_UPDATE_ENV]: '1' },
            });
        } catch (err) {
            console.error(`animastor: could not start the updated installer ${cliPath}: ${err.message}`);
            process.exitCode = 1;
            resolve(null);
            return;
        }
        child.on('error', (err) => {
            console.error(`animastor: could not start the updated installer ${cliPath}: ${err.message}`);
            process.exitCode = 1;
            if (!done) { done = true; resolve(null); }
        });
        child.on('exit', (code, signal) => finish(signal ? 1 : (code == null ? 1 : code)));
    });
}

/**
 * Installer 0.2.5 — FIRST change of every install/doctor run, before any
 * check that can end the run with ✗: the management tools (the `animastor`
 * command and the persistent installer copy it runs) and an installed worker
 * bundle are brought to THIS installer's version. Live E2E 02.11: 0.2.4
 * stopped at the node-deps gate before its "install management tools" step,
 * so ~/.local/bin/animastor stayed 0.2.3 (bundle 2.2.0) and the printed fix
 * `animastor doctor --restart-platform-comfy` ran a version that did not
 * know the flag. Every fix command printed afterwards names a command of
 * THIS version — or the result says why it could not be updated.
 * @returns {Promise<{ tools: object|null, tools_error: string|null, tools_skipped: string|null, bundle: object|null, version: string|null, tools_version: string|null }>}
 */
async function preflightSelfUpdate(io, {
    flags, statePath, root, workerDir, hubUrl, repoRoot, manifests = [], logger = null, dryRun = false,
    nodeBin = null, home = homeDir(), linkDir = undefined, cliPath = __filename,
    installerSrcRoot = path.resolve(__dirname, '..', '..'),
} = {}) {
    const out = { tools: null, tools_error: null, tools_skipped: null, bundle: null, version: ownVersion(), tools_version: null };
    if (dryRun) { out.tools_skipped = 'dry-run'; return out; }
    const toolsDirEarly = resolveToolsDir(flags);
    // Never write as the wrong user (sudo vs. normal user): the host gate
    // later stops such a run with the full explanation.
    const own = prereq.checkOwnership(io, {
        paths: [root, workerDir, statePath, toolsDirEarly].filter(Boolean), home: prereq.currentHome(), currentUid: prereq.currentUid(),
    });
    if (!own.ok) { out.tools_skipped = 'ownership mismatch'; return out; }
    const wantTools = await resolveToolsDecision({ flags, prompt: null, prior: priorToolsDecision(io, statePath) });
    const toolsDir = toolsDirEarly;
    if (!wantTools) {
        out.tools_skipped = 'management tools declined (--no-tools)';
    } else {
        try {
            out.tools = management.installManagementTools(io, {
                toolsDir,
                nodePath: nodeBin || process.execPath,
                cliPath,
                installerSrcRoot,
                installerDestRoot: path.join(path.dirname(toolsDir), 'installer'),
                linkDir: linkDir !== undefined ? linkDir : management.defaultLinkDir(),
                home,
                statePath,
                root,
                workerDir,
                hubUrl,
                log: logger,
                platformAdapter: PLATFORM_ADAPTER,
            });
        } catch (err) {
            out.tools_error = err.message;
            if (logger) logger.warn(`management tools could not be updated: ${err.message}`);
        }
    }
    out.tools_version = installedToolsVersion(io, flags);
    if (manifests.length > 0) {
        try {
            out.bundle = await engineMod.refreshInstalledWorkerBundle(io, {
                workerDir, manifest: manifests[0], repoRoot, hubUrl, log: logger, nodeBin,
                previousBundleFiles: previousBundleFilesFromState(io, statePath, workerDir),
            });
            if (out.bundle && out.bundle.status === 'updated') recordWorkerBundle(io, statePath, workerDir, out.bundle);
        } catch (err) {
            out.bundle = { status: 'failed', reason: err.message };
        }
        if (out.bundle && out.bundle.status === 'failed' && logger) logger.warn(`worker bundle ${out.bundle.have || '?'} could not be updated to ${out.bundle.want || '?'}: ${out.bundle.reason}`);
        // Installer 0.2.7: node-classes.json for the worker's readiness gate
        // — on install, bundle update, doctor and boot alike, so a node
        // installed by an older installer gets it on its next doctor/boot.
        try {
            out.node_classes = engineMod.writeNodeClasses(io, { workerDir, manifests, log: logger, version: ownVersion() });
            if (out.node_classes.status === 'written') recordWorkerFile(io, statePath, workerDir, 'node-classes.json');
        } catch (err) {
            out.node_classes = { status: 'failed', reason: err.message };
        }
    }
    return out;
}

/**
 * Result lines for a preflight that could not bring the tools/bundle to
 * this version — the fix commands of the result would otherwise run an
 * older `animastor` (or the worker an older bundle) without saying so.
 */
function preflightExtras(pre) {
    if (!pre) return [];
    const extra = [];
    if (!pre.tools_skipped && pre.version && pre.tools_version !== pre.version) {
        extra.push({
            ok: false,
            label: 'Management tools',
            detail: `the animastor command runs installer ${pre.tools_version || 'unknown'}, this installer is ${pre.version}${pre.tools_error ? ` — update failed: ${pre.tools_error}` : ''}; the fix commands of this result need ${pre.version}`,
            fix: 'run the install command from the Animastor setup page again',
        });
    }
    if (pre.bundle && pre.bundle.status === 'failed') {
        extra.push({
            ok: false,
            label: 'Worker bundle',
            detail: `installed ${pre.bundle.have || 'unknown'}, this installer ships ${pre.bundle.want || 'unknown'} — update failed: ${pre.bundle.reason}`,
            fix: 'run the install command from the Animastor setup page again',
        });
    }
    return extra;
}

/** The one line for the node startup script (printed at the end of an install). */
function startupScriptLine(flags) {
    const tool = toolCommandPath(flags);
    return `export PATH="$HOME/.local/bin:$PATH"; ${tool} boot`;
}

/** The `animastor` command recorded for this installation (fix lines). */
function toolCommand(flags) {
    const tool = path.join(resolveToolsDir(flags), 'animastor');
    const linked = path.join(management.defaultLinkDir() || '', 'animastor');
    if (fs.existsSync(linked) && String(process.env.PATH || '').split(path.delimiter).includes(path.dirname(linked))) return 'animastor';
    if (fs.existsSync(tool)) return tool;
    return 'animastor';
}

/** Secret values collected interactively — memory-only, never persisted. */
function makeSecretProvider(secrets) {
    if (!secrets || Object.keys(secrets).length === 0) return null;
    return async (name) => (Object.prototype.hasOwnProperty.call(secrets, name) ? secrets[name] : null);
}

async function cmdDetect(flags) {
    const root = resolveRoot(flags);
    const workerDir = resolveWorkerDir(flags);
    const io = createRealIo();
    const env = probeEnvironment(io, { root, workerDir, crypto: require('crypto') });
    console.log(renderDetection(env));
}
async function cmdPlan(flags) {
    if (flags.profiles.length === 0) {
        console.error('error: --profile is required');
        process.exit(1);
    }
    const root = resolveRoot(flags);
    const workerDir = resolveWorkerDir(flags);
    const hubUrl = resolveHubUrl(flags);
    const repoRoot = resolveRepoRoot(flags);
    const io = createRealIo();
    const crypto = require('crypto');
    const loadedManifests = flags.profiles.map((p) => manifest.loadManifest(p));
    const env = await probeMod.hashProbedModels(io, probeEnvironment(io, { root, workerDir, crypto, manifests: loadedManifests }), loadedManifests);
    const mode = flags.mode || (env.comfyui && env.comfyui.present ? 'existing' : 'managed');
    const { plan } = resolveAndPlan({ manifests: loadedManifests, env, mode, decisions: {} });
    console.log(plan.plan_text);
}

/**
 * The shared terminal renderer for an install run: ONE stream for installer
 * status (logger sink), the download progress line and the busy spinner, so
 * log lines erase and redraw around the live status instead of overwriting
 * it. Terminals with a non-UTF-8 locale get an ASCII spinner fallback.
 */
function createScreen() {
    const locale = String(process.env.LC_ALL || process.env.LANG || '');
    const ascii = locale !== '' && !/utf-?8/i.test(locale);
    return createTermRenderer({
        isTTY: !!process.stdout.isTTY,
        write: (s) => { process.stdout.write(s); },
        ascii,
    });
}

async function cmdInstall(flags, { doctor = false, io: injectedIo = null, reexec = reexecCli, stopAfterHubPreflight = false } = {}) {
    // io / reexec / stopAfterHubPreflight: test seams (0.2.17) — the doctor
    // path up to and including the hub self-update runs for real against a
    // fake hub; nothing else of the run is reached when stopping there.
    const realIo = injectedIo || createRealIo();
    // doctor = the same idempotent install for the RECORDED installation:
    // profiles come from install-state.json unless given explicitly. The
    // recorded MODE is not applied: the mode follows the machine (see
    // engine/comfy-owner.js) — a contradiction is shown and corrected.
    const statePathEarly = resolveStatePath(flags);
    let recorded = null;
    if (doctor) {
        recorded = stateStore.loadState(realIo, statePathEarly);
        if (!recorded || !Array.isArray(recorded.profiles) || recorded.profiles.length === 0) {
            console.error(`No Animastor installation found (state: ${statePathEarly}). Run the install command from the Animastor setup page first.`);
            process.exit(2);
        }
        if (flags.profiles.length === 0) flags.profiles = recorded.profiles.slice();
    }
    if (flags.profiles.length === 0) {
        console.error('error: --profile is required');
        process.exit(1);
    }
    // Recorded facts reused as the starting point: previous non-secret
    // decisions (no repeated questions) and the hub version for the banner.
    const priorState = recorded || stateStore.loadState(realIo, statePathEarly);
    const boot = isBootRun(flags, doctor);
    // ComfyUI root: --root > ~/ComfyUI (when it holds a ComfyUI) > the root
    // of the user's running ComfyUI process > ~/ComfyUI (managed creates it).
    let runningComfy = probeMod.detectRunningComfyUI(realIo);
    const rootPick = probeMod.resolveComfyRoot(realIo, { explicit: flags.root || null, defaultRoot: DEFAULT_ROOT, running: runningComfy });
    flags.root = rootPick.root;
    const root = rootPick.root;
    const workerDir = resolveWorkerDir(flags);
    const hubUrl = resolveHubUrl(flags);
    const repoRoot = resolveRepoRoot(flags);
    const statePath = statePathEarly;
    const dryRun = flags['dry-run'] || false;
    const yes = flags.yes || false;
    const crypto = require('crypto');

    // Probing is read-only and always runs against the REAL io. In dry-run
    // mode the guarded io is used ONLY inside the engine, where every
    // mutating operation would throw a "dry-run violation".
    const screen = createScreen();
    const logger = createLogger({ io: realIo, sink: (line) => screen.print(line) });
    const loadedManifests = flags.profiles.map((p) => manifest.loadManifest(p));

    // Installer 0.2.16 — doctor/boot ask the HUB first (before the banner and
    // before any change): is this installer behind? A newer hub installer is
    // adopted and this command line is re-executed in that version; offline,
    // the local version runs and the result says so (live 05.12: doctor on a
    // node ran 0.2.14 while the hub served 0.2.15 — nothing was updated).
    // The node binary of this run: the hub preflight, the tools preflight and
    // the worker get the same one (0.2.17).
    const runNodeBin = (probeMod.pickNodeBinary(realIo) || {}).bin || null;
    if (doctor && !dryRun) {
        const selfUpdate = await preflightSelfUpdateFromHub(realIo, {
            flags, statePath, workerDir, hubUrl, manifests: loadedManifests, logger, boot,
            nodeBin: runNodeBin || process.execPath,
        });
        if (selfUpdate.status === 'updated' && selfUpdate.cliPath) {
            // The code of this process is already loaded: the adopted version
            // must run the command.
            await reexec({ cliPath: selfUpdate.cliPath });
            return { hubPreflight: selfUpdate, reexec: true };
        }
        if (stopAfterHubPreflight) return { hubPreflight: selfUpdate, reexec: false };
    }

    const hubVersion = doctor
        ? await detectHubVersion(realIo, hubUrl, { known: process.env.ANIMASTOR_HUB_VERSION || (priorState && priorState.hub_version) || null })
        : (process.env.ANIMASTOR_HUB_VERSION || null);

    if (!boot) {
        console.log(renderBanner(bannerVersions(loadedManifests, flags, { hub: hubVersion })));
        if (doctor) console.log('animastor doctor — re-checking the installation and fixing what can be fixed\n');
    }

    // ONE prompt object for the whole run; every question reads /dev/tty
    // when stdin is the `curl | bash` pipe. Created BEFORE the ownership
    // questions below.
    const prompt = createPrompt();

    // Restore the PATH block before anything else: the dotfiles are reset on
    // every node boot while ~/.local/bin/animastor survives.
    const pathEntry = management.restoreCommandPath(realIo, { linkDir: management.defaultLinkDir(), home: homeDir() });
    if (!boot && pathEntry.updated.length > 0) console.log(`PATH block restored: ${pathEntry.updated.join(', ')}`);

    // Tools + bundle of THIS version before anything can stop the run (0.2.5).
    const preflight = await preflightSelfUpdate(realIo, {
        flags, statePath, root, workerDir, hubUrl, repoRoot, manifests: loadedManifests, logger, dryRun,
        nodeBin: runNodeBin,
    });
    const withPre = (res) => ({ ...res, preflight });
    // `curl | bash`: remember the hub bundle this run came from, so the next
    // doctor/boot notices a bundle rebuilt at the same version (0.2.18). Here
    // for an existing installation (the persistent copy is already replaced),
    // and again after the engine, which creates the state on a new node.
    const recordBundle = async () => {
        if (doctor || dryRun || preflight.tools_error || preflight.tools_skipped) return;
        await hubSelfUpdateMod.recordInstalledBundle(realIo, {
            statePath, pkgDir: hubSelfUpdateMod.packageRootOf(__filename), persistentDir: persistentInstallerDir(flags),
            workerBundleVersion: workerDir ? workerMod.readPkgVersion(realIo, workerDir) : null,
        });
    };
    await recordBundle();

    // Host packages that disappeared with the image restart (boot path).
    if (doctor) {
        const missingPkgs = missingRequiredHostPackages(realIo);
        if (missingPkgs.length > 0) {
            const r = await prereq.installMissingHostPackages(realIo, {
                packages: missingPkgs, prompt: boot ? null : prompt, yes, log: logger,
            });
            if (r.installed.length > 0 && !boot) console.log(`✓ installed ${r.installed.join(' ')}`);
            else if (!r.ok && !boot) console.log(`! ${r.message}`);
        }
    }

    // ComfyUI ownership BY FACT: a verified ComfyUI process the installer did
    // not start decides the mode (existing) and the worker address; the
    // installer never starts a second one next to it.
    let instance = await comfyOwner.resolveComfyOwner(realIo, { state: priorState, root });
    const comfyWaitMs = flags['comfy-wait-ms'] !== undefined && flags['comfy-wait-ms'] !== ''
        ? Number(flags['comfy-wait-ms'])
        : (Number(process.env.ANIMASTOR_COMFY_WAIT_MS) || (boot ? 180000 : 0));
    // Type A boot: the platform starts ComfyUI AFTER this script — wait for
    // it (process + /system_stats) before the address is recomputed into
    // .env and the worker is started; never start it against the address
    // of a previous boot.
    const windowStart = realIo.now();
    const gate = await platformComfyGate(realIo, { state: priorState, root, waitMs: comfyWaitMs, instance, logger });
    instance = gate.instance;
    if (gate.waited && gate.waited.ok) runningComfy = probeMod.detectRunningComfyUI(realIo);
    if (gate.failed) {
        printResult(withPre(platformComfyMissingResult({ waited: gate.waited, tool: toolCommandPath(flags), mode: 'existing' })), { flags, mode: 'existing', boot });
        process.exitCode = 1;
        prompt.close();
        return;
    }

    // Type A (installer 0.2.4): the pip packages of the custom nodes live
    // outside /home and vanish with a node restart — check them in the Python
    // of the platform's main.py, reinstall, and (when allowed) let the
    // platform start its ComfyUI again so the node classes load.
    const recordedPid = priorState && priorState.comfy_owner ? priorState.comfy_owner.pid : null;
    const ownedServices = [];
    const depsGate = dryRun ? null : await platformNodeDepsGate(realIo, {
        instance, state: priorState, root, manifests: loadedManifests, flags, boot, yes, prompt,
        waitMs: Math.max(180000, comfyWaitMs - (realIo.now() - windowStart)), logger, statePath, workerDir,
        otherManifests: otherProfileManifests(priorState, flags.profiles, { logger }), command: doctor ? 'doctor' : 'install',
    });
    if (depsGate) {
        instance = depsGate.instance;
        if (depsGate.restarted) runningComfy = probeMod.detectRunningComfyUI(realIo);
        if (depsGate.record.restartPlatformComfy !== undefined) {
            recordInstallerOption(realIo, statePath, 'restartPlatformComfy', depsGate.record.restartPlatformComfy);
        }
        if (depsGate.record.nodeDeps) recordInstallerOption(realIo, statePath, 'nodeDeps', depsGate.record.nodeDeps);
        ownedServices.push(...nodeDepsOwnedServices(depsGate));
        recordOwnedServices(realIo, statePath, ownedServices);
        if (depsGate.failed) {
            printResult(withPre({ ...nodeDepsFailedResult({ gate: depsGate, mode: instance.mode }), node_deps_overrides: depsGate.overrides }), { flags, mode: instance.mode, boot });
            process.exitCode = 1;
            prompt.close();
            return;
        }
    }
    // Node classes are re-checked until the end of the window when the node
    // dependencies were just installed or the ComfyUI is a new process.
    const pidChanged = !!(depsGate && depsGate.pid_changed)
        || (recordedPid != null && instance.pid != null && Number(recordedPid) !== Number(instance.pid));
    const nodeClassesDeadline = (depsGate && depsGate.installed.length > 0) || pidChanged
        ? windowStart + Math.max(comfyWaitMs, 0)
        : null;

    // The machine decides the mode. An explicit --mode that contradicts it is
    // reported, never silently applied: starting a second ComfyUI next to the
    // platform's is exactly the failure this release fixes.
    const mode = instance.mode;
    if (!boot) {
        if (flags.mode && flags.mode !== instance.mode) {
            console.log(`Mode: ${instance.mode} — ${instance.reason}; --mode ${flags.mode} ignored (the machine decides)`);
        } else {
            console.log(`Mode: ${instance.mode} — ${instance.reason}`);
        }
    }
    if (instance.conflicts.length > 0 && !boot) {
        console.log('\nThe recorded installation disagrees with this machine:');
        for (const c of instance.conflicts) console.log(`  ! ${c.message}`);
        console.log('  → corrected for this run and stored in install-state.json');
    }
    if (instance.stop_offer) {
        const pid = instance.stop_offer.pid;
        const question = `Stop the installer's own ComfyUI (pid ${pid})? The platform instance ${instance.foreign.url} is the real one.`;
        let stopIt = false;
        if (yes) stopIt = true;
        else if (prompt.available) stopIt = await prompt.confirm(question, { defaultYes: true });
        else if (!boot) console.log(`  · ${question} (non-interactive — left running; --yes stops it)`);
        if (stopIt) {
            const stopRes = comfyOwner.stopInstallerInstance(realIo, instance.ours);
            if (!boot) console.log(stopRes.stopped ? `✓ installer ComfyUI stopped (pid ${pid})` : `! ${stopRes.reason}`);
        }
    }

    const env = probeEnvironment(realIo, {
        root, workerDir, crypto,
        manifests: loadedManifests,
    });
    await probeMod.hashProbedModels(realIo, env, loadedManifests);

    // The dry-run guard wraps everything handed to the engine so any
    // accidental mutation throws "dry-run violation" instead of executing.
    const io = dryRun ? createDryRunIo(realIo) : realIo;

    // The plan comes FIRST: the prerequisite check must know whether the
    // Python runtime/venv is used at all (a working `existing` ComfyUI with
    // its models already in place needs none). Previously answered steps
    // (a declined optional workflow, a declined model download) are not
    // asked again.
    const priorDecisions = applicableDecisions(priorState, { doctor, yes });
    const { plan, report: planReport } = await resolveAndPlanWithSizes({ io: realIo, manifests: loadedManifests, env, mode, decisions: priorDecisions });

    // Prerequisites & ownership BEFORE any prompt/change: a missing
    // python3.X-venv is reported/installed up front (when the plan uses the
    // runtime), not after the user has answered every question.
    await runHostGates(realIo, {
        paths: [root, workerDir, statePath, resolveToolsDir(flags)].filter(Boolean),
        dryRun,
        venvDir: path.join(root, 'venv'),
        needVenv: planNeedsPythonRuntime({ plan, report: planReport, mode }),
        prompt,
        yes,
        log: logger,
    });

    // Mode was printed above with its reason; the questions are asked below
    // one by one — neither is repeated in the plan text.
    if (!boot) {
        console.log(`Profile: ${plan.profiles.join(' + ')}\n`);
        console.log(renderPlanText(plan, planReport, { questions: false, header: false }));
    }

    const needPrompt = () => {
        if (!prompt.available) {
            console.error('');
            console.error(require('./engine/tty').NO_TTY_MESSAGE);
            process.exit(3);
        }
        return prompt;
    };

    try {
        // CPU-only mode is always announced explicitly and confirmed before any
        // change: the user must see that performance will be significantly lower.
        const device = env.device || (env.gpu ? 'cuda' : 'cpu');
        if (device === 'cpu' && !dryRun) {
            console.log('\n=========================================================================');
            console.log('  CPU-ONLY MODE: no supported GPU was detected.');
            console.log('  A CPU build of PyTorch will be installed and ComfyUI will run');
            console.log('  with --cpu. Performance will be SIGNIFICANTLY lower.');
            console.log('  This mode is intended for the TTS/audio profile test scenario.');
            console.log('=========================================================================');
            if (!yes) {
                const proceed = await needPrompt().confirm('Continue with the CPU-only installation?');
                if (!proceed) {
                    console.log('Aborted — nothing was changed.');
                    process.exit(0);
                }
            }
        }

        if (dryRun) {
            console.log('\n[dry-run] zero mutations performed');
            return;
        }

        if (plan.blocked.length > 0) {
            printFinal({ blocked: plan.blocked, tool: toolCommand(flags), mode, preflight });
            process.exitCode = 1;
            return;
        }

        // Auto-fix: one list, one question — instead of warnings. The ComfyUI
        // address comes from the running process (comfy-owner), verified by
        // GET /system_stats, and is recomputed on EVERY run: port and notebook
        // prefix change between boots, so the remembered .env is not trusted.
        const nodePick = probeMod.pickNodeBinary(realIo);
        const port = flags['comfy-port'] ? Number(flags['comfy-port']) : (instance.port || null);
        let probedUrl = instance.url || null;
        if (!probedUrl && (port || mode !== 'managed')) {
            const envNow = workerMod.readEnvValues(realIo, workerDir);
            const pr = await probeMod.probeComfyUrl(realIo, {
                port: port || Number(envNow.COMFY_PORT) || 8188,
                prefixes: [envNow.NOTEBOOK_PATH, runningComfy && runningComfy.baseurl].filter(Boolean),
            });
            probedUrl = pr.url;
        }
        const desired = engineMod.desiredEnvWiring({
            manifests: loadedManifests,
            nodeBin: nodePick ? nodePick.bin : null,
            comfyUrl: probedUrl,
            comfyPort: port,
            hubUrl,
            hubUrlExplicit: !!flags['hub-url'],
        });
        const fixPlan = fixes.planFixes(realIo, {
            workerDir, desired,
            sourceBundleDir: resolveRepoBundleDir(fs, repoRoot),
            sourceVersion: process.env.ANIMASTOR_WORKER_BUNDLE_VERSION || null, // served by the hub (bootstrap)
        });
        let applyFixes = true;
        if (fixPlan.additions.length > 0 && !boot) {
            console.log(`\nWorker settings to add: ${fixPlan.additions.join(', ')}`);
        }
        if (fixPlan.items.length > 0) {
            if (!boot) {
                console.log('\nThe installer will fix:');
                fixPlan.items.forEach((f, i) => console.log(`  ${i + 1}. ${f.title}`));
            }
            if (flags['no-fix']) applyFixes = false;
            else if (!yes) applyFixes = await needPrompt().confirm(`Fix ${fixPlan.items.length === 1 ? 'it' : `all ${fixPlan.items.length}`}?`, { defaultYes: true });
            if (!applyFixes && !boot) console.log('Not fixing — the remaining problems are listed in the result.');
        }

        const decisions = { ...priorDecisions, apply_fixes: applyFixes };
        // Management tools (the `animastor` command): part of a normal
        // installation; --no-tools opts out, a recorded decision is kept.
        decisions.install_management_tools = await resolveToolsDecision({
            flags, prompt: null, prior: priorToolsDecision(realIo, statePath),
        });
        if (flags['accept-reference-runtime']) decisions.accept_reference_runtime = true;
        if (flags['accept-runtime-change']) decisions.accept_runtime_change = true;
        // Secret VALUES live only in this closure — never in decisions, logs,
        // state, or argv. The engine receives them via secretProvider.
        const secrets = {};

        if (yes) {
            // --yes answers everything EXCEPT what is still declined for this run
            // (see applicableDecisions): optional workflows always, model/node
            // downloads only for the unattended `doctor --yes`.
            const yd = yesDecisions();
            for (const k of ['workflows', 'install_models', 'install_custom_nodes']) {
                if (priorDecisions[k] !== undefined) yd[k] = priorDecisions[k];
            }
            Object.assign(decisions, yd);
        } else if (plan.awaiting_decisions.length > 0) {
            for (const stepId of plan.awaiting_decisions) {
                const step = plan.steps.find((s) => s.id === stepId);
                if (!step || !step.prompt) continue;
                if (stepId === 'worker-key' && decisions.worker_setup === false) {
                    // worker setup was declined — the key prompt is skipped too
                    decisions.worker_key_provided = false;
                    continue;
                }
                if (step.kind === 'secret-prompt') {
                    // Re-install over an already configured worker: the key is
                    // in .env — never ask for it again (a key that the hub
                    // REJECTED is replaced via --new-key, not by re-asking).
                    if (stepId === 'worker-key' && !flags['new-key']
                        && workerMod.hasEnvKey(realIo, workerDir, 'ANIMASTOR_WORKER_TOKEN')) {
                        console.log(`Worker Key: kept from ${path.join(workerDir, '.env')} (already configured — not asked again; use --new-key to replace it)`);
                        decisions.worker_key_provided = true;
                        continue;
                    }
                    // Worker Key step: real hidden input (never a Yes/No confirm —
                    // a typed token must not be misread as an answer). Only the
                    // boolean fact "provided" enters the decisions; the value
                    // itself is handed to the engine through secretProvider.
                    let provided = false;
                    for (const key of step.secret_keys || []) {
                        const value = await needPrompt().secret(`Paste the Worker Key from the Animastor page (${key}, hidden input)`);
                        if (value) {
                            secrets[key] = value;
                            logger.registerSecret(value); // redact from ALL further output
                            provided = true;
                        }
                    }
                    decisions.worker_key_provided = provided;
                    continue;
                }
                // "Cannot be determined automatically — review": there is
                // nothing to choose; continue with the user's ComfyUI as is.
                if (stepId === 'comfyui-update' && (step.prompt.options || [])[0] === 'Review') {
                    console.log(`${String(step.prompt.question).split('\n')[0]} — continuing with the installed ComfyUI as is.`);
                    decisions.comfyui_update = 'yes';
                    continue;
                }
                const answer = await needPrompt().confirm(stepQuestion(step), { defaultYes: true });
                if (step.consent === 'accept_reference_runtime') {
                    decisions.accept_reference_runtime = answer;
                    continue;
                }
                if (stepId === 'comfyui-update') decisions.comfyui_update = answer ? 'yes' : 'no';
                else if (stepId === 'custom-nodes') decisions.install_custom_nodes = answer;
                else if (stepId === 'models') decisions.install_models = answer;
                else if (stepId === 'workflows') decisions.workflows = answer ? 'all' : 'none';
                else if (stepId === 'worker-setup') decisions.worker_setup = answer;
                else if (stepId === 'worker-key') decisions.worker_key_provided = answer;
            }
        }
        if (decisions.worker_setup === undefined) decisions.worker_setup = true;

        // doctor --new-key: the current key was rejected — ask for the new one.
        let replaceWorkerKey = false;
        if (flags['new-key']) {
            const value = await needPrompt().secret('Paste the NEW Worker Key from Animastor → Settings → Workers (hidden input)');
            if (value) {
                secrets.ANIMASTOR_WORKER_TOKEN = value;
                logger.registerSecret(value);
                replaceWorkerKey = true;
            }
        }

        // Re-resolve and rebuild the plan with the recorded decisions — one
        // call shape, so the rebuilt plan always has a resolution report.
        const { plan: plan2 } = resolveAndPlan({ manifests: loadedManifests, env, mode, decisions });
        if (plan2.awaiting_decisions.length > 0) {
            console.error(`\nStill awaiting decisions after prompts (${plan2.awaiting_decisions.join(', ')}) — cannot proceed`);
            process.exit(1);
        }
        if (plan2.blocked.length > 0) {
            printFinal({ blocked: plan2.blocked, tool: toolCommand(flags), mode, preflight });
            process.exitCode = 1;
            return;
        }

        teeToBootLog(logger, { io: realIo, flags, command: doctor ? 'doctor' : 'install' });
        const result = await runInstallation({
            manifests: loadedManifests, mode, io,
            roots: { comfyuiRoot: root, workerDir, statePath, repoRoot, hubUrl, toolsDir: resolveToolsDir(flags) },
            decisions, secretProvider: makeSecretProvider(secrets),
            logger, crypto, env, dryRun,
            options: {
                ...installOptions(flags, { doctor }), term: screen,
                runningComfy: mode !== 'managed' ? runningComfy : null,
                hubUrlExplicit: !!flags['hub-url'],
                nodeBinary: nodePick,
                replaceWorkerKey,
                // 0.2.13: only an interactive run may ask for a new Worker Key
                askWorkerKey: prompt.available && !yes && !boot
                    ? () => prompt.secret('The Worker Key is revoked or wrong. Paste a new Worker Key from Animastor → Settings → Workers (hidden input, Enter = skip)')
                    : null,
                // 0.2.13: the node-deps gate again, for nodes installed by this run
                platformNodeDeps: async (current, extra = {}) => {
                    const g = await platformNodeDepsGate(realIo, {
                        codeChanged: extra.codeChanged || [],
                        instance: current, state: stateStore.loadState(realIo, statePath), root, manifests: loadedManifests, flags, boot, yes, prompt,
                        waitMs: Math.max(180000, comfyWaitMs), logger, statePath, workerDir,
                        otherManifests: otherProfileManifests(priorState, flags.profiles, { logger }), command: doctor ? 'doctor' : 'install',
                    });
                    return { ...g, ownedServices: nodeDepsOwnedServices(g) };
                },
                comfyOwner: instance,
                comfyWaitMs,
                nodeClassesDeadline,
                ownedServices,
                bundleRefreshedEarly: !!(preflight.bundle && preflight.bundle.status === 'updated'),
                restartPlatformComfy: restartPlatformComfyDecision(flags, priorState, { boot }).source === 'flag'
                    ? !!flags['restart-platform-comfy']
                    : (depsGate && depsGate.record.restartPlatformComfy !== undefined ? depsGate.record.restartPlatformComfy : undefined),
                hubVersion,
            },
        });
        await recordBundle();
        printResult(withPre({ ...result, node_deps_overrides: result.results.node_deps_overrides || (depsGate ? depsGate.overrides : []) }), { flags, mode, boot, hubVersion });
    } catch (err) {
        if (err instanceof NoTerminalError) {
            console.error('');
            console.error(err.message);
            process.exit(3);
        }
        throw err;
    } finally {
        prompt.close();
    }
}

function installOptions(flags, { doctor = false } = {}) {
    return {
        // Managed mode starts services by default (engine); these flags only
        // carry an explicit ON (--start-comfy) or OFF (--no-start-comfy).
        startComfyui: flags['start-comfy'] === true ? true : flags['no-start-comfy'] === true ? false : undefined,
        comfyPort: flags['comfy-port'] ? Number(flags['comfy-port']) : undefined,
        verifyTimeoutMs: flags['verify-timeout-ms'] ? Number(flags['verify-timeout-ms']) : undefined,
        // --start-worker: launch the installed worker (node worker.cjs) as a
        // detached daemon after the bundle+.env steps and check it is alive
        // during verification. Without it the worker stays stopped (the
        // installer never starts background services unprompted) — EXCEPT in
        // `doctor`, whose job after a node reboot is to bring the worker back.
        startWorker: flags['start-worker'] === true ? true
            : flags['no-start-worker'] === true ? false
                : (doctor ? true : undefined),
        // Installer 0.2.8: a running worker is restarted only for a changed
        // .env/bundle and never in the middle of a task (engine/worker
        // ensureWorker); the boot path only starts a stopped worker.
        waitJobMs: flags['wait-job-ms'] !== undefined && flags['wait-job-ms'] !== '' ? Number(flags['wait-job-ms']) : undefined,
        forceWorkerRestart: !!flags.force,
        boot: isBootRun(flags, doctor),
    };
}

/**
 * resume — continue an interrupted installation from install-state.json.
 *
 * The state file is the source of "what has been attempted"; disk truth is
 * re-verified for every artifact. If there is NO state file, resume does NOT
 * silently start a new installation.
 */
async function cmdResume(flags) {
    const root = resolveRoot(flags);
    const workerDir = resolveWorkerDir(flags);
    const hubUrl = resolveHubUrl(flags);
    const repoRoot = resolveRepoRoot(flags);
    const statePath = resolveStatePath(flags);
    const crypto = require('crypto');

    const io = createRealIo();
    const check = loadResumableState(io, statePath);
    if (!check.ok) {
        console.log('No resumable installation state found.');
        if (check.reason === 'state-has-no-profiles') {
            console.log(`(state file at ${statePath} exists but records no profiles — cannot resume)`);
        }
        process.exit(1);
    }

    const st = check.state;
    console.log(`Resuming installation of ${st.profiles.join(' + ')}`);
    for (const line of renderResumeSummary(st)) console.log(line);

    // Resume/state semantics after a UID change: an installation created by
    // another user must never be continued under the current one (that is
    // how root-owned files end up inside a user's home).
    await runHostGates(io, {
        paths: [root, statePath, workerDir, resolveToolsDir(flags)].filter(Boolean),
        dryRun: false,
        venvDir: path.join(root, 'venv'),
        needVenv: true,
        prompt: createPrompt(),
        yes: !!flags.yes,
        stateUid: st.owner_uid != null ? st.owner_uid : null,
    });

    let loadedManifests;
    try {
        loadedManifests = st.profiles.map((p) => manifest.loadManifest(p));
    } catch (err) {
        console.error(`fatal: cannot load profile manifests recorded in state: ${err.message}`);
        process.exit(1);
    }

    const mode = st.mode || flags.mode || 'managed';
    const screen = createScreen();
    const logger = createLogger({ io, sink: (line) => screen.print(line) });
    const env = probeEnvironment(io, {
        root, workerDir, crypto,
        manifests: loadedManifests,
    });

    // restored non-secret decisions from state; CLI --yes can still widen them.
    // Explicit consent flags keep their parity with `install` on resume too —
    // a blocked runtime/reference decision must be resolvable via resume.
    const decisions = { ...(st.decisions || {}), ...(flags.yes ? yesDecisions() : {}) };
    if (flags['accept-reference-runtime']) decisions.accept_reference_runtime = true;
    if (flags['accept-runtime-change']) decisions.accept_runtime_change = true;
    // --no-tools / --install-tools override a previously recorded decision on
    // resume too; otherwise the recorded decision (or install default) applies.
    decisions.install_management_tools = await resolveToolsDecision({
        flags, prompt: null, prior: priorToolsDecision(io, statePath),
    });

    teeToBootLog(logger, { io, flags, command: 'resume' });
    const result = await runInstallation({
        manifests: loadedManifests, mode, io,
        roots: { comfyuiRoot: root, workerDir, statePath, repoRoot, hubUrl, toolsDir: resolveToolsDir(flags) },
        decisions,
        secretProvider: null, // secrets are never persisted; enter them via a fresh `install` if truly required
        logger, crypto, env, initialState: st,
        options: { ...installOptions(flags), term: screen },
    });
    printResult(result);
}

function yesDecisions() {
    return {
        comfyui_update: 'yes',
        install_custom_nodes: true,
        install_models: true,
        workflows: 'all',
        worker_setup: true,
        worker_key_provided: true,
    };
}

/**
 * uninstall — remove what the Animastor installer installed, guided by the
 * installation state/manifest. Components that existed before the installer
 * ran are recorded as not-owned and are never removed.
 *
 * Interactive: full-uninstall or per-group Да/Нет questions, with a summary
 * of the exact deletion list shown before anything is removed.
 */
async function cmdUninstall(flags) {
    const io = createRealIo();
    const statePath = resolveStatePath(flags);
    const home = flags.home || homeDir() || null;
    const dryRun = flags['dry-run'] || false;
    const yes = flags.yes || false;
    const full = flags.all || false;

    const record = uninstaller.loadInstallRecord(io, statePath);
    if (!record) {
        console.log(`No Animastor installation state found at ${statePath}.`);
        console.log('Without the install manifest the uninstaller cannot determine');
        console.log('what was installed by Animastor — and will not guess or delete');
        console.log('anything by name. Remove leftover directories manually if needed.');
        process.exit(1);
    }
    if (record.corrupt) {
        console.error(`Install state at ${statePath} is unreadable (${record.error}).`);
        console.error('Refusing to uninstall without a valid manifest — nothing was removed.');
        process.exit(1);
    }

    // Ownership note: an install created under sudo carries root-owned files.
    // Removing those legitimately requires root — warn instead of blocking.
    const uninstallUid = prereq.currentUid();
    if (record.owner_uid != null && uninstallUid != null && record.owner_uid !== uninstallUid) {
        const ownerDesc = record.owner_uid === 0 ? 'root' : `uid ${record.owner_uid}`;
        console.warn(`Warning: this installation was created by ${ownerDesc}, but you are running as uid ${uninstallUid}.`);
        console.warn('Removal of root-owned files will fail without elevated privileges (sudo).');
    }

    const plan = uninstaller.buildUninstallPlan(io, { state: record, statePath, home });
    console.log(uninstaller.renderUninstallPlan(plan, { state: record }));
    console.log('');

    if (plan.removable_count === 0) {
        console.log('Nothing recorded as installed by Animastor was found on disk — nothing to remove.');
        process.exit(0);
    }

    const answers = {};
    const prompt = createPrompt();
    if (full || yes) {
        for (const g of uninstaller.GROUPS) answers[g.key] = true;
        console.log(full ? 'Mode: FULL uninstall — every removable component listed above will be deleted.' : 'Mode: auto-confirmed (--yes) — every removable component will be deleted.');
    } else {
        const mode = await prompt.select(
            'Choose uninstall mode:',
            [
                'Full uninstall — remove EVERYTHING installed by Animastor',
                'Selective — decide per component',
            ],
        );
        if (mode.startsWith('Full')) {
            for (const g of uninstaller.GROUPS) answers[g.key] = true;
        } else {
            for (const g of uninstaller.GROUPS) {
                // only ask about groups that actually have removable items
                const group = plan.groups.find((x) => x.key === g.key);
                if (!group || !group.items.some((i) => i.removable)) continue;
                answers[g.key] = await prompt.confirm(`Remove ${g.title}?`);
            }
        }
    }

    // Final confirmation: show exactly what will be removed
    const willRemove = [];
    for (const g of plan.groups) {
        if (answers[g.key] !== true) continue;
        for (const it of g.items) {
            if (it.removable) willRemove.push(it.path);
        }
    }
    if (willRemove.length === 0) {
        console.log('\nNothing selected for removal — exiting.');
        prompt.close();
        process.exit(0);
    }
    console.log('\nThe following paths will be REMOVED:');
    for (const p of willRemove) console.log(`  - ${p}`);
    if (!yes) {
        const proceed = await prompt.confirm('\nExecute the uninstall now?');
        if (!proceed) {
            console.log('Aborted — nothing was removed.');
            prompt.close();
            process.exit(0);
        }
    }
    prompt.close();

    const outcome = uninstaller.runUninstallation(io, {
        plan, answers, statePath, dryRun,
        log: createLogger({ io }),
    });
    console.log('');
    console.log(uninstaller.renderUninstallResult(outcome));
    process.exit(outcome.failed > 0 ? 1 : 0);
}

async function cmdVerify(flags) {
    const root = resolveRoot(flags);
    const workerDir = resolveWorkerDir(flags);
    const hubUrl = resolveHubUrl(flags);
    const crypto = require('crypto');
    const io = createRealIo();

    const loadedManifests = flags.profiles.length > 0
        ? flags.profiles.map((p) => manifest.loadManifest(p))
        : [manifest.loadManifest('image/qwen-image')]; // default

    const env = await probeMod.hashProbedModels(io, probeEnvironment(io, {
        root, workerDir, crypto, workerType: loadedManifests[0].worker_bundle.worker_type, manifests: loadedManifests,
    }), loadedManifests);
    const report = resolver.resolveInstallation({ manifests: loadedManifests, environment: env, mode: 'existing' });
    const { buildVerificationReport } = require('./verification-report');
    const ver = buildVerificationReport({ report, live: {} });
    console.log(ver.text);
}

/**
 * Final block of an install/doctor run: warnings, then ONE result section —
 * either every check ✓ and "Done", or one line of cause + one exact fix
 * command per ✗ (no "scroll up").
 */
/** Blocked steps + host remediation as summary items (shared by both outputs). */
function resultExtras(result, tool) {
    const extra = preflightExtras(result.preflight);
    // Version replacements of the node-deps overlay (installer 0.2.6).
    extra.push(...overridesMod.resultItems(result.node_deps_overrides));
    for (const b of result.blocked || []) {
        let fix = result.remediation && result.remediation.command ? `${result.remediation.command} && ${tool} doctor` : `${tool} doctor`;
        if (/accept_runtime_change/.test(b.reason || '')) fix = `if ComfyUI already works, this can be ignored; to let the installer replace the runtime run: ${tool} doctor --accept-runtime-change`;
        else if (/accept_reference_runtime/.test(b.reason || '')) fix = `${tool} doctor --accept-reference-runtime`;
        extra.push({ ok: false, label: `Step "${b.step}"`, detail: b.reason, fix });
    }
    if (result.remediation && (result.blocked || []).length === 0) {
        extra.push({
            ok: false,
            label: 'Host prerequisite',
            detail: `${result.remediation.summary || result.remediation.code}${result.remediation.package ? ` (package ${result.remediation.package})` : ''}`,
            fix: result.remediation.command ? `${result.remediation.command} && ${tool} doctor` : `${tool} doctor`,
        });
    }
    return extra;
}

/**
 * Boot script output: EXACTLY one line plus the exit code — a node that
 * reboots must not need a human to read a 200-line plan, and the one line
 * must say whether the worker is back. `--yes` means zero questions.
 */
function printOneLineSummary(result, { flags = {}, mode = null } = {}) {
    const tool = toolCommandPath(flags);
    const summary = renderFinalSummary({
        verification: result.verification, e2e: result.e2e || [],
        extra: resultExtras(result, tool), tool, mode: mode || result.mode,
    });
    const owner = result.results && result.results.comfy_owner;
    const worker = ((result.results && result.results.worker) || []).find((w) => w.id === 'worker-process');
    const what = [
        `mode ${mode || result.mode}`,
        owner && owner.url ? `ComfyUI ${owner.url}` : 'ComfyUI not reachable',
        worker && worker.started ? `worker pid ${worker.pid}${worker.action === 'left' ? ' (left as is)' : ''}` : 'worker not started',
        `current job: ${currentJobOf(result, flags)}`,
    ].join(', ');
    const head = summary.ok ? 'OK' : `FAILED — ${summary.failures.length} problem(s)`;
    console.log(`animastor doctor: ${head} — ${what} (${tool})`);
    if (!summary.ok) {
        for (const f of summary.failures) {
            console.log(`  ✗ ${f.label}: ${f.detail || ''}${f.fix ? ` — fix: ${f.fix}` : ''}`);
            const note = foreignRestartNote(f.fix, owner && owner.pid);
            if (note) console.log(`    ${note}`);
        }
        process.exitCode = 1;
    }
}

/** "none" | "<job_id>" | "unknown" — the worker's task at the end of the run (installer 0.2.8). */
function currentJobOf(result, flags = {}) {
    const known = result && result.results && result.results.current_job;
    if (known) return known;
    // The engine did not run (e.g. the platform's ComfyUI never came up):
    // read the running worker's log directly.
    try {
        return workerMod.currentJobLabel(createRealIo(), { workerDir: resolveWorkerDir(flags), platformAdapter: PLATFORM_ADAPTER });
    } catch (_) {
        return 'unknown';
    }
}

function printResult(result, { flags = {}, mode = null, boot = false } = {}) {
    if (boot) {
        printOneLineSummary(result, { flags, mode });
        return;
    }
    if (result.warnings.length > 0) {
        console.log('\nWarnings:');
        for (const w of result.warnings) console.log(`  ! ${w}`);
    }
    const tool = (result.results && result.results.management_tools && result.results.management_tools.command) || toolCommand(flags);
    const extra = resultExtras(result, tool);
    const summary = renderFinalSummary({ verification: result.verification, e2e: result.e2e || [], extra, tool, mode: mode || result.mode, comfyPid: ((result.results && result.results.comfy_owner) || {}).pid || null });
    console.log(summary.text);
    console.log(`current job: ${currentJobOf(result, flags)}`);
    // The full path is printed even when ~/.local/bin is already in PATH:
    // after a node reboot the PATH block is gone, and a copy-pasted relative
    // `animastor` must not be the only way to run the command.
    console.log(`\nAnimastor command: ${toolCommandPath(flags)}`);
    // The node startup script is this ONE line on both node types (0.2.4).
    console.log(`Node startup script (one line): ${startupScriptLine(flags)}`);
    // A failed/blocked installation must be visible in the exit code so
    // scripts (and the E2E smoke test) can react.
    if (!summary.ok || result.status === 'failed' || result.status === 'blocked') process.exitCode = 1;
}

/** Result block for a plan that is blocked before anything ran. */
function printFinal({ blocked = [], tool = 'animastor', mode = null, preflight = null }) {
    const extra = [...preflightExtras(preflight), ...blocked.map((b) => ({ ok: false, label: `Step "${b.step || b.id || 'plan'}"`, detail: b.reason, fix: `${tool} doctor` }))];
    console.log(renderFinalSummary({ extra, tool, mode }).text);
}

/**
 * validate-manifests — check all manifests for completeness and readiness.
 *
 * Validates:
 *   - JSON schema compliance
 *   - All required dependencies have confirmed sources
 *   - Download planner reports READY for all required models
 *   - Auth requirements are documented
 *   - Checksums are present where possible
 */
async function cmdValidateManifests(flags) {
    const loadedManifests = manifest.loadAllManifests();
    const profiles = Object.keys(loadedManifests);
    let allReady = true;
    const hasHfToken = !!(process.env.HF_TOKEN || process.env.HUGGINGFACE_HUB_TOKEN);

    console.log('Installer Manifest Validation');
    console.log(`Profiles found: ${profiles.length}`);
    console.log(`System HF token: ${hasHfToken ? 'available' : 'not set'}`);
    console.log('');

    for (const profileId of profiles) {
        const m = loadedManifests[profileId];
        const validation = m._validation;
        console.log(`${m.profile.id}`);
        console.log(`  Status: ${m.status}`);
        console.log(`  Revision: ${m.revision}`);

        // Show validation errors/warnings
        if (validation && validation.errors.length > 0) {
            console.log(`  ERRORS: ${validation.errors.length}`);
            for (const e of validation.errors) console.log(`    - ${e}`);
        }
        if (validation && validation.warnings.length > 0) {
            console.log(`  Warnings: ${validation.warnings.length}`);
            for (const w of validation.warnings) console.log(`    - ${w}`);
        }

        // Check dependencies
        const deps = m.dependencies || [];
        const requiredModels = deps.filter((d) => (d.kind === 'model' || d.kind === 'model_repo') && d.requirement === 'required');
        const requiredNodes = deps.filter((d) => d.kind === 'custom_node' && d.requirement === 'required');

        console.log(`  Required models: ${requiredModels.length}`);
        console.log(`  Required nodes: ${requiredNodes.length}`);

        // Check each model source
        let profileReady = true;
        for (const dep of requiredModels) {
            const src = dep.source || {};
            const hasRepo = !!src.repository;
            const hasFilePath = !!src.file_path || dep.kind === 'model_repo';
            const verified = src.verification === 'confirmed';
            const hasChecksum = !!(dep.checksum && dep.checksum.value);
            const gated = !!src.gated;

            let status = 'READY';
            if (!hasRepo || !verified) {
                status = 'BLOCKED — source not verified';
                profileReady = false;
            } else if (gated && !hasHfToken) {
                status = 'BLOCKED — gated model, no HF token';
                profileReady = false;
            }

            const check = hasRepo ? '\u2713' : '\u2717';
            const gatedMark = gated ? ' (gated)' : '';
            const checksumMark = hasChecksum ? '' : ' [no sha256]';
            console.log(`    ${check} ${dep.id}${gatedMark}: ${status}${checksumMark}`);
        }

        // Check custom nodes
        for (const dep of requiredNodes) {
            const src = (dep.install || {}).source || {};
            const hasRepo = !!src.repository;
            const hasCommit = !!src.commit;
            const verified = src.verification === 'confirmed';
            let status = 'READY';
            if (!hasRepo || !hasCommit || !verified) {
                status = 'BLOCKED — commit not pinned';
                profileReady = false;
            }
            const check = (hasRepo && hasCommit) ? '\u2713' : '\u2717';
            console.log(`    ${check} ${dep.id}: ${status}`);
        }

        // Check workflows
        const workflows = (m.workflows || {}).artifacts || [];
        console.log(`  Workflows: ${workflows.length}`);
        for (const wf of workflows) {
            const check = wf.baseline_sha256 ? '\u2713' : '\u2717';
            console.log(`    ${check} ${wf.id}${wf.baseline_sha256 ? '' : ' [no sha256]'}`);
        }

        if (!profileReady) allReady = false;
        console.log('');
    }

    console.log(`\nOVERALL: ${allReady ? 'READY' : 'BLOCKED'}`);
    if (!allReady) {
        console.log('Some profiles have unresolved dependencies. See above for details.');
        process.exit(1);
    }
}

// ---------------------------------------------------------------------------
// Management tools — status / monitor / reboot (shared runtime logic lives in
// management.js; these handlers only resolve targets, guard access, render
// through the shared terminal renderer and set exit codes)
// ---------------------------------------------------------------------------

/** Resolve targets for a tool command; exit 2 when no installation is found. */
function managementTargetsOrExit(io, flags, label) {
    const targets = managementTargets(io, flags);
    if (!targets.found) {
        console.log(`${label}`);
        console.log('');
        console.log('✗ installation not found');
        console.log(`  (looked for state at ${targets.statePath || '—'}, root ${targets.comfyuiRoot || '—'}, worker ${targets.workerDir || '—'})`);
        process.exitCode = 2;
        return null;
    }
    return targets;
}

async function cmdStatus(flags) {
    const io = createRealIo();
    const targets = managementTargetsOrExit(io, flags, 'Animastor status');
    if (!targets) return;
    if (!guardManagementAccess(io, targets)) return;
    const screen = createScreen();
    const snapshot = await management.collectStatus(io, targets);
    for (const line of management.renderStatus(snapshot).split('\n')) screen.print(line);
    process.exitCode = management.statusExitCode(snapshot);
}

async function cmdMonitor(flags) {
    const io = createRealIo();
    const targets = managementTargetsOrExit(io, flags, 'Animastor ComfyUI Monitor');
    if (!targets) return;
    if (!guardManagementAccess(io, targets)) return;
    const screen = createScreen();
    const data = await management.collectMonitor(io, targets, {
        historyMax: flags['history-max'] ? Number(flags['history-max']) : 24,
    });
    for (const line of management.renderMonitor(data).split('\n')) screen.print(line);
    process.exitCode = data.api.ok ? 0 : 1;
}

async function cmdRebootWorker(flags) {
    const io = createRealIo();
    const targets = managementTargetsOrExit(io, flags, 'Animastor Worker restart');
    if (!targets) return;
    if (!guardManagementAccess(io, targets)) return;
    const screen = createScreen();
    let res;
    try {
        res = await management.restartWorker(io, targets, { term: screen });
    } catch (err) {
        screen.print(`[✗] Worker restart failed: ${err.message}`);
        process.exitCode = 1;
        return;
    }
    if (res.ok && res.healthy) {
        screen.print('[✓] Worker is healthy');
        process.exitCode = 0;
    } else {
        screen.print(`[✗] Worker restart failed: ${res.detail || 'unknown reason'}`);
        process.exitCode = 1;
    }
}

async function cmdRebootComfyUI(flags) {
    const io = createRealIo();
    const targets = managementTargetsOrExit(io, flags, 'Animastor ComfyUI restart');
    if (!targets) return;
    if (!guardManagementAccess(io, targets)) return;
    const screen = createScreen();
    let res;
    try {
        res = await management.restartComfyUI(io, targets, {
            term: screen,
            verifyTimeoutMs: flags['verify-timeout-ms'] ? Number(flags['verify-timeout-ms']) : 120000,
        });
    } catch (err) {
        screen.print(`[✗] ComfyUI restart failed: ${err.message}`);
        process.exitCode = 1;
        return;
    }
    if (res.ok && res.up !== false) {
        screen.print(`[✓] API ready on :${res.port}`);
        process.exitCode = 0;
    } else if (res.ok) {
        screen.print(`[!] ComfyUI restarted but the API is not ready: ${res.detail || 'unknown reason'}`);
        process.exitCode = 1;
    } else {
        screen.print(`[✗] ComfyUI restart failed: ${res.detail || 'unknown reason'}`);
        process.exitCode = 1;
    }
}

// ---------------------------------------------------------------------------
// animastor start | stop | logs | doctor
// ---------------------------------------------------------------------------

/** True when this installation owns its ComfyUI (managed mode). */
function ownsComfyUI(targets) {
    const st = targets.state;
    return !!(st && ((st.components && st.components.comfyui && st.components.comfyui.owned) || st.mode === 'managed'));
}

/**
 * animastor start — bring the installation up and PROVE it: the managed
 * ComfyUI (never the user's own), then the worker; READY only after the
 * worker logged "ComfyUI ready" and the hub confirmed the heartbeat.
 */
async function cmdStart(flags) {
    const io = createRealIo();
    const targets = managementTargetsOrExit(io, flags, 'Animastor start');
    if (!targets) return;
    if (!guardManagementAccess(io, targets)) return;
    const screen = createScreen();
    // PATH is re-applied on EVERY start: E2E nodes reset ~/.bashrc and
    // ~/.profile on boot while ~/.local/bin/animastor survives.
    const pathEntry = management.restoreCommandPath(io, { linkDir: management.defaultLinkDir(), home: homeDir() });
    if (pathEntry.updated.length > 0) screen.print(`PATH block restored: ${pathEntry.updated.join(', ')}`);
    const envVals = workerMod.readEnvValues(io, targets.workerDir);
    // ComfyUI: mode and address come from the MACHINE (comfy-owner), not from
    // the remembered .env — the platform's port/prefix change between boots.
    const instance = await comfyOwner.resolveComfyOwner(io, { state: targets.state, root: targets.comfyuiRoot });
    const managed = instance.mode === 'managed';
    const port = instance.port || targets.port || Number(envVals.COMFY_PORT) || 8188;
    let comfyUrl = instance.url || envVals.COMFY_URL || `http://127.0.0.1:${port}`;
    let stats = instance.present ? await comfyuiMod.systemStats(io, comfyUrl) : null;
    if (!stats && managed && targets.comfyuiRoot && io.fs.existsSync(targets.comfyuiRoot)) {
        await screen.withBusy('Starting ComfyUI', async () => {
            comfyuiMod.startComfyUI(io, { root: targets.comfyuiRoot, port, device: targets.device });
            const up = await comfyuiMod.waitForApi(io, `http://127.0.0.1:${port}`, { timeoutMs: flags['verify-timeout-ms'] ? Number(flags['verify-timeout-ms']) : 120000 });
            if (up.ok) comfyUrl = `http://127.0.0.1:${port}`;
        });
        stats = await comfyuiMod.systemStats(io, comfyUrl);
    }
    if (!stats && instance.owner === 'foreign') {
        screen.print(`! the platform's ComfyUI (pid ${instance.pid}) does not answer at ${comfyUrl} yet`);
    }
    // Autostart entry kept in sync with the current command (old script → .bak).
    const wrap = management.ensureStartWorkerWrapper(io, { workerDir: targets.workerDir, animastorPath: toolCommandPath(flags) });
    if (wrap.status === 'replaced' || wrap.status === 'created') {
        screen.print(`autostart: ${wrap.path} → animastor start${wrap.backup ? ` (old script: ${wrap.backup})` : ''}`);
    }
    let start = null;
    let ready = null;
    if (stats) {
        start = workerMod.startWorker(io, { workerDir: targets.workerDir });
        if (start.started && start.alive) {
            if (start.already_running) {
                screen.print(start.busy_job
                    ? `worker already running (pid ${start.pid}), busy with ${start.busy_job} — its .env changed, restart deferred until the task finishes (run \`${toolCommand(flags)} doctor\`)`
                    : `worker already running (pid ${start.pid})`);
            }
            ready = await screen.withBusy('Waiting for the worker (ComfyUI ready → hub heartbeat)', () => workerMod.waitForWorkerReady(io, {
                workerDir: targets.workerDir, pid: start.pid, logFile: start.logFile, logOffset: start.logOffset || 0,
            }));
        }
    }
    const checks = await engineMod.endToEndChecks(io, {
        mode: managed ? 'managed' : 'existing', comfyUrl: stats ? comfyUrl : null, comfyPort: port,
        hubUrl: envVals.HUB_URL || resolveHubUrl(flags), workerWanted: !!stats, workerStart: start, workerReady: ready,
        tool: toolCommand(flags),
    });
    const summary = renderFinalSummary({ e2e: checks, tool: toolCommand(flags), mode: managed ? 'managed' : 'existing' });
    for (const line of summary.text.split('\n')) screen.print(line);
    screen.print(`\nAnimastor command: ${toolCommandPath(flags)}`);
    process.exitCode = summary.ok ? 0 : 1;
}

/** animastor stop — stop this installation's worker (and its managed ComfyUI; never the user's own). */
async function cmdStop(flags) {
    const io = createRealIo();
    const targets = managementTargetsOrExit(io, flags, 'Animastor stop');
    if (!targets) return;
    if (!guardManagementAccess(io, targets)) return;
    const w = await workerMod.stopManagedWorker(io, { workerDir: targets.workerDir });
    console.log(w.stopped ? `✓ worker stopped (pid ${w.pid})` : `· worker: ${w.reason}`);
    if (ownsComfyUI(targets) && targets.comfyuiRoot) {
        const pids = comfyuiMod.findManagedComfyUIPids(io, { root: targets.comfyuiRoot });
        for (const pid of pids) {
            try { process.kill(pid, 'SIGTERM'); console.log(`✓ ComfyUI stopped (pid ${pid})`); } catch (_) { /* gone */ }
        }
        if (pids.length === 0) console.log('· ComfyUI: not running');
    } else {
        console.log('· ComfyUI: not managed by Animastor — left running');
    }
}

/** animastor logs [-f] [--lines N] — the worker log of this installation. */
async function cmdLogs(flags) {
    const io = createRealIo();
    const targets = managementTargetsOrExit(io, flags, 'Animastor logs');
    if (!targets) return;
    const file = workerMod.workerLogPath(targets.workerDir);
    if (!fs.existsSync(file)) {
        console.log(`no worker log yet (${file}) — start the worker: ${toolCommand(flags)} start`);
        process.exitCode = 1;
        return;
    }
    const n = String(Number(flags.lines) > 0 ? Number(flags.lines) : 100);
    console.error(`==> ${file}`);
    const { spawn } = require('child_process');
    await new Promise((resolve) => {
        const child = spawn('tail', flags.follow ? ['-n', n, '-F', file] : ['-n', n, file], { stdio: 'inherit' });
        child.on('close', (code) => { process.exitCode = code || 0; resolve(); });
    });
}

async function cmdDoctor(flags, deps = {}) {
    return cmdInstall(flags, { ...deps, doctor: true });
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
    const args = parseArgs(process.argv);
    const pkg = require('../../package.json');
    // A command line this version does not understand is never "best
    // effort": an ignored option silently changes what the run does.
    if (args.errors.length > 0) {
        for (const e of args.errors) console.error(`animastor-installer ${pkg.version}: ${e}`);
        console.error(`Run with --help for the list of commands and options (this is installer ${pkg.version}).`);
        process.exit(USAGE_EXIT);
    }
    if (args.flags.help) args.command = null;
    // install/doctor print the full banner; the everyday tool commands stay quiet.
    if (!['install', 'doctor', 'start', 'stop', 'logs', 'status', 'boot'].includes(args.command)) {
        console.log(`animastor-installer v${pkg.version} (platform: ${PLATFORM_RUNTIME.platform}, deployment: ${PLATFORM_RUNTIME.deployment})`);
    }
    printPlatformNotices();
    switch (args.command) {
        case 'start':
            await cmdStart(args.flags);
            break;
        case 'stop':
            await cmdStop(args.flags);
            break;
        case 'logs':
            await cmdLogs(args.flags);
            break;
        case 'doctor':
            await cmdDoctor(args.flags);
            break;
        case 'boot':
            await cmdBoot(args.flags);
            break;
        case 'detect':
            await cmdDetect(args.flags);
            break;
        case 'plan':
            await cmdPlan(args.flags);
            break;
        case 'install':
            await cmdInstall(args.flags);
            break;
        case 'verify':
            await cmdVerify(args.flags);
            break;
        case 'validate':
            await cmdValidateManifests(args.flags);
            break;
        case 'resume':
            await cmdResume(args.flags);
            break;
        case 'uninstall':
            await cmdUninstall(args.flags);
            break;
        case 'status':
            await cmdStatus(args.flags);
            break;
        case 'monitor':
            await cmdMonitor(args.flags);
            break;
        case 'reboot-worker':
            await cmdRebootWorker(args.flags);
            break;
        case 'reboot-comfyui':
            await cmdRebootComfyUI(args.flags);
            break;
        default:
            console.error('Usage: animastor-installer <detect|plan|install|verify|validate|resume|uninstall|start|stop|status|logs|doctor|boot|monitor|reboot-worker|reboot-comfyui> [options]');
            console.error('  --profile P[,P2]   Generation profile id');
            console.error('  --mode MODE        managed | existing | shared');
            console.error('  --root PATH        ComfyUI root (default: ~/ComfyUI)');
            console.error('  --worker-dir PATH  Worker bundle dir');
            console.error('  --hub-url URL      GPU Hub URL');
            console.error('  --yes              Auto-confirm all prompts');
            console.error('  --dry-run          Show plan only; zero mutations');
            console.error('  managed mode starts ComfyUI + worker automatically and picks');
            console.error('  a free port when 8188 is taken; opt out:');
            console.error('    --no-start-comfy  --no-start-worker  --comfy-port N');
            console.error('  management (the `animastor` command in PATH):');
            console.error('    animastor start | stop | status | logs [-f] | doctor [--new-key] [--wait-job-ms N] [--force] | boot');
            console.error('    boot: node startup script — detaches `doctor --yes` (log ~/animastor/logs/bootstrap.log), exits 0');
            console.error('    --restart-platform-comfy / --no-restart-platform-comfy  restart the platform ComfyUI after node deps (a process started outside the installer: its jobs are lost)');
            console.error('    --no-self-update  doctor/boot: skip the hub installer version check (offline runs skip it themselves)');
    console.error('    --accept-node-deps-overrides  consent: the node-deps overlay may replace a package another profile / ComfyUI core uses');
            console.error('    (also: monitor | reboot-worker | reboot-comfyui)');
            console.error('    (--state/--root/--worker-dir/--port override discovery)');
            console.error('    installer flags: --install-tools / --no-tools / --tools-dir PATH');
            console.error('  uninstall flags:');
            console.error('    --all            Full uninstall (remove everything recorded as installed by Animastor)');
            console.error('    --state PATH     Install state file path');
            process.exit(args.flags.help ? 0 : 1);
    }
}

if (require.main === module) {
    main().catch((err) => {
        console.error(`fatal: ${err.message}`);
        process.exit(1);
    });
}

module.exports = {
    stepQuestion, parseArgs, BOOLEAN_FLAGS, VALUE_FLAGS, COMMANDS, USAGE_EXIT, cmdDetect, cmdPlan, cmdInstall, cmdStart, cmdStop, cmdLogs, cmdDoctor,
    printResult, printOneLineSummary, resultExtras, cmdVerify, cmdValidateManifests, cmdResume,
    cmdUninstall, cmdStatus, cmdMonitor, cmdRebootWorker, cmdRebootComfyUI, resolveAndPlan,
    makeSecretProvider, resolveToolsDecision, resolveToolsDir, installOptions, runHostGates,
    PLATFORM_RUNTIME, printPlatformNotices, homeDir,
    toolCommand, toolCommandPath, detectHubVersion, priorReusableDecisions, applicableDecisions, isBootRun,
    missingRequiredHostPackages, shouldWaitForPlatformComfy, platformComfyGate, platformComfyMissingResult,
    restartPlatformComfyDecision, platformNodeDepsGate, nodeDepsFailedResult, recordInstallerOption,
    cmdBoot, bootChildArgs, bootLogPath, teeToBootLog, startupScriptLine,
    preflightSelfUpdate, preflightExtras, installedToolsVersion, ownVersion,
    preflightSelfUpdateFromHub, reexecCli, persistentInstallerDir, recordedManifests,
    nodeDepsOwnedServices, recordOwnedServices, otherProfileManifests, overridesStep,
};
