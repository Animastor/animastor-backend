// ======================================================
// AI health-check → SYSTEM provider (AI Credits removal)
// ======================================================
// Regression suite for the 402 AI Credits leak: the anonymous
// GET /api/v1/worker/counts calls checkAIHealth(config, null), and the old
// code read OPENROUTER_API_KEY / AI_API_BASE_URL from the env directly —
// i.e. the dead AI Credits provider — instead of the configured system
// provider. Contract now:
//   1. no provider passed → resolve system provider (PG row → env) and probe
//      ITS endpoint/model/key;
//   2. no provider at all (no PG row, no env) → alive:false, zero requests;
//   3. no 'aicredits' string anywhere in backend/src (no hidden default).
//
// Real-PG suite (test database), HTTP fetch stubbed — no real provider is
// contacted.

const { expect } = require('chai');
const fs = require('fs');
const path = require('path');

const { query } = require('../src/storage/postgres/database');
const { runMigrations } = require('../src/storage/postgres/schema');
const systemAi = require('../src/services/system-ai');
const aiService = require('../src/services/ai-service');

const nativeFetch = global.fetch;
let fetchCalls = [];

function installFetchMock(handler) {
    fetchCalls = [];
    global.fetch = async (url, opts) => {
        if (!String(url).includes('/chat/completions')) return nativeFetch(url, opts);
        const call = { url: String(url), opts: opts || {}, body: opts && opts.body ? JSON.parse(opts.body) : null };
        fetchCalls.push(call);
        return handler(call);
    };
}

function restoreFetch() {
    global.fetch = nativeFetch;
}

function okResponse() {
    return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] }),
    };
}

// env vars checkAIHealth / resolveSystemProvider may read
const ENV_KEYS = ['OPENROUTER_API_KEY', 'AI_API_KEY', 'AI_API_BASE_URL', 'AI_MODEL', 'OPENROUTER_MODEL'];
let savedEnv = null;

describe('AI health-check resolves the system provider', () => {
    before(async () => {
        await runMigrations();
    });

    beforeEach(() => {
        savedEnv = {};
        for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
    });

    afterEach(async () => {
        restoreFetch();
        for (const key of ENV_KEYS) {
            if (savedEnv[key] === undefined) delete process.env[key];
            else process.env[key] = savedEnv[key];
        }
        await query(`DELETE FROM system_ai_providers WHERE id = 'default'`);
        await systemAi.setSystemAiEnabled(true);
        systemAi.invalidateAll();
    });

    // 1 ── anonymous caller → the PG system provider's endpoint/model/key ──
    it('anonymous (no provider) probes the configured system provider, not env', async () => {
        await query(`DELETE FROM system_ai_providers WHERE id = 'default'`);
        await systemAi.upsertSystemProvider({
            providerType: 'openai-compatible',
            endpoint: 'https://health-system.example/v1',
            apiKey: 'sk-health-system-db',
            model: 'health-system-model',
        });
        await systemAi.setSystemAiEnabled(true);
        systemAi.invalidateAll();

        installFetchMock(() => okResponse());
        expect(await aiService.checkAIHealth({})).to.equal(1);

        expect(fetchCalls).to.have.length(1);
        expect(fetchCalls[0].url).to.equal('https://health-system.example/v1/chat/completions');
        expect(fetchCalls[0].body.model).to.equal('health-system-model');
        expect(fetchCalls[0].opts.headers.Authorization).to.equal('Bearer sk-health-system-db');
    });

    // 2 ── no PG row, no env → not alive, and no network call at all ───────
    it('no system provider and no env → alive:false without any request', async () => {
        await query(`DELETE FROM system_ai_providers WHERE id = 'default'`);
        for (const key of ENV_KEYS) delete process.env[key];
        await systemAi.setSystemAiEnabled(true);
        systemAi.invalidateAll();

        installFetchMock(() => okResponse());
        expect(await aiService.checkAIHealth({})).to.equal(0);
        expect(fetchCalls).to.have.length(0);
    });

    // 3 ── no AI Credits literal left in the backend source tree ──────────
    it("backend/src contains no 'aicredits' literal", () => {
        const srcRoot = path.join(__dirname, '..', 'src');
        const offenders = [];

        (function walk(dir) {
            for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
                const full = path.join(dir, entry.name);
                if (entry.isDirectory()) walk(full);
                else if (/aicredits/i.test(fs.readFileSync(full, 'utf8'))) {
                    offenders.push(path.relative(path.join(__dirname, '..'), full));
                }
            }
        })(srcRoot);

        expect(offenders).to.deep.equal([]);
    });
});
