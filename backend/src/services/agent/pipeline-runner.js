// ======================================================
// Agent Pipeline Runner
// ======================================================
// Orchestrates the full AI pipeline: window text extraction, scene splitting,
// character/location extraction, unit creation, and visual prompt generation.

// source-coverage: adopted into @animastor/parser — host copy deleted (2026-09-25)
const sourceCoverage = require('@animastor/parser/source-coverage');
const lazyBook = require('../../book/lazy-book');
const config = require('../../config/runtime-config');
const { updateSession, createSession, isSessionCancelled, isBookCancelled } = require('../agent-session');
const { PROGRESS_STAGES, MAX_WINDOW_CHARS, MAX_SCENES_PER_CHUNK, computeWindowChars } = require('../agent-prompts');
const { mergeCharacterLists, isPlaceholderCharacter, hasTextAppearance } = require('../../utils/character-identity');
const heroAnalysis = require('@animastor/vbook-runtime/hero-analysis.cjs');
const heroLooks = require('./hero-looks');
const { sanitizeEnvironment } = require('../../utils/snake-guard');
const { stripHedgedClauses, dropHedgedEnvironment } = require('../../utils/location-hedges');
const layerConfig = require('../layer-config');
const pipelineSteps = require('./pipeline-steps');
const behaviourApply = require('./behaviour-apply');
const { needsVideoActionReconciliation } = pipelineSteps;
const { splitLongUnits } = require('./unit-splitter');
const textUtils = require('./text-utils');

/**
 * Project enriched scenes into the flat visual-unit list consumed by the
 * reconciliation / polish / repair steps (scene_index, unit_index, text,
 * image, video, ...).
 */
function flatVisualUnits(enrichedScenes) {
    return (enrichedScenes || []).flatMap((scene, si) =>
        (scene.units || []).map((unit, ui) => ({
            sceneIndex: si,
            unitIndex: ui,
            sceneTitle: scene.title || '',
            sceneText: scene.text || '',
            text: unit.text,
            type: unit.type,
            image: unit.image || {},
            participants: scene.participants || [],
            video: unit.video || {},
            // audio.speaker — used by the fantasy-snake repair step so a
            // hallucinated speaker id can be reassembled like a prompt id.
            audio: unit.audio || null,
        }))
    );
}

/**
 * Resolve effective chunk size from options or fall back to module default.
 */
function _resolveChunkSize(options) {
    return Math.max(1, Math.min(5, (options && options.chunkSize) || MAX_SCENES_PER_CHUNK));
}

/**
 * Resolve the AI-analysis mode for this run. Defaults to 'sequential' so
 * legacy behavior is preserved when the option is absent.
 */
function _resolveAnalysisMode(options) {
    const mode = options && options.analysisMode;
    if (mode === layerConfig.ANALYSIS_MODES.PARALLEL) return layerConfig.ANALYSIS_MODES.PARALLEL;
    return layerConfig.ANALYSIS_MODES.SEQUENTIAL;
}

/**
 * Resolve the maximum number of concurrent LLM requests in parallel analysis
 * mode. Sequential mode ignores this value. Clamped to [1, 8].
 */
function _resolveAnalysisParallelism(options) {
    const raw = options && options.analysisParallelism;
    const n = parseInt(raw, 10);
    if (!Number.isFinite(n) || n < 1) return layerConfig.DEFAULTS.analysis_parallelism;
    return Math.min(8, n);
}

/**
 * Write scene-level video_tokens (chosen by the passport-reconciliation agent
 * for uniqueness within a scene — stage 2 of the video_tokens scheme) into
 * scene.look_patch[hero_id].video_tokens (VBOOK_FORMAT_V4 §4a.4). The current
 * tokens are read through resolveHeroLook — base passport ← look ← an existing
 * look_patch — and a patch is written only when the agent's tokens actually
 * differ: scene data stays minimal and regeneration deterministic.
 * scene.passport is never written (VBook 4 does not have it).
 */
function applySceneVideoTokens(enrichedScenes, videoTokens, characters) {
    if (!videoTokens || videoTokens.length === 0) return;
    const book = heroLooks.workingBook(characters);
    for (const row of videoTokens) {
        const scene = enrichedScenes[row.scene_index];
        if (!scene) continue;
        heroLooks.applyReconciledTokens(book, scene, row.tokens);
    }
}

// Behaviour rules hook shared by runPipeline and processCachedScenes
// (behaviour-apply.js). Never fails the window: an error leaves the IU
// without unit.behaviour.
function applyWindowBehaviours(enrichedScenes, bookId, characters) {
    try {
        let bookDir = null;
        if (bookId && typeof lazyBook.getBookDir === 'function') bookDir = lazyBook.getBookDir(bookId);
        return behaviourApply.applyBehavioursToWindow(enrichedScenes, { bookId, characters, bookDir });
    } catch (err) {
        console.warn(`[BEHAVIOUR] skipped for ${bookId}: ${err.message}`);
        return { rules: 0, applied: 0 };
    }
}

/**
 * The imagined-passports context of one analysis window (VBOOK_FORMAT_V4 §4b),
 * built by bootstrap from what it already holds: the book flag (layer-config),
 * the draft (source.txt, book.json cache, bible style) and the window's chapter
 * map. runPipeline receives it as options.imaginedPassports; null / enabled
 * false = the pre-feature analysis.
 */
function imaginedPassportsContext(draft, enabled, { chapterMap, segmentIndex, country, epoch, title, author } = {}) {
    if (enabled === false || !draft || typeof draft.sourceText !== 'string' || !draft.sourceText) {
        return { enabled: false };
    }
    const book = draft.book && typeof draft.book === 'object' ? draft.book : {};
    const bible = draft.bible && typeof draft.bible === 'object' ? draft.bible : {};
    const map = Array.isArray(chapterMap) && chapterMap.length > 0 ? chapterMap : lazyBook.splitIntoChapters(draft.sourceText);
    return {
        enabled: true,
        sourceText: draft.sourceText,
        chapterMap: map,
        // ai-analysis names it chapterIndex: the index into chapterMap (= segment_index)
        chapterIndex: Number.isInteger(segmentIndex) ? segmentIndex : undefined,
        cache: book.analysis && book.analysis.imagined_passports,
        book: {
            title: title || book.title || null,
            author: author || book.author || null,
            epoch: epoch || bible.epoch || null,
            country: country || bible.country || null,
            style: (bible.render_rules && bible.render_rules.style) || 'cinematic_realism',
            language: book.language || null,
        },
    };
}

function getWindowText(sourceText, existingChars, existingLocs, windowIndex, startOffset, chunkSize, options = {}) {
    const maxWindowChars = (chunkSize != null)
        ? computeWindowChars(chunkSize)
        : MAX_WINDOW_CHARS;

    // Chapter map: AI-refined segments when available (persisted in
    // window_data.structure.segments), otherwise the deterministic map.
    const chapterMap = Array.isArray(options.chapterMap) && options.chapterMap.length > 0
        ? options.chapterMap
        : lazyBook.splitIntoChapters(sourceText);
    const segments = chapterMap;

    if (startOffset === undefined || startOffset === null) {
        if (windowIndex === 0) {
            const firstChapter = lazyBook.firstMeaningfulChapter
                ? lazyBook.firstMeaningfulChapter(segments, sourceText)
                : (segments[0] || null);

            if (firstChapter) {
                const chStart = firstChapter.startOffset || 0;
                const chEnd = firstChapter.endOffset || sourceText.length;
                const chText = sourceText.substring(chStart, chEnd);
                const headerLen = sourceCoverage.findNarrativeStartOffset(chText);
                startOffset = Math.min(chStart + headerLen, sourceText.length);
            } else {
                startOffset = 0;
            }
        } else {
            // Если для window > 0 не передали startOffset — это баг в вызывающем коде.
            // Никогда не падаем в 0 (это приведёт к повторной обработке начала книги).
            // Вместо этого бросаем исключение.
            throw new Error(
                `getWindowText: startOffset is required for windowIndex=${windowIndex}. ` +
                `Passing undefined/null would default to 0 and re-process the beginning of the book.`
            );
        }
    }

    if (startOffset >= sourceText.length) {
        const lastIdx = segments.length > 0 ? segments.length - 1 : 0;
        return {
            text: '',
            segmentIndex: lastIdx,
            remainingText: '',
            fullChapter: '',
            chapterTitle: segments[lastIdx]?.title || null,
            currentOffset: startOffset,
            windowStartOffset: startOffset,
        };
    }

    // Guard: для window > 0 проверяем, что startOffset не подозрительно мал
    if (windowIndex > 0 && startOffset < 100) {
        throw new Error(
            `getWindowText: windowIndex=${windowIndex} with startOffset=${startOffset} is suspiciously low. ` +
            `This would re-process the beginning of the book instead of continuing from offset=${startOffset}.`
        );
    }

    // Locate the chapter/segment containing the window start. A window NEVER
    // crosses a chapter boundary — the end is clamped to the segment end.
    let chIdx = 0;
    for (let ci = 0; ci < segments.length; ci++) {
        const chStart = segments[ci].startOffset || 0;
        const chEnd = segments[ci].endOffset || sourceText.length;
        if (startOffset >= chStart && startOffset < chEnd) {
            chIdx = ci;
            break;
        }
    }

    // If the window start lands at the very tail of a segment (only whitespace
    // /header remains before its boundary — e.g. the previous window's last
    // scene ended a few chars before the segment end), advance to the next
    // segment instead of producing an empty window that would make the caller
    // believe the book is fully processed.
    while (chIdx + 1 < segments.length) {
        const segEndHere = segments[chIdx]?.endOffset || sourceText.length;
        const tailProbe = sourceText.substring(startOffset, segEndHere);
        // Skip segments whose remaining tail carries no narrative text
        // (whitespace or header lines only) — nothing meaningful to process.
        const narrStart = sourceCoverage.findNarrativeStartOffset(tailProbe);
        const hasNarrative = narrStart < tailProbe.length && tailProbe.substring(narrStart).trim().length > 0;
        if (hasNarrative) break;
        chIdx += 1;
        const nextSegStart = segments[chIdx]?.startOffset || 0;
        if (nextSegStart > startOffset) {
            startOffset = nextSegStart;
        }
    }

    const segEnd = segments[chIdx]?.endOffset || sourceText.length;

    let endPos = Math.min(startOffset + maxWindowChars, segEnd);
    let windowText = sourceText.substring(startOffset, endPos);

    const skipLen = sourceCoverage.findNarrativeStartOffset(windowText);

    const actualStart = startOffset + skipLen;
    if (skipLen > 0 && actualStart < endPos) {
        windowText = sourceText.substring(actualStart, endPos);
    }

    // Guard: actualStart должен быть рядом с startOffset (не больше чем на заголовок)
    if (windowIndex > 0 && actualStart < startOffset - 50) {
        throw new Error(
            `getWindowText: computed actualStart=${actualStart} << startOffset=${startOffset} ` +
            `for windowIndex=${windowIndex}. Pipeline would walk backwards.`
        );
    }

    if (endPos < sourceText.length && (endPos - actualStart) >= maxWindowChars) {
        const lastPeriod = windowText.lastIndexOf('.');
        const lastNewline = windowText.lastIndexOf('\n\n');
        const breakAt = Math.max(lastPeriod, lastNewline);
        if (breakAt > maxWindowChars / 2) {
            windowText = windowText.substring(0, breakAt + 1).trim();
            endPos = actualStart + breakAt + 1;
        }
    }

    const newOffset = endPos;
    const remaining = sourceText.substring(newOffset).trim();

    const chTitle = segments[chIdx]?.title || null;
    const chType = segments[chIdx]?.type || 'chapter';
    const chNumber = segments[chIdx]?.number ?? null;

    const aiText = lazyBook.injectChapterMarkers(windowText.trim());

    console.log(`[WINDOW] getWindowText: startOffset=${startOffset}, skipLen=${skipLen}, actualStart=${actualStart}, endPos=${endPos}, newOffset=${newOffset}, chIdx=${chIdx}, chType=${chType}, chTitle="${chTitle}", textLen=${windowText.trim().length}, sourceLen=${sourceText.length}`);

    return {
        text: aiText,
        segmentIndex: chIdx, // VBook 5: the index into structure.segments (chapter.segment_index)
        chapterType: chType,
        chapterNumber: chNumber,
        remainingText: remaining,
        fullChapter: windowText,
        chapterTitle: chTitle,
        currentOffset: newOffset,
        windowStartOffset: actualStart,
    };
}

function resolveSceneProgress(sceneText, scenes, sourceOffsetBase) {
    const sceneTexts = (scenes || []).map(s => s?.text || '');
    const coverage = sourceCoverage.computeSceneCoverage(sceneText, sceneTexts, { sourceOffsetBase });

    if (!coverage.ok) {
        return {
            coverage,
            nextOffset: null,
            progressMethod: 'coverage_failed',
        };
    }

    const lastSceneText = sceneTexts[sceneTexts.length - 1] || '';
    const tailProgress = sourceCoverage.findLastSceneEndOffset(sceneText, lastSceneText, { sourceOffsetBase });
    const tailMatchesCoverage = tailProgress.ok && tailProgress.source_end === coverage.covered_end_offset;
    if (tailProgress.ok && !tailMatchesCoverage) {
        console.warn(JSON.stringify({
            event: 'last_scene_tail_offset_mismatch',
            source_offset_base: sourceOffsetBase,
            coverage_end: coverage.covered_end_offset,
            tail_end: tailProgress.source_end,
            tail_method: tailProgress.method,
        }));
    }

    return {
        coverage: {
            ...coverage,
            progress_method: tailMatchesCoverage ? `coverage:${tailProgress.method}` : 'coverage',
            last_scene_end_offset: coverage.covered_end_offset,
        },
        nextOffset: coverage.next_offset,
        progressMethod: tailMatchesCoverage ? `coverage:${tailProgress.method}` : 'coverage',
    };
}

/**
 * Imagined passports of one window (VBOOK_FORMAT_V4 §4b). Never fails the
 * window: an error drops the undescribed candidates (the pre-feature result).
 * @returns {object[]} the window's characters to merge
 */
async function applyImaginedPassports(windowCharacters, registry, ctx) {
    const registryIds = new Set((registry || []).map((c) => c && c.id));
    const isNew = (c) => !c.existing && !registryIds.has(c.id);
    // «Described by the text» = a look field (appearance / clothes) that is not
    // a placeholder; `description` (role, profession) is not a look (§4b).
    const undescribed = windowCharacters.filter((c) => isNew(c) && !hasTextAppearance(c));
    const undescribedIds = new Set(undescribed.map((c) => c.id));
    const described = windowCharacters.filter((c) => !undescribedIds.has(c.id) && hasTextAppearance(c));
    try {
        const res = await pipelineSteps.stepImaginedPassports(ctx.sessionId, {
            candidates: undescribed,
            described,
            // new heroes of this window: a look without a verifiable quote
            // goes to the appearance search (known heroes are never touched)
            newIds: described.filter(isNew).map((c) => c.id),
            windowText: ctx.windowText,
            windowStart: ctx.windowStart,
            windowEnd: ctx.windowStart + String(ctx.windowText || '').length,
            sourceText: ctx.imagined.sourceText,
            chapterMap: ctx.imagined.chapterMap,
            chapterIndex: ctx.imagined.chapterIndex,
            cache: ctx.imagined.cache,
            book: ctx.imagined.book,
        }, ctx.stepIndex, ctx.progress, ctx.language);
        if (res.cacheChanged) {
            ctx.imagined.cache = res.cache; // the next call of this run sees it too
            ctx.onCache(res.cache);
        }
        const byId = new Map([...res.described, ...res.heroes].map((c) => [c.id, c]));
        for (const h of res.heroes) {
            const origins = Object.entries(h.passport_provenance || {}).map(([f, p]) => `${f}:${p.origin}`).join(',');
            console.log(`[AGENT] Imagined passports: ${h.id} (${h.imagined_stats.reason}, mentions=${h.imagined_stats.mentions}, lines=${h.imagined_stats.lines}) → ${origins}`);
        }
        for (const d of [...res.dropped, ...res.deferred]) {
            console.log(`[AGENT] Imagined passports: ${JSON.stringify(d.id || d.name || '')} not a hero this window (${d.reason})`);
        }
        console.log(JSON.stringify({
            event: 'imagined_passports', mode: res.mode, candidates: undescribed.length,
            // new heroes whose look came without a verifiable quote (→ the search)
            unquoted: res.unquoted || 0,
            heroes: res.heroes.length, dropped: res.dropped.length, deferred: res.deferred.length, calls: res.calls,
        }));
        return windowCharacters
            .filter((c) => !undescribedIds.has(c.id) || byId.has(c.id))
            .map((c) => byId.get(c.id) || c);
    } catch (err) {
        console.warn(`[AGENT] Imagined passports skipped: ${err.message}`);
        return windowCharacters.filter((c) => !undescribedIds.has(c.id));
    }
}

async function runPipeline(sessionId, text, existingChars, existingLocs, stepIndex, progress, baseSceneCount, options = {}) {
    const _progress = progress || (() => {});
    const { publishProgress, bookId, redis: redisClient } = options;
    const language = options.language || 'en';  // book language — localized user-facing text only (never default to 'ru')
    const sceneOffset = baseSceneCount || 0;

    // Book-level default country/epoch — passed to the scene split step so the
    // agent knows the book's default setting and writes country/epoch overrides
    // only for scenes that genuinely deviate (flashbacks, travel, etc.).
    const bookDefault = {
        country: options.country || null,
        epoch: options.epoch || null,
    };

    // Dynamic chunk size: override MAX_SCENES_PER_CHUNK from options
    const effectiveChunkSize = _resolveChunkSize(options);
    const effectiveMaxChars = (options.chunkSize != null)
        ? computeWindowChars(effectiveChunkSize)
        : MAX_WINDOW_CHARS;

    // Parallel/Subagent AI Analysis (Milestone #1). Defaults to 'sequential' so
    // every existing user / config continues to behave identically.
    const analysisMode = _resolveAnalysisMode(options);
    const analysisParallelism = _resolveAnalysisParallelism(options);

    // ── Cancellation helper ──
    // Checks if the agent session has been marked as cancelled in the DB.
    // If so, throws an error to abort pipeline execution immediately.
    // Called between major pipeline steps; DB query overhead is negligible
    // because each AI step takes multiple seconds.
    //
    // Checks TWO conditions:
    //   1. Current session's status in DB (isSessionCancelled)
    //   2. Any cancelled session for this book (isBookCancelled) — covers case where
    //      cancel-worker cancelled old sessions and a new session was created afterwards
    //      (new session has status='running' but the book is cancelled).
    async function checkCancelled() {
        // LEVEL 1: session-level DB check
        const sessCancelled = await isSessionCancelled(sessionId);
        if (sessCancelled) {
            const err = new Error('Agent session was cancelled by user');
            err.code = 'SESSION_CANCELLED';
            throw err;
        }

        // LEVEL 2: book-level DB check — any cancelled session for this book
        if (bookId) {
            const bookCancelled = await isBookCancelled(bookId);
            if (bookCancelled) {
                try { await updateSession(sessionId, { status: 'cancelled' }); } catch (_) {}
                const err = new Error('Agent session was cancelled by user');
                err.code = 'SESSION_CANCELLED';
                throw err;
            }
        }

        // LEVEL 3: Redis cancelled-workers check — cancel-worker ALWAYS sets this Redis key
        // even if the DB UPDATE fails (e.g. no running/paused sessions found).
        // This is the most reliable cancellation signal.
        //
        // ВАЖНО: try/catch покрывает ТОЛЬКО redisClient.sismember (ошибка соединения),
        // НЕ throw SESSION_CANCELLED. Раньше throw был внутри try и catch (_) {} 
        // проглатывал SESSION_CANCELLED — агент продолжал работу после отмены.
        let cancelledByRedis = false;
        if (bookId && redisClient) {
            try {
                const redisCancelled = await redisClient.sismember(`animastor:cancelled-workers:${bookId}`, 'vbook');
                cancelledByRedis = !!redisCancelled;
            } catch (_) { /* Redis check is best-effort */ }
        }
        if (cancelledByRedis) {
            try { await updateSession(sessionId, { status: 'cancelled' }); } catch (_) {}
            const err = new Error('Agent session was cancelled by user');
            err.code = 'SESSION_CANCELLED';
            throw err;  // ← этот throw теперь НЕ может быть проглочен
        }

    }
    // Placeholder characters ('unknown', 'unnamed', 'Unidentified', …) are
    // filtered from the persisted set at load: a placeholder that leaked into
    // characters.json by older code must not keep polluting later windows.
    let characters = (existingChars || []).filter(c => !isPlaceholderCharacter(c));
    let locations = existingLocs || [];
    const rawWindowText = options.rawWindowText || text;
    const sourceOffsetBase = options.sourceOffsetBase || 0;

    const publishVBook = (event) => {
        if (publishProgress && bookId) {
            try {
                publishProgress(bookId, { type: 'vbook', ...event });
            } catch (_) { /* best-effort */ }
        }
        // Persist current window_scene_index in Redis so the agent-status
        // endpoint can return it (instead of always returning null).
        // The frontend poller reads agent-status every 1.5s — this ensures
        // the scene counter advances even if SSE events are delayed/lost.
        if (event.window_scene_index != null && redisClient && bookId) {
            try {
                redisClient.set(
                    `animastor:vbook-scene-idx:${bookId}`,
                    String(event.window_scene_index),
                    'EX', 3600
                ).catch(() => {});
            } catch (_) {}
        }
    };

    publishVBook({ stage: 'extracting_chars', scene_index: 0, total_scenes: 0, window_size: effectiveChunkSize, message: PROGRESS_STAGES.extracting_chars });

    const sceneText = rawWindowText.trimEnd();

    publishVBook({ stage: 'analyzing', scene_index: 0, total_scenes: 0, window_size: effectiveChunkSize, message: PROGRESS_STAGES.analyzing_structure });

    // ── Analysis phase dispatch (Milestone #1) ──
    // Sequential mode: characters → voices → locations, one AI call at a time.
    // Parallel mode: characters + locations fire concurrently via the
    // parallel-analysis-orchestrator; voices runs sequentially after characters
    // (it consumes the merged character set) in commit #5.
    // Merge logic for both modes lives in _applyCharactersResult and
    // _applyLocationsResult below — they are PURE: same input → same output,
    // so deterministic merge is guaranteed regardless of execution order.
    let mentions = options.existingMentions || {};
    let charResult = null;
    // Imagined passports (VBOOK_FORMAT_V4 §4b): book flag + context from bootstrap.
    const imagined = options.imaginedPassports && options.imaginedPassports.enabled === true ? options.imaginedPassports : null;
    let imaginedPassportsCache;
    // One mention clue is not a merge (§12г): such new heroes go to book.json
    // and GET /book as non-blocking `possible_duplicate` (owner, 18.11).
    let possibleDuplicates = [];
    let newLocations = null;
    let analysisOrchestratorResult = null;
    const tAnalysisStart = Date.now();
    if (analysisMode === layerConfig.ANALYSIS_MODES.PARALLEL) {
        const parallelOrchestrator = require('./parallel-analysis-orchestrator');
        publishVBook({ stage: 'extracting_chars', scene_index: 0, total_scenes: 0, window_size: effectiveChunkSize, message: PROGRESS_STAGES.extracting_chars });
        // Wrapper that stamps bookId on every per-task progress event so the
        // SSE channel can route it to the correct subscriber.
        const publishAnalysis = (event) => {
            if (publishProgress && bookId) {
                try { publishProgress(bookId, event); } catch (_) { /* best-effort */ }
            }
        };
        try {
            analysisOrchestratorResult = await parallelOrchestrator.run({
                // Voices is intentionally NOT in the orchestrator's task list
                // here — it depends on the MERGED character set (after
                // mergeCharacterLists), and that merge happens AFTER the
                // orchestrator returns. We run voices in the legacy slot
                // below (sequential after the merge), exactly as the
                // sequential path does. See parallel-analysis-orchestrator.js
                // for the voices ANALYZERS entry, which remains available for
                // future milestones if the merge logic is moved inside the
                // orchestrator.
                taskIds: ['characters', 'locations'],
                analyzers: pipelineSteps,
                sessionId,
                text,
                characters,
                existingLocations: locations,
                existingMentions: mentions,
                language,
                promptProfiles: options.promptProfiles,
                stepIndex,
                publishVBook: _progress,
                publishAnalysis,
                checkCancelled,
                parallelism: analysisParallelism,
                imaginedPassports: !!imagined,
            });
            const charsTask = analysisOrchestratorResult.tasks.find((t) => t.id === 'characters');
            const locsTask  = analysisOrchestratorResult.tasks.find((t) => t.id === 'locations');
            charResult    = charsTask && charsTask.status === parallelOrchestrator.TASK_STATUS.COMPLETED ? charsTask.result : null;
            newLocations  = locsTask  && locsTask.status  === parallelOrchestrator.TASK_STATUS.COMPLETED ? locsTask.result  : null;
        } catch (err) {
            // The orchestrator's failure mode already marks each task as
            // failed/cancelled; the outer pipeline just propagates so the
            // existing catch in bootstrap.js preserves 'cancelled' status.
            throw err;
        }
    } else {
        const charResultSeq = await pipelineSteps.stepExtractCharacters(sessionId, text, stepIndex, _progress, language, characters, { imaginedPassports: !!imagined });
        charResult = charResultSeq;
    }
    if (!charResult || !charResult.characters || charResult.characters.length === 0) {
        // No info ≠ 'unknown': when nothing is extracted and nothing exists,
        // keep the EMPTY set. A synthesized placeholder character would be seen
        // by the scene-split agent as a known character, get picked into
        // characters_present, and surface in scene.participants as a phantom.
        console.warn('[AGENT] No characters extracted from window, keeping existing set');
    } else {
        // mergeCharacterLists itself drops placeholder characters the AI
        // invented ('unknown', 'unnamed', …) — they are never real characters.
        const existingCount = characters.length;
        // Canonical hero ids BEFORE anything refers to them (VBOOK_FORMAT_V4
        // §12, step 2): the ids the model wrote are transliterated and folded
        // to snake_case, a hero of the registry keeps its id whatever spelling
        // the model used this time, collisions get _2, _3. Scenes, units and
        // prompts of this window then see the final ids only.
        const normalized = heroAnalysis.normalizeWindowCharacters(charResult.characters || [], characters, { mentions: charResult.mentions });
        // Journal of hero merges (VBOOK_FORMAT_V4 §12б): every candidate that
        // is a hero of the book, with the reason and the evidence.
        for (const m of normalized.merges || []) {
            console.log(`[AGENT] Hero merge: ${JSON.stringify(m.from || m.name || '')} → ${m.to} (${m.reason}: ${m.evidence.map((e) => JSON.stringify(e)).join(', ')})`);
        }
        // One mention clue is not a merge (§12в): reported, the hero stays new.
        possibleDuplicates = (normalized.possible_duplicates || []).map((d) => ({ id: d.id, of: d.of, evidence: d.evidence || [] }));
        for (const d of normalized.possible_duplicates || []) {
            console.warn(`[AGENT] Possible duplicate: ${JSON.stringify(d.from || d.name || '')} → new ${d.id}, may be ${d.of} (${d.evidence.map((e) => JSON.stringify(e)).join(', ')})`);
        }
        for (const s of normalized.skipped) {
            console.warn(`[AGENT] Character without a usable id or name skipped: ${JSON.stringify(s.id || s.name || '')}`);
        }
        // ── Imagined passports (§4b) — BEFORE the merge and the scene split,
        // so a new hero is in the registry and in scene.participants of this
        // window. New candidates without a described appearance pass the
        // «not an extra» threshold, get their appearance from further in the
        // book or an imagined one; the rest are dropped exactly as before
        // (natural designation, narrator voice). Known heroes are untouched.
        if (imagined) {
            normalized.characters = await applyImaginedPassports(normalized.characters, characters, {
                imagined, sessionId, stepIndex, progress: _progress, language,
                windowText: rawWindowText, windowStart: sourceOffsetBase,
                onCache: (cache) => { imaginedPassportsCache = cache; },
            });
        }
        const renamed = [...normalized.idMap].filter(([from, to]) => from !== to);
        if (renamed.length > 0) {
            console.log(`[AGENT] Hero ids normalized: ${renamed.map(([from, to]) => `${JSON.stringify(from)} → ${to}`).join(', ')}`);
        }
        const mergeResult = mergeCharacterLists(characters, normalized.characters, { skipGeneric: true });
        characters = mergeResult.characters;
        const windowMentions = heroAnalysis.remapMentions(charResult.mentions, normalized.idMap);
        // The name under which the model returned a KNOWN hero this time
        // ("Иностранец в сером костюме" for voland) is a way the text names
        // him: it goes the alias path (§7 — aliasAdditions drops it when it is
        // the hero's own name or names somebody else). mergeCharacterLists
        // keeps the registry name, so without this the spelling is lost.
        for (const m of normalized.merges || []) {
            if (m.name && !Object.prototype.hasOwnProperty.call(windowMentions, m.name)) windowMentions[m.name] = m.to;
        }
        for (const [alias, charId] of Object.entries(windowMentions)) {
            if (!mentions[alias]) mentions[alias] = charId;
        }
        charResult = { ...charResult, characters: normalized.characters, mentions: windowMentions };
        console.log(`[AGENT] Characters: ${existingCount} existing + ${mergeResult.added} new + ${mergeResult.enriched} enriched + ${mergeResult.skippedGeneric} generic skipped = ${characters.length} total, mentions: ${Object.keys(mentions).length}`);
    }

    await checkCancelled();

    // ── Dedicated voice generation step ──
    // Generate rich voice descriptions for characters using the current window text
    // for dialogue style analysis. Overrides weak/generic voices from character
    // extraction with focused, vivid voice descriptions.
    // In subsequent windows, skips characters that already have meaningful voices
    // and only generates for newly discovered characters.
    //
    // Parallel mode (Milestone #1, Commit #5): voices runs sequentially
// AFTER the orchestrator has merged characters + locations. The voices
// step NEEDS the merged character set (it mutates characters[i].voice),
// so it cannot run inside the orchestrator's wave — it runs here in the
// legacy position. Same condition (characters.length > 0) as sequential.
if (characters.length > 0) {
        const voiceResult = await pipelineSteps.stepGenerateVoices(sessionId, text, characters, stepIndex, _progress, language, options.promptProfiles);
        if (voiceResult && voiceResult.voices) {
            const voiced = Object.keys(voiceResult.voices).length;
            console.log(`[AGENT] Voice generation: ${voiced} characters got voice descriptions`);
        }
    }

    await checkCancelled();

    publishVBook({ stage: 'extracting_chars', scene_index: 0, total_scenes: 0, window_size: effectiveChunkSize, message: PROGRESS_STAGES.extracting_chars });

    // Sequential mode runs locations now. Parallel mode already received its
    // locations result from the orchestrator above (`newLocations` is non-null).
    if (!analysisOrchestratorResult) {
        newLocations = await pipelineSteps.stepExtractLocations(sessionId, text, characters, stepIndex, _progress, language);
    }
    if (!newLocations || newLocations.length === 0) {
        // Same rule as characters: no info ≠ 'unknown' location.
        console.warn('[AGENT] No locations extracted from window, keeping existing set');
        locations = existingLocs || [];
    } else {
        const mergedMap = new Map((existingLocs || []).map(l => [l.id, l]));
        let enriched = 0;
        let added = 0;
        for (const loc of newLocations) {
            // Drop placeholder environment values ("not applicable", "n/a", …)
            // before the location enters the registry — an absent field is
            // correct, a placeholder would be injected into image prompts.
            // When nothing real remains, omit the environment key entirely
            // (same convention as create.js — readers use `|| {}` anyway).
            // NOTE: the for-of loop variable is `const` — sanitize into a NEW
            // variable. Reassigning `loc` itself would throw
            // 'TypeError: Assignment to constant variable' (regression from
            // c058d8c, surfaced by any non-empty location extraction with an
            // environment object — book import_1786344649131_1786344659769).
            let cleanLoc = loc;
            // hedges («likely present day or near future», «unspecified season») are not the text
            if (typeof loc.description === 'string') cleanLoc = { ...cleanLoc, description: stripHedgedClauses(loc.description) };
            if (loc.environment && typeof loc.environment === 'object') {
                const env = dropHedgedEnvironment(sanitizeEnvironment(loc.environment));
                cleanLoc = Object.keys(env).length > 0
                    ? { ...cleanLoc, environment: env }
                    : Object.fromEntries(Object.entries(cleanLoc).filter(([k]) => k !== 'environment'));
            }
            if (mergedMap.has(cleanLoc.id)) {
                const existing = mergedMap.get(cleanLoc.id);
                if (cleanLoc.description && cleanLoc.description.length > (existing.description || '').length) {
                    mergedMap.set(cleanLoc.id, {
                        ...existing,
                        description: existing.description
                            ? existing.description + ' ' + cleanLoc.description
                            : cleanLoc.description,
                    });
                    enriched++;
                }
            } else {
                mergedMap.set(cleanLoc.id, cleanLoc);
                added++;
            }
        }
        locations = Array.from(mergedMap.values());
        console.log(`[AGENT] Locations: ${existingLocs.length} existing + ${added} new + ${enriched} enriched = ${locations.length} total`);
    }

    await checkCancelled();

    // Performance instrumentation (Milestone #1, Commit 4). After both
    // sequential and parallel branches complete their analysis merge, log
    // a single structured event so we can compare sequential vs parallel
    // wall-clock durations across the rollout.
    const tAnalysisEnd = Date.now();
    console.log(JSON.stringify({
        event: 'analysis_phase_duration',
        mode: analysisMode,
        parallelism: analysisParallelism,
        duration_ms: tAnalysisEnd - tAnalysisStart,
        characters_extracted: charResult && charResult.characters ? charResult.characters.length : 0,
        locations_extracted: newLocations ? newLocations.length : 0,
        characters_failed: analysisOrchestratorResult ? analysisOrchestratorResult.tasks.find((t) => t.id === 'characters')?.status === 'failed' : false,
        locations_failed:  analysisOrchestratorResult ? analysisOrchestratorResult.tasks.find((t) => t.id === 'locations')?.status  === 'failed' : false,
        locations_cancelled: analysisOrchestratorResult ? analysisOrchestratorResult.tasks.find((t) => t.id === 'locations')?.status === 'cancelled' : false,
        characters_cancelled: analysisOrchestratorResult ? analysisOrchestratorResult.tasks.find((t) => t.id === 'characters')?.status === 'cancelled' : false,
    }));

    // Loud observability when BOTH parallel analysis tasks failed in
    // parallel mode — this is a degraded scenario the user must know about.
    // Sequential mode degrades silently (one task at a time, same behaviour).
    // In parallel mode we surface this so the operator can correlate with the
    // AI provider outage / quota / etc. We do NOT fall back to sequential —
    // that would risk double AI calls for the same window.
    if (analysisOrchestratorResult) {
        const charsTask = analysisOrchestratorResult.tasks.find((t) => t.id === 'characters');
        const locsTask  = analysisOrchestratorResult.tasks.find((t) => t.id === 'locations');
        const charsFailed = charsTask && charsTask.status === 'failed';
        const locsFailed  = locsTask  && locsTask.status  === 'failed';
        if (charsFailed && locsFailed) {
            console.error(JSON.stringify({
                event: 'analysis_phase_total_failure',
                mode: 'parallel',
                characters_error: charsTask && charsTask.error,
                locations_error: locsTask && locsTask.error,
                note: 'Both parallel analysis tasks failed; continuing with empty merge (legacy behaviour). Not falling back to sequential — would risk double AI calls.',
            }));
        }
    }

    // ── Scene split with coverage-only validation ──
    // Duration validation is delegated to video chunking (selectWorkflowGroups).
    // Scenes are narrative units (location, time, participants) — not timed fragments.
    const capScenes = (arr) => (arr || []).slice(0, effectiveChunkSize);

    const evaluateCoverage = (arr) => {
        const progressInfo = resolveSceneProgress(sceneText, arr, sourceOffsetBase);
        return { progressInfo, cov: progressInfo.coverage };
    };

    const totalScenesEstimate = Math.min(effectiveChunkSize, Math.ceil(sceneText.length / 200) || 1);
    publishVBook({ stage: 'creating_scenes', scene_index: 0, total_scenes: totalScenesEstimate, window_size: effectiveChunkSize, message: PROGRESS_STAGES.creating_scenes });

    // ── Create scenes — no artificial limit, AI creates natural narrative episodes ──
    // Extra scenes beyond effectiveChunkSize are cached for reuse in the next window.
    const aiScenes = await pipelineSteps.stepCreateScenes(sessionId, sceneText, characters, locations, stepIndex, _progress, null, effectiveChunkSize, language, bookDefault);
    if (!aiScenes || aiScenes.length === 0) throw new Error('AI returned no scenes');

    // Split: first N for immediate processing, rest for cache
    let extraScenes = aiScenes.slice(effectiveChunkSize);
    let scenes = capScenes(aiScenes);

    let windowScenes = scenes;
    let { progressInfo, cov: coverage } = evaluateCoverage(windowScenes);
    let coverageRetryCount = 0;

    if (!coverage.ok) {
        console.warn(`[AGENT] scene coverage failed: ${coverage.reason} scene=${coverage.scene_index} gap=${coverage.gap_chars || 0}; retrying scene split`);
        coverageRetryCount += 1;
        const retryAiScenes = await pipelineSteps.stepCreateScenes(sessionId, sceneText, characters, locations, stepIndex, _progress, coverage, effectiveChunkSize, language, bookDefault);
        extraScenes = retryAiScenes.slice(effectiveChunkSize);
        windowScenes = capScenes(retryAiScenes);
        ({ progressInfo, cov: coverage } = evaluateCoverage(windowScenes));
    }

    if (!coverage.ok) {
        console.warn(`[AGENT] scene coverage retry failed: ${coverage.reason}; using deterministic fallback`);
        coverageRetryCount += 1;
        extraScenes = [];  // fallback scenes are deterministic — no extras
        windowScenes = capScenes(textUtils.buildFallbackScenes(sceneText));
        ({ progressInfo, cov: coverage } = evaluateCoverage(windowScenes));
        if (!coverage.ok) {
            throw new Error(`Scene coverage failed after fallback: ${coverage.reason}`);
        }
    }

    console.log(JSON.stringify({
        event: 'agent_window_coverage',
        step_index: stepIndex,
        planned_start: sourceOffsetBase,
        planned_end: sourceOffsetBase + sceneText.length,
        covered_start: coverage.covered_start_offset ?? null,
        covered_end: coverage.covered_end_offset ?? null,
        next_offset: progressInfo.nextOffset ?? null,
        progress_method: progressInfo.progressMethod,
        gap_chars: coverage.gap_chars || 0,
        retry_count: coverageRetryCount,
    }));

    await checkCancelled();

    // ── Normalize characters_present → participants ──
    // The AI scene split returns characters_present, but downstream steps
    // (stepCreateVisuals, enrich, etc.) expect scene.participants.
    windowScenes = windowScenes.map(s => ({
        ...s,
        participants: s.participants || s.characters_present || [],
    }));

    // ── Scene enrichment merged into scene splitting (stepCreateScenes) ──
    // Per-scene environment overrides (vs the location's global template) are
    // produced directly by the scene split step. No separate LLM pass here.

    const enrichedScenes = [];
    for (let si = 0; si < windowScenes.length; si++) {
        await checkCancelled();
        const scene = windowScenes[si];
        const globalSceneIndex = sceneOffset + si;

        const windowSceneIndex = si + 1;
        const windowTotalScenes = windowScenes.length;
        const windowStartScene = sceneOffset + 1;
        const unitMsg = PROGRESS_STAGES.creating_units(globalSceneIndex);
        publishVBook({
            stage: 'creating_units',
            scene_index: globalSceneIndex + 1,
            total_scenes: sceneOffset + windowTotalScenes,
            window_size: effectiveChunkSize,
            window_scene_index: windowSceneIndex,
            window_total_scenes: windowTotalScenes,
            window_start_scene: windowStartScene,
            message: unitMsg,
        });

        const units = await pipelineSteps.stepCreateUnits(sessionId, scene, globalSceneIndex, characters, stepIndex, _progress, mentions);

        // ── Split long units (duration > 20s) ──
        const splitUnits = await splitLongUnits(
            sessionId, scene, units,
            globalSceneIndex, stepIndex, _progress
        );

        // unit.participants removed — participants come from scene.participants
        // (authoritative source set during scene creation)

        const visualMsg = PROGRESS_STAGES.creating_visuals(globalSceneIndex);
        publishVBook({
            stage: 'creating_visuals',
            scene_index: globalSceneIndex + 1,
            total_scenes: sceneOffset + windowTotalScenes,
            window_size: effectiveChunkSize,
            window_scene_index: windowSceneIndex,
            window_total_scenes: windowTotalScenes,
            window_start_scene: windowStartScene,
            message: visualMsg,
        });

        const nextScene = windowScenes[si + 1] || null;
        const visualUnits = await pipelineSteps.stepCreateVisuals(sessionId, scene, splitUnits, globalSceneIndex, characters, locations, stepIndex, _progress, nextScene, mentions, options.promptProfiles);
        const sceneSpan = coverage.scene_spans[si] || null;
        const annotatedUnits = annotateUnitSpans(scene, visualUnits, sceneSpan, globalSceneIndex);

        enrichedScenes.push({
            ...scene,
            source_start: sceneSpan?.source_start ?? null,
            source_end: sceneSpan?.source_end ?? null,
            units: annotatedUnits,
        });
    }


    await checkCancelled();

    // ── Passport reconciliation pass ──
    // Before storyboard polish: remove semantically duplicate descriptions
    // that conflict with automatically-injected character passports.
    if (enrichedScenes.length > 0) {
        const allVisualUnits = enrichedScenes.flatMap((scene, si) =>
            (scene.units || []).map((unit, ui) => ({
                sceneIndex: si,
                unitIndex: ui,
                sceneTitle: scene.title || '',
                sceneText: scene.text || '',
                text: unit.text,
                type: unit.type,
                image: unit.image || {},
                // scene participants — for the cross-prompt consistency check
                // (image.prompt ↔ video.action generic-term gaps)
                participants: scene.participants || [],
                video: unit.video || {},
            }))
        );

        if (allVisualUnits.length >= 1) {

            const { units: reconciled, videoTokens } = await pipelineSteps.stepReconcilePassports(sessionId, allVisualUnits, characters, stepIndex, _progress, enrichedScenes);

            // Map results back into enrichedScenes
            for (const rec of reconciled) {
                const scene = enrichedScenes[rec.sceneIndex];
                if (scene && scene.units[rec.unitIndex]) {
                    const unit = scene.units[rec.unitIndex];
                    // Update image section from reconciliation result
                    if (rec.image?.prompt) {
                        unit.image = unit.image || {};
                        unit.image.prompt = rec.image.prompt;
                        if (rec.image?.shot) unit.image.shot = rec.image.shot;
                    }
                    // Update video section from reconciliation result
                    if (rec.video?.action) {
                        unit.video = unit.video || {};
                        unit.video.action = rec.video.action;
                    }
                }
            }

            // Stage 2 of the video_tokens scheme: persist the agent-chosen
            // scene-level tokens (scene.look_patch[hero_id].video_tokens) — only
            // when they differ from the current effective tokens.
            applySceneVideoTokens(enrichedScenes, videoTokens, characters);
        }
    }


    await checkCancelled();

    // ── Video action reconciliation pass ──
    // After passport reconciliation, fix video.actions: remove static,
    // keep only temporal/dynamic descriptions.
    if (enrichedScenes.length > 0) {
        const allVisualUnits = enrichedScenes.flatMap((scene, si) =>
            (scene.units || []).map((unit, ui) => ({
                sceneIndex: si,
                unitIndex: ui,
                sceneTitle: scene.title || '',
                sceneText: scene.text || '',
                text: unit.text,
                type: unit.type,
                image: unit.image || {},
                // scene participants — for the cross-prompt consistency check
                // (image.prompt ↔ video.action generic-term gaps)
                participants: scene.participants || [],
                video: unit.video || {},
            }))
        );

        if (allVisualUnits.length >= 1) {
            const reconciled = await pipelineSteps.stepReconcileVideoActions(sessionId, allVisualUnits, characters, stepIndex, _progress, options.promptProfiles);

            // Map results back into enrichedScenes
            for (const rec of reconciled) {
                const scene = enrichedScenes[rec.sceneIndex];
                if (scene && scene.units[rec.unitIndex]) {
                    const unit = scene.units[rec.unitIndex];
                    if (rec.video?.action) {
                        unit.video = unit.video || {};
                        unit.video.action = rec.video.action;
                    }
                }
            }
        }
    }


    await checkCancelled();

    // ── Storyboard polish pass ──
    // After passport reconciliation, do a cross-scene continuity correction.
    if (enrichedScenes.length > 0) {
        const allVisualUnits = enrichedScenes.flatMap((scene, si) =>
            (scene.units || []).map((unit, ui) => ({
                sceneIndex: si,
                unitIndex: ui,
                sceneTitle: scene.title || '',
                sceneText: scene.text || '',
                text: unit.text,
                type: unit.type,
                image: unit.image || {},
                // scene participants — for the cross-prompt consistency check
                // (image.prompt ↔ video.action generic-term gaps)
                participants: scene.participants || [],
                video: unit.video || {},
            }))
        );

        if (allVisualUnits.length >= 2) {
            const polished = await pipelineSteps.stepPolishStoryboard(sessionId, allVisualUnits, characters, locations, stepIndex, _progress, options.promptProfiles);

            // Map results back into enrichedScenes
            for (const pu of polished) {
                const scene = enrichedScenes[pu.sceneIndex];
                if (scene && scene.units[pu.unitIndex]) {
                    const unit = scene.units[pu.unitIndex];
                    // Update image section from polish result
                    if (pu.image?.prompt) {
                        unit.image = unit.image || {};
                        unit.image.prompt = pu.image.prompt;
                        if (pu.image?.shot) unit.image.shot = pu.image.shot;
                    }
                    // Update video section from polish result
                    if (pu.video?.action) {
                        unit.video = unit.video || {};
                        unit.video.action = pu.video.action;
                    }
                }
            }
        } else {
            console.log(`[AGENT] Storyboard polish skipped: ${allVisualUnits.length} unit(s) in window (need >= 2)`);
        }
    }


    await checkCancelled();

    // ── Video action polish pass ──
    // After storyboard polish, check video.actions for gesture continuity,
    // narrative consistency, and emotional progression across the sequence.
    if (enrichedScenes.length > 0) {
        const allVisualUnits = enrichedScenes.flatMap((scene, si) =>
            (scene.units || []).map((unit, ui) => ({
                sceneIndex: si,
                unitIndex: ui,
                sceneTitle: scene.title || '',
                sceneText: scene.text || '',
                text: unit.text,
                type: unit.type,
                image: unit.image || {},
                // scene participants — for the cross-prompt consistency check
                // (image.prompt ↔ video.action generic-term gaps)
                participants: scene.participants || [],
                video: unit.video || {},
            }))
        );

        if (allVisualUnits.length >= 2) {
            const polished = await pipelineSteps.stepPolishVideoActions(sessionId, allVisualUnits, characters, locations, stepIndex, _progress, options.promptProfiles);

            // Map results back into enrichedScenes
            for (const pu of polished) {
                const scene = enrichedScenes[pu.sceneIndex];
                if (scene && scene.units[pu.unitIndex]) {
                    const unit = scene.units[pu.unitIndex];
                    if (pu.video?.action) {
                        unit.video = unit.video || {};
                        unit.video.action = pu.video.action;
                    }
                }
            }
        } else {
            console.log(`[AGENT] Video action polish skipped: ${allVisualUnits.length} unit(s) in window (need >= 2)`);
        }
    }


    await checkCancelled();

    // ── Final video.action sweep (deterministic) ──
    // Any unit that STILL carries a static copy of image.prompt (or an empty
    // action) gets one more reconciliation attempt — e.g. when the first pass
    // failed transiently or a polish pass re-created a copy. The step filters
    // itself, so when nothing is a copy it returns immediately without an AI call.
    if (enrichedScenes.length > 0) {
        const allVisualUnits = enrichedScenes.flatMap((scene, si) =>
            (scene.units || []).map((unit, ui) => ({
                sceneIndex: si,
                unitIndex: ui,
                sceneTitle: scene.title || '',
                sceneText: scene.text || '',
                text: unit.text,
                type: unit.type,
                image: unit.image || {},
                // scene participants — for the cross-prompt consistency check
                // (image.prompt ↔ video.action generic-term gaps)
                participants: scene.participants || [],
                video: unit.video || {},
            }))
        );

        const remainingCopies = allVisualUnits.filter(needsVideoActionReconciliation);
        if (remainingCopies.length > 0) {
            console.log(`[AGENT] Final video.action sweep: ${remainingCopies.length} unit(s) still static copies/empty — running reconciliation`);
            const reconciled = await pipelineSteps.stepReconcileVideoActions(sessionId, allVisualUnits, characters, stepIndex, _progress, options.promptProfiles);

            for (const rec of reconciled) {
                const scene = enrichedScenes[rec.sceneIndex];
                if (scene && scene.units[rec.unitIndex]) {
                    const unit = scene.units[rec.unitIndex];
                    if (rec.video?.action) {
                        unit.video = unit.video || {};
                        unit.video.action = rec.video.action;
                    }
                }
            }
        }
    }


    await checkCancelled();

    // ── Fantasy snake_case id repair (final visual barrier) ──
    // Any unit whose image.prompt / video.action still references a snake_case
    // id NOT in characters.json (a hallucinated character) is reassembled by
    // the agent from the unit text — the natural designation is restored
    // ("женщина в будочке") instead of the invented id. Runs after all polish
    // passes so no later step can re-introduce a fantasy id.
    if (enrichedScenes.length > 0) {
        const allVisualUnits = flatVisualUnits(enrichedScenes);
        const repaired = await pipelineSteps.stepRepairFantasyIds(sessionId, allVisualUnits, characters, locations, stepIndex, _progress);
        pipelineSteps.applyRepairToScenes(enrichedScenes, repaired);
    }

    // ── Behaviour rules (deterministic, after every LLM step, before save) ──
    applyWindowBehaviours(enrichedScenes, bookId, characters);

    return {
        // book.json analysis.imagined_passports (§4b) — undefined when unchanged
        imaginedPassportsCache,
        // the flag of this run: lazy-book takes the look from the look fields only
        imaginedPassports: !!imagined,
        characters,
        locations,
        mentions,
        scenes: enrichedScenes,
        allScenes: windowScenes,
        extraScenes,
        sceneConsumedLength: (progressInfo.nextOffset ?? coverage.next_offset) - sourceOffsetBase,
        nextOffset: progressInfo.nextOffset ?? coverage.next_offset,
        coverage,
        possibleDuplicates,
    };
}

// ======================================================
// Process Cached Scenes — skip AI scene creation
// ======================================================
// Takes pre-built scenes (from cache) and processes them through
// units, visuals, and reconciliation passes.
// Called from bootstrap when cached_scenes exist in window_data.

/**
 * Source offsets of a scene's units, found inside the scene's own span. When
 * the units cannot be matched one by one, each unit gets the scene span.
 * Without a scene span the units are returned as they are.
 */
function annotateUnitSpans(scene, units, sceneSpan, sceneIndex) {
    if (!sceneSpan || !Number.isFinite(sceneSpan.source_start)) return units;
    const unitCoverage = sourceCoverage.computeSceneCoverage(
        scene.text || '',
        units.map(u => u.text || ''),
        { sourceOffsetBase: sceneSpan.source_start }
    );
    if (unitCoverage.ok) {
        return units.map((u, ui) => ({
            ...u,
            source_start: unitCoverage.scene_spans[ui]?.source_start ?? sceneSpan.source_start,
            source_end: unitCoverage.scene_spans[ui]?.source_end ?? sceneSpan.source_end,
        }));
    }
    console.warn(`[AGENT] unit coverage failed scene ${sceneIndex}: ${unitCoverage.reason}`);
    return units.map(u => ({ ...u, source_start: sceneSpan.source_start, source_end: sceneSpan.source_end }));
}

/**
 * Anchor scenes cached by an earlier window (aiScenes beyond the window size)
 * in the source text. A cached scene was never matched against the source, so
 * it has no offsets — saved that way, the next window started from the old
 * offset and analysed the same text again (2026-12-18: the narrator read a
 * prologue paragraph twice). The scenes must follow each other from `fromOffset`
 * with no visible text between them.
 *
 * @returns {{ok:true, scenes:object[], nextOffset:number, coveredEndOffset:number} | {ok:false, reason:string}}
 */
function anchorCachedScenes(sourceText, fromOffset, scenes) {
    if (typeof sourceText !== 'string' || !Number.isFinite(fromOffset) || !Array.isArray(scenes) || scenes.length === 0) {
        return { ok: false, reason: 'no_input' };
    }
    // the coverage index maps offsets from the first visible character — start there
    const rest = sourceText.substring(fromOffset);
    const base = fromOffset + (rest.length - rest.trimStart().length);
    const cov = sourceCoverage.computeSceneCoverage(
        sourceText.substring(base),
        scenes.map(s => (s && s.text) || ''),
        { sourceOffsetBase: base }
    );
    if (!cov.ok) return { ok: false, reason: cov.reason, scene_index: cov.scene_index };
    return {
        ok: true,
        scenes: scenes.map((s, i) => ({
            ...s,
            source_start: cov.scene_spans[i].source_start,
            source_end: cov.scene_spans[i].source_end,
        })),
        nextOffset: cov.next_offset,
        coveredEndOffset: cov.covered_end_offset,
    };
}

async function processCachedScenes(sessionId, scenes, characters, locations, mentions, stepIndex, progress, baseSceneCount, options = {}) {
    const _progress = progress || (() => {});
    const { publishProgress, bookId, redis: redisClient } = options;
    const language = options.language || 'en';  // book language — localized user-facing text only (never default to 'ru')
    const sceneOffset = baseSceneCount || 0;
    const effectiveChunkSize = _resolveChunkSize(options);

    async function checkCancelled() {
        const sessCancelled = await isSessionCancelled(sessionId);
        if (sessCancelled) {
            const err = new Error('Agent session was cancelled by user');
            err.code = 'SESSION_CANCELLED';
            throw err;
        }
        if (bookId) {
            const bookCancelled = await isBookCancelled(bookId);
            if (bookCancelled) {
                try { await updateSession(sessionId, { status: 'cancelled' }); } catch (_) {}
                const err = new Error('Agent session was cancelled by user');
                err.code = 'SESSION_CANCELLED';
                throw err;
            }
        }
        let cancelledByRedis = false;
        if (bookId && redisClient) {
            try {
                cancelledByRedis = !!await redisClient.sismember(`animastor:cancelled-workers:${bookId}`, 'vbook');
            } catch (_) {}
        }
        if (cancelledByRedis) {
            try { await updateSession(sessionId, { status: 'cancelled' }); } catch (_) {}
            const err = new Error('Agent session was cancelled by user');
            err.code = 'SESSION_CANCELLED';
            throw err;
        }
    }

    const publishVBook = (event) => {
        if (publishProgress && bookId) {
            try {
                publishProgress(bookId, { type: 'vbook', ...event });
            } catch (_) {}
        }
        if (event.window_scene_index != null && redisClient && bookId) {
            try {
                redisClient.set(
                    `animastor:vbook-scene-idx:${bookId}`,
                    String(event.window_scene_index),
                    'EX', 3600
                ).catch(() => {});
            } catch (_) {}
        }
    };

    console.log(`[CACHED-SCENES] Processing ${scenes.length} cached scenes for session ${sessionId}, book ${bookId}`);

    // ── Normalize characters_present → participants ──
    let windowScenes = scenes.map(s => ({
        ...s,
        participants: s.participants || s.characters_present || [],
    }));

    // ── Scene enrichment merged into scene splitting (stepCreateScenes) ──
    // Per-scene environment overrides (vs the location's global template) are
    // produced directly by the scene split step. No separate LLM pass here.

    const enrichedScenes = [];
    for (let si = 0; si < windowScenes.length; si++) {
        await checkCancelled();
        const scene = windowScenes[si];
        const globalSceneIndex = sceneOffset + si;

        const windowSceneIndex = si + 1;
        const windowTotalScenes = windowScenes.length;
        const windowStartScene = sceneOffset + 1;
        const unitMsg = PROGRESS_STAGES.creating_units(globalSceneIndex);
        publishVBook({
            stage: 'creating_units',
            scene_index: globalSceneIndex + 1,
            total_scenes: sceneOffset + windowTotalScenes,
            window_size: effectiveChunkSize,
            window_scene_index: windowSceneIndex,
            window_total_scenes: windowTotalScenes,
            window_start_scene: windowStartScene,
            message: unitMsg,
        });

        const units = await pipelineSteps.stepCreateUnits(sessionId, scene, globalSceneIndex, characters, stepIndex, _progress, mentions);

        // ── Split long units (duration > 20s) ──
        const splitUnits = await splitLongUnits(
            sessionId, scene, units,
            globalSceneIndex, stepIndex, _progress
        );

        const visualMsg = PROGRESS_STAGES.creating_visuals(globalSceneIndex);
        publishVBook({
            stage: 'creating_visuals',
            scene_index: globalSceneIndex + 1,
            total_scenes: sceneOffset + windowTotalScenes,
            window_size: effectiveChunkSize,
            window_scene_index: windowSceneIndex,
            window_total_scenes: windowTotalScenes,
            window_start_scene: windowStartScene,
            message: visualMsg,
        });

        const nextScene = windowScenes[si + 1] || null;
        const visualUnits = await pipelineSteps.stepCreateVisuals(sessionId, scene, splitUnits, globalSceneIndex, characters, locations, stepIndex, _progress, nextScene, mentions, options.promptProfiles);

        const cachedSpan = Number.isFinite(scene.source_start) && Number.isFinite(scene.source_end)
            ? { source_start: scene.source_start, source_end: scene.source_end }
            : null;
        enrichedScenes.push({
            ...scene,
            source_start: scene.source_start ?? null,
            source_end: scene.source_end ?? null,
            units: annotateUnitSpans(scene, visualUnits, cachedSpan, globalSceneIndex),
        });
    }


    await checkCancelled();

    // ── Passport reconciliation pass ──
    if (enrichedScenes.length > 0) {
        const allVisualUnits = enrichedScenes.flatMap((scene, si) =>
            (scene.units || []).map((unit, ui) => ({
                sceneIndex: si,
                unitIndex: ui,
                sceneTitle: scene.title || '',
                sceneText: scene.text || '',
                text: unit.text,
                type: unit.type,
                image: unit.image || {},
                // scene participants — for the cross-prompt consistency check
                // (image.prompt ↔ video.action generic-term gaps)
                participants: scene.participants || [],
                video: unit.video || {},
            }))
        );

        if (allVisualUnits.length >= 1) {
            const { units: reconciled, videoTokens } = await pipelineSteps.stepReconcilePassports(sessionId, allVisualUnits, characters, stepIndex, _progress, enrichedScenes);

            for (const rec of reconciled) {
                const scene = enrichedScenes[rec.sceneIndex];
                if (scene && scene.units[rec.unitIndex]) {
                    const unit = scene.units[rec.unitIndex];
                    if (rec.image?.prompt) {
                        unit.image = unit.image || {};
                        unit.image.prompt = rec.image.prompt;
                        if (rec.image?.shot) unit.image.shot = rec.image.shot;
                    }
                    if (rec.video?.action) {
                        unit.video = unit.video || {};
                        unit.video.action = rec.video.action;
                    }
                }
            }

            // Stage 2 of the video_tokens scheme: persist the agent-chosen
            // scene-level tokens (scene.look_patch[hero_id].video_tokens) — only
            // when they differ from the current effective tokens.
            applySceneVideoTokens(enrichedScenes, videoTokens, characters);
        }
    }


    await checkCancelled();

    // ── Video action reconciliation pass ──
    if (enrichedScenes.length > 0) {
        const allVisualUnits = enrichedScenes.flatMap((scene, si) =>
            (scene.units || []).map((unit, ui) => ({
                sceneIndex: si,
                unitIndex: ui,
                sceneTitle: scene.title || '',
                sceneText: scene.text || '',
                text: unit.text,
                type: unit.type,
                image: unit.image || {},
                // scene participants — for the cross-prompt consistency check
                // (image.prompt ↔ video.action generic-term gaps)
                participants: scene.participants || [],
                video: unit.video || {},
            }))
        );

        if (allVisualUnits.length >= 1) {
            const reconciled = await pipelineSteps.stepReconcileVideoActions(sessionId, allVisualUnits, characters, stepIndex, _progress, options.promptProfiles);

            for (const rec of reconciled) {
                const scene = enrichedScenes[rec.sceneIndex];
                if (scene && scene.units[rec.unitIndex]) {
                    const unit = scene.units[rec.unitIndex];
                    if (rec.video?.action) {
                        unit.video = unit.video || {};
                        unit.video.action = rec.video.action;
                    }
                }
            }
        }
    }


    await checkCancelled();

    // ── Storyboard polish pass ──
    if (enrichedScenes.length > 0) {
        const allVisualUnits = enrichedScenes.flatMap((scene, si) =>
            (scene.units || []).map((unit, ui) => ({
                sceneIndex: si,
                unitIndex: ui,
                sceneTitle: scene.title || '',
                sceneText: scene.text || '',
                text: unit.text,
                type: unit.type,
                image: unit.image || {},
                // scene participants — for the cross-prompt consistency check
                // (image.prompt ↔ video.action generic-term gaps)
                participants: scene.participants || [],
                video: unit.video || {},
            }))
        );

        if (allVisualUnits.length >= 2) {
            const polished = await pipelineSteps.stepPolishStoryboard(sessionId, allVisualUnits, characters, locations, stepIndex, _progress, options.promptProfiles);

            for (const pu of polished) {
                const scene = enrichedScenes[pu.sceneIndex];
                if (scene && scene.units[pu.unitIndex]) {
                    const unit = scene.units[pu.unitIndex];
                    if (pu.image?.prompt) {
                        unit.image = unit.image || {};
                        unit.image.prompt = pu.image.prompt;
                        if (pu.image?.shot) unit.image.shot = pu.image.shot;
                    }
                    if (pu.video?.action) {
                        unit.video = unit.video || {};
                        unit.video.action = pu.video.action;
                    }
                }
            }
        }
    }


    await checkCancelled();

    // ── Video action polish pass ──
    if (enrichedScenes.length > 0) {
        const allVisualUnits = enrichedScenes.flatMap((scene, si) =>
            (scene.units || []).map((unit, ui) => ({
                sceneIndex: si,
                unitIndex: ui,
                sceneTitle: scene.title || '',
                sceneText: scene.text || '',
                text: unit.text,
                type: unit.type,
                image: unit.image || {},
                // scene participants — for the cross-prompt consistency check
                // (image.prompt ↔ video.action generic-term gaps)
                participants: scene.participants || [],
                video: unit.video || {},
            }))
        );

        if (allVisualUnits.length >= 2) {
            const polished = await pipelineSteps.stepPolishVideoActions(sessionId, allVisualUnits, characters, locations, stepIndex, _progress, options.promptProfiles);

            for (const pu of polished) {
                const scene = enrichedScenes[pu.sceneIndex];
                if (scene && scene.units[pu.unitIndex]) {
                    const unit = scene.units[pu.unitIndex];
                    if (pu.video?.action) {
                        unit.video = unit.video || {};
                        unit.video.action = pu.video.action;
                    }
                }
            }
        }
    }


    await checkCancelled();

    // ── Final video.action sweep (deterministic) ──
    // Any unit that STILL carries a static copy of image.prompt (or an empty
    // action) gets one more reconciliation attempt — e.g. when the first pass
    // failed transiently or a polish pass re-created a copy. The step filters
    // itself, so when nothing is a copy it returns immediately without an AI call.
    if (enrichedScenes.length > 0) {
        const allVisualUnits = enrichedScenes.flatMap((scene, si) =>
            (scene.units || []).map((unit, ui) => ({
                sceneIndex: si,
                unitIndex: ui,
                sceneTitle: scene.title || '',
                sceneText: scene.text || '',
                text: unit.text,
                type: unit.type,
                image: unit.image || {},
                // scene participants — for the cross-prompt consistency check
                // (image.prompt ↔ video.action generic-term gaps)
                participants: scene.participants || [],
                video: unit.video || {},
            }))
        );

        const remainingCopies = allVisualUnits.filter(needsVideoActionReconciliation);
        if (remainingCopies.length > 0) {
            console.log(`[AGENT] Final video.action sweep: ${remainingCopies.length} unit(s) still static copies/empty — running reconciliation`);
            const reconciled = await pipelineSteps.stepReconcileVideoActions(sessionId, allVisualUnits, characters, stepIndex, _progress, options.promptProfiles);

            for (const rec of reconciled) {
                const scene = enrichedScenes[rec.sceneIndex];
                if (scene && scene.units[rec.unitIndex]) {
                    const unit = scene.units[rec.unitIndex];
                    if (rec.video?.action) {
                        unit.video = unit.video || {};
                        unit.video.action = rec.video.action;
                    }
                }
            }
        }
    }


    await checkCancelled();

    // ── Fantasy snake_case id repair (final visual barrier) ──
    // Same as in runPipeline: reassemble units referencing snake_case ids that
    // are not in characters.json — restore the natural designation from the
    // unit text instead of the invented id.
    if (enrichedScenes.length > 0) {
        const allVisualUnits = flatVisualUnits(enrichedScenes);
        const repaired = await pipelineSteps.stepRepairFantasyIds(sessionId, allVisualUnits, characters, locations, stepIndex, _progress);
        pipelineSteps.applyRepairToScenes(enrichedScenes, repaired);
    }

    // ── Behaviour rules — same hook as runPipeline ──
    applyWindowBehaviours(enrichedScenes, bookId, characters);

    console.log(`[CACHED-SCENES] Done processing ${enrichedScenes.length} cached scenes`);
    return {
        characters,
        locations,
        mentions,
        scenes: enrichedScenes,
        allScenes: windowScenes,
    };
}

module.exports = {
    imaginedPassportsContext,
    applyImaginedPassports,
    getWindowText,
    resolveSceneProgress,
    runPipeline,
    processCachedScenes,
    anchorCachedScenes,
    annotateUnitSpans,
    // Exported for tests
    applySceneVideoTokens,
    applyWindowBehaviours,
};
