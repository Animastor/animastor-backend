'use strict';

/**
 * Hub preflight (installer 0.2.13) — BEFORE the worker is started:
 *
 *   1. Worker Key: the same call the worker makes at its start
 *      (POST <api>/worker/verify, Bearer, {worker_version}). A revoked key kept
 *      in .env used to be "preserved" and failed only at `start worker`.
 *   2. Job protocol: does the hub serve a protocol this worker bundle speaks?
 *
 * Only an explicit 401/403 means a bad key. A network error, a 5xx answer or a
 * missing endpoint is never blamed on the key, and no new key is asked for.
 *
 * The protocol probe sends NO credential: the hub checks the key before
 * anything else, so it can neither claim a task nor write a heartbeat.
 */

const path = require('path');
const { apiBaseFromHubUrl, readEnvValues, readPkgVersion } = require('./worker');

const TOKEN_KEY = 'ANIMASTOR_WORKER_TOKEN';
const TIMEOUT_MS = 15000;
const MAX_KEY_ATTEMPTS = 3;

/** Worker route of each job protocol. */
const PROTOCOL_ROUTES = Object.freeze({ 3: '/v3/task/next', 2: '/task/next' });

/** What the worker will really use: .env first, then this run's values. */
function workerHubTargets(io, { workerDir, hubUrl = null, hubUrlExplicit = false }) {
    const env = workerDir ? readEnvValues(io, workerDir, { skip: [] }) : {};
    const hub = String((hubUrlExplicit && hubUrl) || env.HUB_URL || hubUrl || '').replace(/\/+$/, '');
    return {
        hubUrl: hub || null,
        apiUrl: env.ANIMASTOR_API_URL || (hub ? apiBaseFromHubUrl(hub) : null),
        token: env[TOKEN_KEY] || null,
    };
}

/**
 * @returns {Promise<{ status: 'accepted'|'rejected'|'unreachable'|'unavailable'|'protocol', http_status: number|null, reason: string|null }>}
 */
async function checkWorkerKey(io, { apiUrl, token, workerVersion = null }) {
    const url = `${apiUrl}/worker/verify`;
    let res;
    try {
        res = await io.http.fetchJson(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
            body: JSON.stringify({ worker_version: workerVersion }),
            signal: AbortSignal.timeout(TIMEOUT_MS),
        });
    } catch (err) {
        return { status: 'unreachable', http_status: null, reason: `${url} is not reachable: ${err.message}` };
    }
    const out = (status, reason) => ({ status, http_status: res.status, reason });
    if (res.status === 200 && res.json && res.json.verified === true) return out('accepted', null);
    if (res.status === 401 || res.status === 403) {
        // the backend's own failure, not a verdict about the key
        if (res.json && res.json.code === 'worker_auth_failed') return out('unavailable', `${url} could not check the key (HTTP ${res.status})`);
        return out('rejected', `Animastor rejected the Worker Key (HTTP ${res.status}): it is revoked or wrong`);
    }
    if (res.status === 404 || res.status === 405) return out('protocol', `${url} does not exist on this server (HTTP ${res.status}) — HUB_URL is wrong or the server and the worker are of different releases`);
    return out('unavailable', `${url} answered HTTP ${res.status}`);
}

/**
 * Check the key; a rejected one is asked for again when `ask` is given
 * (interactive run only) and every answer is checked before it is accepted.
 * @param {Function|null} o.ask async ({ reason, attempt }) => new key | null
 * @returns {Promise<{ status: string, reason: string|null, token: string|null, replaced: boolean }>}
 */
async function ensureWorkerKey(io, { apiUrl, token, workerVersion = null, ask = null, log = null }) {
    if (!token || !apiUrl) return { status: 'skipped', reason: null, token: token || null, replaced: false };
    let current = token;
    let replaced = false;
    let res = await checkWorkerKey(io, { apiUrl, token: current, workerVersion });
    for (let attempt = 1; res.status === 'rejected' && ask && attempt <= MAX_KEY_ATTEMPTS; attempt++) {
        if (log) log.warn(res.reason);
        const fresh = await ask({ reason: res.reason, attempt });
        if (!fresh) break;
        if (log && log.registerSecret) log.registerSecret(fresh);
        current = fresh;
        replaced = true;
        res = await checkWorkerKey(io, { apiUrl, token: current, workerVersion });
    }
    if (log) {
        if (res.status === 'accepted') log.info(`Worker Key accepted by Animastor${replaced ? ' (new key)' : ''}`);
        else if (res.status === 'rejected') log.error(res.reason);
        else log.warn(`Worker Key not checked: ${res.reason} — this says nothing about the key, it is kept`);
    }
    return { status: res.status, reason: res.reason, token: current, replaced: replaced && res.status !== 'rejected' };
}

/** Job protocols the bundle on disk speaks ([] = cannot tell). */
function workerProtocols(io, workerDir) {
    let src = '';
    try { src = String(io.fs.readFileSync(path.join(workerDir, 'worker.cjs'), 'utf8')); } catch (_) { return []; }
    const out = [];
    if (src.includes(PROTOCOL_ROUTES[3])) out.push(3);
    if (io.fs.existsSync(path.join(workerDir, 'job-protocol-v2.cjs'))) out.push(2);
    return out;
}

/**
 * @returns {Promise<{ status: 'ok'|'mismatch'|'unreachable'|'unknown', worker: number[], hub: number[], reason: string|null, fix: string|null }>}
 */
async function checkHubProtocol(io, { hubUrl, workerDir }) {
    const worker = workerProtocols(io, workerDir);
    const result = (status, hub, reason = null, fix = null) => ({ status, worker, hub, reason, fix });
    if (!hubUrl || worker.length === 0) return result('unknown', []);
    const statusOf = async (route) => (await io.http.fetchJson(`${hubUrl}${route}`, { signal: AbortSignal.timeout(TIMEOUT_MS) })).status;
    const hub = [];
    try {
        // the worker's own protocols first: one request when they match
        const order = [...worker, ...[3, 2].filter((p) => !worker.includes(p))];
        for (const p of order) {
            const s = await statusOf(PROTOCOL_ROUTES[p]);
            if (s >= 500) return result('unreachable', hub, `the hub ${hubUrl} answered HTTP ${s}`);
            if (s !== 404) hub.push(p);
            if (hub.some((x) => worker.includes(x))) return result('ok', hub);
        }
        const health = await statusOf('/health');
        if (health !== 200) return result('unreachable', hub, `${hubUrl} does not answer as an Animastor hub (GET /health → HTTP ${health}) — check HUB_URL`);
    } catch (err) {
        return result('unreachable', hub, `the hub ${hubUrl} is not reachable: ${err.message}`);
    }
    const version = readPkgVersion(io, workerDir);
    const speaks = hub.length > 0 ? `serves protocol ${hub.join(', ')}` : 'serves none of the protocols this installer knows';
    return result('mismatch', hub,
        `worker bundle ${version || 'unknown'} speaks job protocol ${worker.join(', ')}, but the hub ${hubUrl} ${speaks} — the Worker Key is not the cause`,
        'run the install command from the Animastor setup page again (it brings the worker bundle of this hub); a new Worker Key does not help');
}

module.exports = { TOKEN_KEY, workerHubTargets, checkWorkerKey, ensureWorkerKey, workerProtocols, checkHubProtocol };
