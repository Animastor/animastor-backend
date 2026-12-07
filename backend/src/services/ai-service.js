// ======================================================
// AI Service — server-side AI API wrapper
// ======================================================
// Used for server-side AI operations (bootstrap refinement, etc.)
// NOT the same as the frontend-facing chat endpoint.
// ======================================================

const config = require('../config/runtime-config');
const { safeFetch } = require('@animastor/url-safety');

// Endpoint for the env-based provider. No default: an empty env value means
// "no endpoint configured" and callers must fail closed (see callAI /
// checkAIHealth) instead of silently probing a hardcoded vendor URL.
const AI_API_BASE_URL = process.env.AI_API_BASE_URL || null;
const aiReasoning = require('./ai-reasoning');

// ======================================================
// LOW-LEVEL AI CALL
// ======================================================
// Transport separation: the provider ({ endpoint, apiKey, model }) is a
// DEPENDENCY passed by the caller (ai-caller / routes). When no workspace
// provider is supplied the call keeps the historical global env behaviour.

async function callAI(messages, options = {}, provider = null) {
    // Local AI Connector branch (LAC §9): the connector transport replaces
    // the HTTP fetch — no server-side endpoint, no apiKey, no SSRF surface.
    // Runs BEFORE the apiKey check: a connector snapshot legitimately has
    // apiKey === null. Fail-closed (AD-12): offline/broken connector throws
    // an explicit sanitized error — never a silent fallback to system AI.
    // No callAI-level retry: cold model loads can legitimately take 30-60 s
    // (§16.2) and a 3× retry of a timeout would triple that load; agent-side
    // STEP_RETRIES still apply above this seam as spec'd (§5).
    if (provider && provider.transport === 'connector') {
        return callAIOverConnector(messages, options, provider);
    }

    // A passed provider (workspace/personal) always wins — the kill switch
    // only governs SYSTEM/provider AI. The env fallback is gated behind the
    // admin kill switch so it can never bypass it.
    let apiKey = provider && provider.apiKey;
    if (!apiKey) {
        const systemAi = require('./system-ai');
        if (await systemAi.isSystemAiEnabled()) {
            apiKey = config.OPENROUTER_API_KEY;
        }
    }
    if (!apiKey) {
        throw new Error('No AI provider configured (system AI disabled or no key configured)');
    }

    const model = options.model
        || (provider && provider.model)
        || config.OPENROUTER_MODEL
        || 'qwen/qwen3.5-122b-a10b';
    const baseUrl = (provider && provider.endpoint) || AI_API_BASE_URL;
    if (!baseUrl) {
        throw new Error('No AI endpoint configured (provider endpoint or AI_API_BASE_URL required)');
    }
    const maxTokens = options.maxTokens || 8192;
    const temperature = options.temperature ?? 0.3;

    const headers = {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiKey}`,
    };

    headers['HTTP-Referer'] = 'https://animastor.org';
    headers['X-Title'] = 'Animastor';

    const maxRetries = 3;
    let lastError = null;

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
        try {
            const response = await safeFetch(`${baseUrl}/chat/completions`, {
                method: 'POST',
                headers,
                body: JSON.stringify({
                    model,
                    messages,
                    max_tokens: maxTokens,
                    temperature,
                    stream: false,
                    // provider reasoning settings (disable_thinking / reasoning_effort)
                    ...aiReasoning.reasoningBodyFields(provider),
                }),
                signal: AbortSignal.timeout(options.timeout || 60000),
                // SSRF guard applies to the USER-controlled workspace endpoint;
                // the env fallback is operator-controlled and trusted.
                validatePublic: provider?.source === 'workspace' && !!provider.endpoint,
            });

            if (!response.ok) {
                const errText = await response.text();
                console.error(`[AI-SERVICE] API error (${response.status}): ${errText.substring(0, 500)}`);
                // Do not retry 4xx errors (auth, bad request, rate limit)
                if (response.status >= 400 && response.status < 500) {
                    throw new Error(`AI API error (${response.status}): ${errText.substring(0, 200)}`);
                }
                throw new Error(`AI API server error (${response.status}): ${errText.substring(0, 200)}`);
            }

            const rawText = await response.text();
            if (!rawText || !rawText.trim()) {
                console.error(`[AI-SERVICE] API returned empty body (status ${response.status})`);
                throw new Error(`AI API returned empty response (${response.status})`);
            }
            let data;
            try {
                data = JSON.parse(rawText);
            } catch (parseErr) {
                console.error(`[AI-SERVICE] API returned non-JSON body (${rawText.length} chars): ${rawText.substring(0, 300)}`);
                throw new Error(`AI API returned non-JSON response: ${rawText.substring(0, 100)}`);
            }
            const choice = data.choices?.[0]?.message;
            const content = choice?.content || '';
            console.log(`[AI-SERVICE] Response: finish=${data.choices?.[0]?.finish_reason || 'stop'}, ${content.length} chars, tokens=${data.usage?.total_tokens || '?'}`);
            // A reasoning model spent the whole budget on reasoning: the same
            // request gives the same nothing — a clear, non-retryable error.
            if (!content.trim() && data.choices?.[0]?.finish_reason === 'length') {
                throw aiReasoning.reasoningExhaustedError({
                    maxTokens,
                    reasoningTokens: data.usage?.completion_tokens_details?.reasoning_tokens,
                    provider,
                });
            }
            return {
                content,
                finishReason: data.choices?.[0]?.finish_reason || 'stop',
                usage: data.usage || null,
            };
        } catch (err) {
            lastError = err;
            // Don't retry 4xx (re-throw immediately), nor what cannot change
            if (err.message?.startsWith('AI API error (4') || err.nonRetryable) {
                throw err;
            }
            if (attempt < maxRetries) {
                const delay = Math.min(1000 * Math.pow(2, attempt - 1), 10000);
                console.warn(`[AI-SERVICE] Attempt ${attempt} failed: ${err.message}. Retrying in ${delay}ms...`);
                await new Promise(r => setTimeout(r, delay));
            }
        }
    }

    throw new Error(`AI API call failed after ${maxRetries} attempts: ${lastError?.message || 'unknown error'}`);
}

/**
 * Local AI Connector transport (LAC §9 — the callAI-shaped seam): routes
 * the completion through shared-pool.runSharedInference — the single
 * reservation-aware entry — which calls ai-connector/transport.connectorChat
 * over the connector's authenticated WS session and, for SHARED snapshots,
 * owns the per-inference slot lifecycle (reserved before the call, released
 * on success/error/timeout/cancel/disconnect via its finally). Only
 * max_tokens/temperature survive the params (Phase-4 contract); sanitizer
 * discipline is enforced connector-side AND cloud-side. Throws sanitized
 * errors only.
 */
async function callAIOverConnector(messages, options, provider) {
    const sharedPool = require('./ai-connector/shared-pool');
    if (!provider.connectorId) {
        throw new Error('Local AI connector is not bound');
    }
    const model = options.model || provider.model || '';
    if (!model) {
        throw new Error('Local AI model is not selected');
    }
    const result = await sharedPool.runSharedInference(provider, {
        model,
        messages,
        params: {
            max_tokens: options.maxTokens || 8192,
            temperature: options.temperature ?? 0.3,
        },
    }, { timeoutMs: options.timeout || 60000, signal: options.signal || undefined });

    if (!result.ok) {
        console.error(`[AI-SERVICE] connector call failed (code=${result.code})`);
        throw new Error(sharedPool.describeSharedError(result.code));
    }
    return {
        content: result.content,
        finishReason: result.finishReason || 'stop',
        usage: result.usage || null,
    };
}

/**
 * STREAMING variant of the connector branch (Phase 2 consumer inference):
 * identical snapshot/params contract, plus per-delta delivery through
 * opts.onDelta and the same shared-slot lifecycle (reserved → streamed →
 * released on the terminal frame). The connector transport switches the
 * frame to params.stream:true; deltas are validated/sanitized cloud-side.
 * @param {Array} messages
 * @param {object} options - { model?, maxTokens?, temperature?, timeout?, signal? }
 * @param {object} provider - connector snapshot (workspace binding or shared)
 * @param {object} sink - { onDelta(delta) } (required)
 */
async function callAIStream(messages, options = {}, provider = null, sink = {}) {
    if (!provider || provider.transport !== 'connector') {
        throw new Error('Streaming AI is only available over a connector transport');
    }
    if (typeof sink.onDelta !== 'function') {
        throw new Error('callAIStream requires an onDelta sink');
    }
    const sharedPool = require('./ai-connector/shared-pool');
    const model = options.model || provider.model || '';
    if (!model) {
        throw new Error('Local AI model is not selected');
    }
    const result = await sharedPool.runSharedInference(provider, {
        model,
        messages,
        params: {
            max_tokens: options.maxTokens || 8192,
            temperature: options.temperature ?? 0.3,
        },
    }, {
        timeoutMs: options.timeout || 60000,
        onDelta: sink.onDelta,
        signal: options.signal || undefined,
    });
    if (!result.ok) {
        console.error(`[AI-SERVICE] connector stream failed (code=${result.code})`);
        throw new Error(sharedPool.describeSharedError(result.code));
    }
    return {
        content: result.content,
        finishReason: result.finishReason || 'stop',
        usage: result.usage || null,
    };
}

// ======================================================
// PARSE AI JSON RESPONSE (handle markdown fences)
// ======================================================

function parseJsonResponse(content) {
    if (!content || !content.trim()) {
        throw new Error('AI response is empty');
    }

    // Strip chain-of-thought reasoning blocks (e.g. <think>...</think>, <reasoning>...</reasoning>)
    let cleaned = content.replace(/<think>[\s\S]*?<\/think>/g, '').trim();
    cleaned = cleaned.replace(/<reasoning>[\s\S]*?<\/reasoning>/g, '').trim();

    // Try markdown code block first
    const jsonMatch = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/);
    const jsonStr = jsonMatch ? jsonMatch[1].trim() : cleaned.trim();

    // Try direct parse
    try {
        return JSON.parse(jsonStr);
    } catch {
        // Try to find JSON object in text — match from first { to last }
        const objMatch = jsonStr.match(/\{[\s\S]*\}/);
        if (objMatch) {
            const candidate = objMatch[0];
            try { return JSON.parse(candidate); } catch {}
            // Try to fix truncated JSON: remove trailing incomplete fields
            try {
                const fixed = candidate.replace(/,\s*"[^"]*"\s*:\s*[^{["']*\s*$/, '')
                    .replace(/,\s*"[^"]*"\s*:\s*\{[^}]*$/, '}')
                    .replace(/,\s*"[^"]*"\s*:\s*\[[^\]]*$/, ']');
                return JSON.parse(fixed);
            } catch {}
        }

        console.error(`[AI-SERVICE] Failed to parse response. Content preview: ${content.substring(0, 500)}`);
        throw new Error('Failed to parse AI response as JSON');
    }
}

// ======================================================
// AI HEALTH CHECK — lightweight ping to see if the LLM API is alive
// ======================================================
// Checks if the AI API key is set and the models endpoint responds.
// Result is cached for 60 seconds to avoid hammering the API on every poll.

const HEALTH_CACHE_TTL_MS = 60_000;
// Keyed per provider: 'global' for the env-based fallback, otherwise
// `${workspaceId}:${keyId}` — one workspace's provider must not poison or
// shadow another workspace's health state.
const _healthCacheMap = new Map();

function _healthCacheKey(provider) {
    if (!provider || !provider.apiKey) return 'global';
    const keyId = String(provider.apiKey).slice(-6);
    return `${provider.workspaceId || 'global'}:${keyId}`;
}

/**
 * Check if the AI API is alive (key configured + LLM can generate).
 * Makes a minimal chat completion with max_tokens=1 to verify both
 * key validity AND available quota (token balance).
 * Caches the result for 60s to avoid hammering the API on every poll.
 * @param {object} [cfg] - legacy config argument (kept for call-site compatibility)
 * @param {object} [provider] - resolved workspace provider (transport separation)
 * @returns {Promise<number>} 1 if alive, 0 if not
 */
async function checkAIHealth(cfg, provider = null) {
    // Local AI Connector branch (LAC §9): a connector snapshot has NO apiKey
    // by design — the HTTP probe below would silently answer for the wrong
    // provider (global env key) or report 0 while local inference works.
    // The honest capacity signal is the connector's own liveness (the same
    // registry state the inference fails closed on). A Map lookup — no
    // probe, no token spend, no cache needed.
    if (provider && provider.transport === 'connector') {
        const registry = require('./ai-connector/registry');
        return !!provider.connectorId && registry.isLive(provider.connectorId) ? 1 : 0;
    }

    // Health must reflect the provider the platform actually uses. When the
    // caller has no provider (anonymous /api/v1/worker/counts), resolve the
    // SYSTEM provider (PG system_ai_providers → env) instead of reading the
    // env key directly: the env fallback is the dead legacy AI Credits key and
    // must not decide whether vbook is alive.
    let resolved = provider;
    if (!resolved) {
        const systemAi = require('./system-ai');
        resolved = await systemAi.resolveSystemProvider();
    }
    if (!resolved || !resolved.apiKey) return 0;

    // Endpoint/model come from the provider; env AI_API_BASE_URL may supply
    // only the endpoint. Without either — or without a model — the provider is
    // unconfigured: report not-alive without a network request.
    const baseUrl = resolved.endpoint || AI_API_BASE_URL;
    if (!baseUrl || !resolved.model) return 0;

    const cacheKey = _healthCacheKey(resolved);
    const cached = _healthCacheMap.get(cacheKey);
    const now = Date.now();
    if (cached && now - cached.at < HEALTH_CACHE_TTL_MS) {
        return cached.alive ? 1 : 0;
    }

    try {
        // Minimal chat completion — verifies key is valid AND quota is available
        const response = await safeFetch(`${baseUrl}/chat/completions`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${resolved.apiKey}`,
            },
            body: JSON.stringify({
                model: resolved.model,
                messages: [{ role: 'user', content: 'ok' }],
                max_tokens: 1,
                temperature: 0,
            }),
            signal: AbortSignal.timeout(15_000),
            validatePublic: resolved.source === 'workspace' && !!resolved.endpoint,
        });
        _healthCacheMap.set(cacheKey, { alive: response.ok, at: now });
        if (!response.ok) {
            const text = await response.text().catch(() => '');
            console.warn(`[AI-HEALTH] API returned ${response.status}: ${text.substring(0, 200)}`);
        }
        return response.ok ? 1 : 0;
    } catch (err) {
        console.warn(`[AI-HEALTH] API check failed: ${err.message}`);
        _healthCacheMap.set(cacheKey, { alive: false, at: now });
        return 0;
    }
}

// ======================================================
// EXPORTS
// ======================================================

module.exports = {
    callAI,
    callAIStream,
    parseJsonResponse,
    checkAIHealth,
};
