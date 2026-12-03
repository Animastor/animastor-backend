'use strict';

/**
 * Installer banner and the final result block.
 *
 * The final block is the ONLY thing a user has to read after a run: either
 * every check is ✓ and "Done — return to the Animastor page", or every ✗ is
 * one line of cause plus one exact fix command. Nothing refers to output
 * "above".
 */

const BANNER = [
    '    _    _   _ ___ __  __    _    ____ _____ ___  ____  ',
    '   / \\  | \\ | |_ _|  \\/  |  / \\  / ___|_   _/ _ \\|  _ \\ ',
    '  / _ \\ |  \\| || || |\\/| | / _ \\ \\___ \\ | || | | | |_) |',
    ' / ___ \\| |\\  || || |  | |/ ___ \\ ___) || || |_| |  _ < ',
    '/_/   \\_\\_| \\_|___|_|  |_/_/   \\_\\____/ |_| \\___/|_| \\_\\',
];

/**
 * @param {object} v { installer, worker, profile, profileRevision, hub, bootstrap, platform }
 * @returns {string}
 */
function renderBanner(v = {}) {
    const val = (x) => (x ? String(x) : 'unknown');
    const profile = v.profile ? `${v.profile}${v.profileRevision ? ` (${v.profileRevision})` : ''}` : '—';
    return [
        ...BANNER,
        '',
        `  GPU worker installer ${val(v.installer)}${v.platform ? ` · ${v.platform}` : ''}`,
        `  worker bundle ${val(v.worker)} · profile ${profile}`,
        `  hub ${val(v.hub)}${v.bootstrap ? ` · bootstrap ${v.bootstrap}` : ''}`,
        '',
    ].join('\n');
}

/**
 * Exact fix for a failed verification check (label from
 * verification-report.js). `tool` is the `animastor` command (or its
 * absolute path when not in PATH).
 */
function fixForCheck(check, { tool = 'animastor', mode = null } = {}) {
    switch (check.label) {
        case 'GPU':
            return 'install the NVIDIA driver so that `nvidia-smi` works, then run: ' + `${tool} doctor`;
        case 'VRAM':
            return 'use a GPU with more VRAM (see the profile minimum on the Animastor setup page)';
        case 'ComfyUI running':
        case 'ComfyUI API':
            return mode === 'managed' ? `${tool} start` : `start your ComfyUI, then run: ${tool} doctor`;
        case 'Worker registration':
        case 'GPU Hub registration':
            // 0.2.13: only a 401/403 is answered with a new key
            if (check.cause && check.cause.kind === 'hub') return `check that this machine reaches the hub (the Worker Key is not the cause), then run: ${tool} doctor`;
            return `create a new Worker Key in Animastor → Settings → Workers, then run: ${tool} doctor --new-key`;
        case 'Worker process':
            return `${tool} start`;
        case 'ComfyUI node classes': {
            // Installer 0.2.5: one fix per CAUSE; never a bare `doctor` that
            // repeats the same check (live loop E2E 02.11).
            const cause = check.cause || {};
            const foreign = cause.owner === 'foreign' || (cause.owner == null && mode !== 'managed');
            if (cause.kind === 'deps-missing') return `${tool} doctor --yes${foreign ? ' --restart-platform-comfy' : ''}`;
            if (cause.kind === 'restart-needed') return foreign ? `${tool} doctor --restart-platform-comfy` : `${tool} reboot-comfyui`;
            if (cause.kind === 'import-failed') {
                return `fix the import error of the custom node shown above${cause.log_source ? ` (ComfyUI log: ${cause.log_source})` : ''}, then run: ${foreign ? `${tool} doctor --restart-platform-comfy` : `${tool} reboot-comfyui`}`;
            }
            return foreign
                ? `restart ComfyUI from the platform console (or: ${tool} doctor --restart-platform-comfy) and check its log for "IMPORT FAILED"`
                : `${tool} reboot-comfyui, then check <ComfyUI>/comfyui-installer.log for "IMPORT FAILED"`;
        }
        case 'Runtime':
            return /incompatible|version_mismatch/.test(String(check.detail || ''))
                ? `if ComfyUI already works, this can be ignored; to let the installer replace the torch/python runtime run: ${tool} doctor --accept-runtime-change`
                : `${tool} doctor`;
        default:
            return `${tool} doctor`;
    }
}

/** Verification labels already covered by the end-to-end checks. */
const COVERED_BY_E2E = new Set(['ComfyUI running', 'ComfyUI API', 'Worker process']);

/**
 * Build the final block.
 * @param {object} args
 * @param {object|null} args.verification - buildVerificationReport() result
 * @param {Array} [args.e2e] - engine endToEndChecks() result
 * @param {Array} [args.extra] - additional { ok, label, detail, fix } items (blocked steps, remediation)
 * @returns {{ ok: boolean, text: string, failures: Array }}
 */
function renderFinalSummary({ verification = null, e2e = [], extra = [], tool = 'animastor', mode = null, comfyPid = null } = {}) {
    const items = [];
    for (const c of extra || []) items.push(c);
    const keyReported = (e2e || []).some((c) => c.id === 'hub-auth' && c.ok === false);
    const e2eIds = new Set((e2e || []).map((c) => c.label));
    for (const c of (verification && verification.checks) || []) {
        if (c.verdict !== false) continue;
        if (COVERED_BY_E2E.has(c.label) && e2e && e2e.length > 0) continue;
        if (e2eIds.has(c.label)) continue;
        if (keyReported && /^(Worker|GPU Hub) registration$/.test(c.label)) continue;
        items.push({ ok: false, label: c.label, detail: c.detail, fix: fixForCheck(c, { tool, mode }) });
    }
    for (const c of e2e || []) items.push(c);

    const failures = items.filter((c) => c.ok === false);
    const lines = ['', '==================== RESULT ===================='];
    for (const c of items) {
        // ok: 'info' → [i], 'warn' → ! (installer 0.2.6: node-deps overlay
        // version replacements) — shown, never counted as a failure.
        const mark = c.ok === true ? '✓' : c.ok === false ? '✗' : c.ok === 'info' ? '[i]' : c.ok === 'warn' ? '!' : '·';
        lines.push(`${mark} ${c.label}${c.detail ? `: ${oneLine(c.detail)}` : ''}`);
        if (c.ok === false && c.fix) lines.push(`    fix: ${c.fix}`);
        const note = c.ok === false ? foreignRestartNote(c.fix, comfyPid) : null;
        if (note) lines.push(`    ${note}`);
    }
    lines.push('');
    if (failures.length === 0) {
        lines.push('Done — return to the Animastor page: the worker shows ONLINE.');
    } else {
        lines.push(`${failures.length} problem(s) left — run the fix command(s) above; \`${tool} doctor\` re-checks and fixes what it can.`);
    }
    return { ok: failures.length === 0, text: lines.join('\n'), failures };
}

/**
 * A fix with --restart-platform-comfy stops a process the installer did not
 * start: said next to EVERY such fix (0.2.13), the command itself stays
 * copy-pasteable.
 */
function foreignRestartNote(fix, pid = null) {
    if (!/--restart-platform-comfy/.test(String(fix || ''))) return null;
    return `WARNING: --restart-platform-comfy restarts a ComfyUI that was started outside the installer${pid ? ` (pid ${pid})` : ''} — someone else's process; its running and queued jobs are lost`;
}

function oneLine(s) {
    return String(s).replace(/\s+/g, ' ').trim();
}

module.exports = { renderBanner, renderFinalSummary, foreignRestartNote, fixForCheck, BANNER };
