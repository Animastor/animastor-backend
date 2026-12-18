// ======================================================
// Character Analyzer — imagined passports (VBOOK_FORMAT_V4 §4b)
// ======================================================
// A significant hero without a described appearance gets a passport imagined
// from the book's epoch / country / style and the hero's role and traits
// (owner's decision 27.11: an imagined hero is better than a missing one).
// Runs inside the analysis window, BEFORE the scene split, so the new hero is
// in the registry and in scene.participants of this very window.
//
//   resolveImaginedPassports(input, ports) → {
//       heroes,      new working characters with appearance / clothes /
//                    video_tokens and passport_provenance (text or imagined)
//       described,   the window's described characters, with
//                    passport_provenance origin "text" (+ quote when verified)
//       dropped, deferred, cache, cacheChanged, mode, calls
//   }
//
// Steps (deterministic halves in @animastor/vbook-runtime/imagined-passports):
//   1. threshold «not an extra» on the viewed text (window + scout range, or
//      the whole short text), per-window limit;
//   2. look for the appearance in the text:
//        short text (≤ SHORT_TEXT_CHARS) — ONE whole-text pass per book,
//          cached in the book (by the sha256 of the source);
//        big book — ONE scout pass per window for the heroes not yet scouted
//          (split only when the excerpts exceed SCOUT_CALL_MAX_CHARS):
//          the model sees only ±300-character excerpts around the mentions
//          (window → end of chapter + next chapter, ≤ SCOUT_MAX_CHARS); the
//          answer is cached per hero by the sha256 of the scouted range;
//      a «found» appearance must quote the text — an unverifiable quote is
//      treated as not found;
//   3. ONE imagining call for the heroes still without an appearance.
// Nothing is invented in steps 1–2 (characters.md keeps «NEVER invent
// placeholder descriptions»); only step 3 imagines, and says so in provenance.
//
// Fail contract: a failed lookup call → those heroes are not cached and are
// imagined from what is known; a failed imagining call → those heroes are
// not created this window (the pre-feature behaviour: natural designation,
// narrator voice). Never throws for an AI failure.
//
// Ports: callAI, logConversation, updateSession, createStep, completeStep,
// failStep, prompt, fillLang, imaginedPassportsMessage. No PG/Redis/fs.

const { execute } = require('@animastor/ai-agent');
const ip = require('@animastor/vbook-runtime/imagined-passports');
const { lintPassport, passportLintLine } = require('@animastor/vbook-runtime/passport-lint');

const { sanitizeVideoTokens } = ip;

const REQUIRED_PORTS = [
    'callAI', 'logConversation', 'updateSession', 'createStep',
    'completeStep', 'failStep', 'imaginedPassportsMessage', 'prompt', 'fillLang',
];
// PG agent_steps.step_type is a CHECK-constrained list: these calls are part
// of the character analysis and are logged under its step type.
const STEP_TYPE = 'analyze_characters';
const ATTRIBUTE_KEYS = ['sex', 'age', 'social', 'kinship', 'character'];
const MAX_EVIDENCE = 3;

const str = (v) => (typeof v === 'string' ? v.trim() : '');
const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Attributes the extraction model took from the text (null / '' dropped). */
function attributesOf(candidate) {
    const raw = isPlainObject(candidate && candidate.attributes) ? candidate.attributes : {};
    const out = {};
    for (const key of ATTRIBUTE_KEYS) {
        const v = raw[key];
        if (typeof v === 'string' && v.trim()) out[key] = v.trim().slice(0, 200);
        else if (typeof v === 'number' && Number.isFinite(v)) out[key] = v;
    }
    return out;
}

function evidenceOf(candidate) {
    return (Array.isArray(candidate && candidate.evidence) ? candidate.evidence : [])
        .map((e) => (isPlainObject(e) ? { kind: str(e.kind) || 'mention', quote: str(e.quote) } : { kind: 'mention', quote: str(e) }))
        .filter((e) => e.quote)
        .slice(0, MAX_EVIDENCE)
        .map((e) => ({ kind: e.kind, quote: e.quote.slice(0, 300) }));
}

function lookupResult(raw) {
    if (!isPlainObject(raw)) return null;
    const appearance = str(raw.appearance);
    const clothes = str(raw.clothes);
    const quote = str(raw.quote);
    const found = raw.found === true && (!!appearance || !!clothes) && !!quote;
    if (!found) return { found: false };
    const tokens = sanitizeVideoTokens(raw.video_tokens);
    // the sentence that describes the CLOTHES (its own provenance quote, not the appearance one)
    const clothesQuote = clothes ? str(raw.clothes_quote) : '';
    return { found: true, appearance, clothes, quote, ...(clothesQuote ? { clothes_quote: clothesQuote } : {}), ...(tokens ? { video_tokens: tokens } : {}) };
}

// ── the three LLM tasks (execute lifecycle; onError → null = degradation) ──

function lookupTask(kind) {
    return {
        requiredPorts: REQUIRED_PORTS,
        taskName: `character-analyzer/imagined-passports/${kind}`,
        stage: 'extracting_chars',
        progressMessage: (ports) => ports.imaginedPassportsMessage,
        stepType: STEP_TYPE,
        buildMessages(input, ports) {
            const system = ports.fillLang(ports.prompt('appearance_search'), input.language);
            const user = kind === 'whole_text'
                ? `MODE: whole_text\nList every person whose appearance (body, face, hair, age, clothing) the text describes.\n\nText:\n\`\`\`\n${input.text}\n\`\`\``
                : `MODE: excerpts\nFor each hero below, say whether the excerpts describe the hero's appearance.\n\n${JSON.stringify({ heroes: input.heroes }, null, 1)}`;
            return { messages: [{ role: 'system', content: system }, { role: 'user', content: user }], options: { maxTokens: 4096 } };
        },
        onError(err) {
            console.warn(`[AGENT] imagined passports: ${kind} lookup failed — ${err.message}`);
            return null;
        },
    };
}

const imagineTask = {
    requiredPorts: REQUIRED_PORTS,
    taskName: 'character-analyzer/imagined-passports/imagine',
    stage: 'extracting_chars',
    progressMessage: (ports) => ports.imaginedPassportsMessage,
    stepType: STEP_TYPE,
    buildMessages(input, ports) {
        return {
            messages: [
                { role: 'system', content: ports.fillLang(ports.prompt('imagined_passport'), input.language) },
                { role: 'user', content: JSON.stringify({ book: input.book, heroes: input.heroes }, null, 1) },
            ],
            options: { maxTokens: 4096 },
        };
    },
    onError(err) {
        console.warn(`[AGENT] imagined passports: imagining failed — ${err.message}; the heroes are not created this window`);
        return null;
    },
};

async function run(task, payload, input, ports) {
    return execute(task, { ...payload, sessionId: input.sessionId, stepIndex: input.stepIndex, progress: input.progress, language: input.language }, ports);
}

// ── provenance of the described characters (origin "text") ──────────────

/**
 * origin "text" ONLY with a quote found in the source; null otherwise — a look
 * the model gave without a verifiable quote is not «from the text».
 */
function textProvenance(ch, sourceText, windowRange) {
    const quote = str(ch.appearance_quote);
    let offset = -1;
    if (quote) {
        offset = windowRange ? ip.locateQuote(sourceText, quote, windowRange) : -1;
        if (offset < 0) offset = ip.locateQuote(sourceText, quote);
    }
    if (offset < 0) return null;
    const base = { origin: 'text', basis: 'explicit', quote, source_offset: offset };
    return ip.passportProvenance({
        appearance: base,
        ...(str(ch.clothes) ? { clothes: clothesProvenance(ch.clothes_quote, sourceText, windowRange) || base } : {}),
        video_tokens: { origin: 'text', basis: 'inferred' },
    });
}

/**
 * passport.provenance.clothes of a look taken from the text: the quote of the
 * sentence about the clothes («Одевалась просто и практично: свободный свитер…»)
 * when the model gave one and it is in the source; null otherwise — the caller
 * keeps the appearance quote (one sentence often describes both: «одетый в
 * летнюю серенькую пару, был маленького роста»).
 */
function clothesProvenance(clothesQuote, sourceText, windowRange) {
    const q = str(clothesQuote);
    if (!q) return null;
    let offset = windowRange ? ip.locateQuote(sourceText, q, windowRange) : -1;
    if (offset < 0) offset = ip.locateQuote(sourceText, q);
    return offset >= 0 ? { origin: 'text', basis: 'explicit', quote: q, source_offset: offset } : null;
}

// ── main ────────────────────────────────────────────────────────────────

/**
 * @param {object} input
 *   candidates   new working characters WITHOUT a described appearance (canonical ids)
 *   described    the window's working characters WITH a described appearance
 *                (a look field; `description` is not a look)
 *   newIds       ids of `described` that are NEW heroes of this window: their
 *                look without a verifiable appearance_quote goes to the
 *                appearance search (and is imagined when not found); a known
 *                hero is never touched
 *   windowText, windowStart, windowEnd
 *   sourceText   the whole source (source.txt); missing → only the window is viewed
 *   chapterMap, chapterIndex
 *   cache        book.json analysis.imagined_passports (raw)
 *   book         { title, author, epoch, country, style, language }
 *   limit?       new imagined heroes per window (default MAX_NEW_IMAGINED_PER_WINDOW)
 *   sessionId, stepIndex, progress, language
 */
async function resolveImaginedPassports(input, ports) {
    const missing = REQUIRED_PORTS.filter((p) => !(ports && ports[p]));
    if (missing.length) {
        throw new Error(`character-analyzer: missing host port(s): ${missing.join(', ')} — persistence and the LLM seam are host-injected (C20 §5)`);
    }
    const cache = ip.normalizeCache(input.cache);
    let cacheChanged = false;
    const calls = { whole_text: 0, scout: 0, imagine: 0 };
    const windowText = String(input.windowText || '');
    const sourceText = typeof input.sourceText === 'string' && input.sourceText ? input.sourceText : windowText;
    const windowStart = Number.isInteger(input.windowStart) ? input.windowStart : 0;
    const windowEnd = Number.isInteger(input.windowEnd) ? input.windowEnd : windowStart + windowText.length;
    const windowRange = { start: windowStart, end: windowEnd };

    const newIds = new Set(Array.isArray(input.newIds) ? input.newIds : []);
    const described = [];
    const unquoted = new Map(); // id → the model's character (look without a verifiable quote)
    for (const ch of input.described || []) {
        const prov = textProvenance(ch, sourceText, windowRange);
        if (prov) described.push({ ...ch, passport_provenance: prov });
        else if (ch && newIds.has(ch.id)) unquoted.set(ch.id, ch);
        else described.push(ch); // a known hero: as it is, no provenance
    }
    // a new hero with an unverified look that does not become a hero of the
    // §4b step stays as the model gave it — no provenance, never dropped
    const keepUnquoted = (id) => { described.push(unquoted.get(id)); };

    const mode = sourceText.length <= ip.SHORT_TEXT_CHARS ? 'short' : 'scout';
    const range = mode === 'short'
        ? { start: 0, end: sourceText.length }
        : ip.scoutRange(sourceText.length, input.chapterMap, windowStart, { chapterIndex: input.chapterIndex, windowEnd });
    const viewed = sourceText.slice(range.start, range.end);

    const selection = ip.selectCandidates([...(input.candidates || []), ...unquoted.values()], viewed, { limit: input.limit });
    const dropped = [];
    const deferred = [];
    for (const [list, out] of [[selection.dropped, dropped], [selection.deferred, deferred]]) {
        for (const d of list) {
            if (d && unquoted.has(d.id)) keepUnquoted(d.id);
            else out.push(d);
        }
    }
    const result = (heroes) => ({
        heroes, described, dropped, deferred, unquoted: unquoted.size,
        cache, cacheChanged, mode, range, calls,
    });
    if (selection.selected.length === 0) return result([]);

    // ── 2. look for the appearance in the text ──
    const found = new Map(); // id → { appearance, clothes, video_tokens, quote, source_offset }
    if (mode === 'short') {
        let listed = ip.shortTextResult(cache, sourceText);
        if (!listed) {
            calls.whole_text++;
            const raw = await run(lookupTask('whole_text'), { text: sourceText }, input, ports);
            if (raw) {
                listed = [];
                for (const h of (Array.isArray(raw.heroes) ? raw.heroes : [])) {
                    const r = lookupResult({ ...h, found: true });
                    if (!r || !r.found || !str(h.name)) continue;
                    const offset = ip.locateQuote(sourceText, r.quote);
                    if (offset < 0) continue; // unverifiable quote = not from the text
                    listed.push({
                        name: str(h.name),
                        ...(Array.isArray(h.aliases) ? { aliases: h.aliases.map(str).filter(Boolean).slice(0, 8) } : {}),
                        appearance: r.appearance || null, clothes: r.clothes || null,
                        ...(r.video_tokens ? { video_tokens: r.video_tokens } : {}),
                        quote: r.quote, source_offset: offset,
                        ...(r.clothes_quote ? { clothes_quote: r.clothes_quote } : {}),
                    });
                }
                cache.short_text = { source_sha256: ip.sha256(sourceText), heroes: listed };
                cacheChanged = true;
            }
        }
        for (const { candidate } of selection.selected) {
            const hit = ip.matchListedHero(listed || [], candidate);
            if (hit) found.set(candidate.id, hit);
        }
    } else {
        const toScout = [];
        for (const { candidate } of selection.selected) {
            const cached = ip.cachedScout(cache, candidate.id, sourceText, windowStart);
            if (cached) {
                if (cached.found) found.set(candidate.id, cached);
                continue;
            }
            const mentions = ip.findMentions(viewed, candidate, { offset: range.start });
            const excerpts = ip.collectExcerpts(sourceText, mentions, { range, seen: windowRange });
            if (excerpts.length === 0) {
                cache.scout[candidate.id] = ip.scoutEntry(sourceText, range, { found: false });
                cacheChanged = true;
                continue;
            }
            toScout.push({ candidate, excerpts });
        }
        // one call per batch; a batch over SCOUT_CALL_MAX_CHARS of excerpts is split
        const batches = [];
        let size = Infinity;
        for (const item of toScout) {
            const chars = item.excerpts.reduce((n, e) => n + e.text.length, 0);
            if (size + chars > ip.SCOUT_CALL_MAX_CHARS) { batches.push([]); size = 0; }
            batches[batches.length - 1].push(item);
            size += chars;
        }
        for (const batch of batches) {
            calls.scout++;
            const raw = await run(lookupTask('excerpts'), {
                heroes: batch.map(({ candidate, excerpts }) => ({
                    id: candidate.id,
                    name: candidate.name,
                    ...(Array.isArray(candidate.aliases) && candidate.aliases.length ? { aliases: candidate.aliases.slice(0, 8) } : {}),
                    excerpts: excerpts.map((e) => e.text),
                })),
            }, input, ports);
            if (!raw) continue; // a failed call is not cached: asked again next window
            const answers = isPlainObject(raw.results) ? raw.results : {};
            for (const { candidate, excerpts } of batch) {
                let r = lookupResult(answers[candidate.id]);
                if (r && r.found) {
                    // the quote must be in one of the excerpts the model saw
                    const offset = excerpts.reduce((acc, e) => (acc >= 0 ? acc : ip.locateQuote(sourceText, r.quote, e)), -1);
                    r = offset >= 0 ? { ...r, source_offset: offset } : { found: false };
                }
                const entry = ip.scoutEntry(sourceText, range, r || { found: false });
                cache.scout[candidate.id] = entry;
                cacheChanged = true;
                if (entry.found) found.set(candidate.id, entry);
            }
        }
    }

    // ── 3. imagine what the text does not give ──
    const plans = selection.selected.map(({ candidate, stats }) => {
        const f = found.get(candidate.id) || null;
        const known = {};
        if (f && str(f.appearance)) known.appearance = str(f.appearance);
        if (f && str(f.clothes)) known.clothes = str(f.clothes);
        return { candidate, stats, found: f, known, needs: !(known.appearance && known.clothes) };
    });
    const toImagine = plans.filter((p) => p.needs);
    let imagined = {};
    if (toImagine.length > 0) {
        calls.imagine++;
        const raw = await run(imagineTask, {
            book: input.book || {},
            heroes: toImagine.map((p) => ({
                id: p.candidate.id,
                name: p.candidate.name,
                role: p.candidate.role || 'minor',
                ...(str(p.candidate.description) ? { description: str(p.candidate.description).slice(0, 300) } : {}),
                ...(Array.isArray(p.candidate.traits) && p.candidate.traits.length ? { traits: p.candidate.traits.slice(0, 5) } : {}),
                attributes: attributesOf(p.candidate),
                known: p.known,
                evidence: evidenceOf(p.candidate),
            })),
        }, input, ports);
        imagined = raw && isPlainObject(raw.passports) ? raw.passports : null;
    }

    const heroes = [];
    for (const p of plans) {
        const textQuote = p.found ? { origin: 'text', basis: 'explicit', quote: str(p.found.quote), ...(Number.isInteger(p.found.source_offset) ? { source_offset: p.found.source_offset } : {}) } : null;
        const fantasy = p.needs && imagined && isPlainObject(imagined[p.candidate.id]) ? imagined[p.candidate.id] : null;
        const appearance = p.known.appearance || (fantasy && str(fantasy.appearance)) || '';
        const clothes = p.known.clothes || (fantasy && str(fantasy.clothes)) || '';
        if (!appearance) {
            if (unquoted.has(p.candidate.id)) { keepUnquoted(p.candidate.id); continue; }
            if (p.needs) console.warn(`[AGENT] imagined passports: no passport for ${p.candidate.id} this window (imagining gave nothing)`);
            continue;
        }
        const tokens = (p.found && Array.isArray(p.found.video_tokens) && p.found.video_tokens.length && !fantasy)
            ? p.found.video_tokens
            : sanitizeVideoTokens(fantasy && fantasy.video_tokens) || [];
        const imaginedEntry = { origin: 'imagined', basis: 'inferred' };
        // video_tokens: the model's tokens for an imagined passport, the
        // text's tokens, or (none given) derived later from the appearance —
        // imagined whenever the appearance or the tokens were imagined
        const tokensImagined = !p.known.appearance || (tokens.length > 0 && !!fantasy && tokens !== (p.found && p.found.video_tokens));
        const provenance = ip.passportProvenance({
            appearance: p.known.appearance ? textQuote : imaginedEntry,
            ...(clothes ? { clothes: p.known.clothes ? (clothesProvenance(p.found && p.found.clothes_quote, sourceText) || textQuote) : imaginedEntry } : {}),
            video_tokens: tokensImagined ? imaginedEntry : { origin: 'text', basis: 'inferred' },
        });
        // the model's unverified look (appearance / clothes / tokens) never
        // survives next to the searched or imagined one
        const { evidence: _e, appearance_quote: _q, clothes_quote: _cq, video_tokens: _t, ...rest } = p.candidate;
        heroes.push({
            ...rest,
            role: p.candidate.role || 'minor',
            appearance,
            clothes,
            ...(tokens.length ? { video_tokens: tokens } : {}),
            attributes: attributesOf(p.candidate),
            passport_provenance: provenance,
            imagined_stats: { mentions: p.stats.mentions, lines: p.stats.lines, reason: p.stats.reason },
        });
    }
    warnSituationalPassports(heroes);
    return result(heroes);
}

/**
 * A passport is the permanent look (VBOOK_FORMAT_V4 §4): one console.warn line
 * per hero whose appearance / clothes describe a moment (pose, place, object in
 * the hands, emotion of the moment, work attribute). Only a warning — nothing
 * is cut or changed; the book shows the same as hero_issues
 * `passport_situational` on read.
 */
function warnSituationalPassports(characters) {
    for (const ch of Array.isArray(characters) ? characters : []) {
        if (!isPlainObject(ch)) continue;
        const line = passportLintLine(ch.id || ch.name || '?', lintPassport({ appearance: ch.appearance, clothes: ch.clothes }));
        if (line) console.warn(`[AGENT] ${line}`);
    }
}

/**
 * Known-heroes ordering key (character-analyzer formatKnownHeroes): 0 for a
 * described hero, 1..4 for an imagined one by role — imagined heroes go after
 * the described ones of their group and never push them out of the budget.
 */
const ROLE_RANK = { protagonist: 0, antagonist: 1, supporting: 2 };
function imaginedHeroRank(hero) {
    if (!hero || hero.passport_origin !== 'imagined') return 0;
    const role = str(hero.role).toLowerCase();
    return 1 + (Object.prototype.hasOwnProperty.call(ROLE_RANK, role) ? ROLE_RANK[role] : 3);
}

module.exports = {
    resolveImaginedPassports,
    imaginedHeroRank,
    warnSituationalPassports,
    attributesOf,
    REQUIRED_PORTS,
};
