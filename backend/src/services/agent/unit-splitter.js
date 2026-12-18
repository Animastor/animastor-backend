// ======================================================
// Unit Splitter — splitLongUnits
// ======================================================
// Post-processing step that splits long Imagination Units
// (duration > MAX_UNIT_DURATION_SEC) into multiple shorter
// units, each representing exactly one act of imagination.
//
// Strategy (AI-first):
//   1. Measure duration of each unit via estimateSpeechDurationSec
//   2. If any unit exceeds threshold → AI reprompt to split semantically
//   3. Verify durations again
//   4. Emergency fallback (sentence → comma → char) if AI fails

// S-4: the shared heuristic lives in utils/ (host pure utils) — the agent
// pipeline no longer reaches into the generation placeholder-audio module.
// speech-estimation: adopted into @animastor/generation (dirty-grammar) — host copy deleted
const { estimateSpeechDurationSec } = require('@animastor/generation').dirtyGrammar;
const { SYSTEM_PROMPTS } = require('../agent-prompts');
const aiCaller = require('./ai-caller');
const { updateSession } = require('../agent-session');
const { PROGRESS_STAGES } = require('../agent-prompts');

// ── Constants ──

const MAX_UNIT_DURATION_SEC = 20;
const MAX_UNIT_SPLIT_RETRIES = 2;
// A split fragment shorter than this is merged with its neighbour (same type,
// not dialogue) while the pair stays ≤ MAX_UNIT_DURATION_SEC: a 20 s+ narration
// paragraph is cut into 2–3 frames, not one frame per sentence («А тишина даёт
// ему отдых.» — 2 s, «За пределами алгоритмов», 18.12.2026).
const MIN_UNIT_DURATION_SEC = 6;

// ── Duration check ──

/**
 * Estimate speech duration for a unit's text.
 * @param {string} text
 * @returns {number}
 */
function getUnitDurationSec(text) {
    return estimateSpeechDurationSec(text || '');
}

/**
 * Find all units that exceed the max duration threshold.
 * @param {Array<{text: string}>} units
 * @returns {Array<{index: number, unit: object, duration: number}>}
 */
function findLongUnits(units) {
    return units
        .map((unit, index) => ({
            index,
            unit,
            duration: getUnitDurationSec(unit.text || ''),
        }))
        .filter(({ duration }) => duration > MAX_UNIT_DURATION_SEC);
}

// ── Emergency fallbacks (AI-agnostic) ──

/**
 * Split text by sentences (. ! ?).
 * Each sentence becomes a separate unit.
 * @param {string} text
 * @returns {string[]}
 */
function splitBySentences(text) {
    const parts = text.split(/(?<=[.!?])\s+/).filter(Boolean);
    return parts.length > 1 ? parts : [text];
}

/**
 * Split text by commas, semicolons, em-dashes.
 * Each clause becomes a separate unit.
 * @param {string} text
 * @returns {string[]}
 */
function splitByCommas(text) {
    // Russian/German em-dash, comma, semicolon
    // Em-dash often has NO space after it (e.g. "part—another")
    // Using \s* to handle both with and without trailing whitespace
    const parts = text.split(/(?:,|;|—)\s*/).filter(Boolean);
    return parts.length > 1 ? parts : [text];
}

/**
 * Split text into equal halves by word count.
 * @param {string} text
 * @returns {string[]}
 */
function splitByWordCount(text) {
    const words = text.split(/\s+/).filter(Boolean);
    if (words.length <= 1) return [text];
    const mid = Math.ceil(words.length / 2);
    return [words.slice(0, mid).join(' '), words.slice(mid).join(' ')];
}

/**
 * Emergency fallback chain to split a unit's text.
 * Tries progressively more aggressive strategies.
 * @param {{text: string, type: string}} unit
 * @returns {Array<{text: string, type: string}>}
 */
function emergencySplit(unit) {
    const text = unit.text || '';
    const baseType = unit.type || 'narration';
    // Copy unit WITHOUT id — each fragment must get a unique id downstream
    const { id: _ignoredId, ...unitFields } = unit;

    // Strategy 1: sentence split
    const sentences = splitBySentences(text);
    if (sentences.length > 1) {
        return sentences.map(s => ({
            ...unitFields,
            text: s.trim(),
            type: baseType,
            // Preserve audio.speaker for dialogue — but only on first fragment
            audio: unit.audio ? { ...unit.audio, text: s.trim() } : undefined,
        }));
    }

    // Strategy 2: comma split
    const clauses = splitByCommas(text);
    if (clauses.length > 1) {
        return clauses.map(c => ({
            ...unitFields,
            text: c.trim(),
            type: baseType,
            audio: unit.audio ? { ...unit.audio, text: c.trim() } : undefined,
        }));
    }

    // Strategy 3: word-count split (last resort)
    const halves = splitByWordCount(text);
    return halves.map(h => ({
        ...unitFields,
        text: h.trim(),
        type: baseType,
        audio: unit.audio ? { ...unit.audio, text: h.trim() } : undefined,
    }));
}

/**
 * Merge short adjacent fragments of ONE split unit back together.
 * Two neighbours are merged when they have the same type, neither is dialogue,
 * one of them is < MIN_UNIT_DURATION_SEC and the merged text is
 * ≤ MAX_UNIT_DURATION_SEC. The merged text is cut from the original unit text
 * (verbatim, original whitespace); when a fragment cannot be located there,
 * the fragments are joined with a space.
 * @param {Array<{text:string,type:string}>} fragments
 * @param {string} [sourceText] the text of the unit that was split
 * @returns {Array<{text:string,type:string}>}
 */
function mergeShortFragments(fragments, sourceText) {
    if (!Array.isArray(fragments) || fragments.length < 2) return fragments;
    const src = String(sourceText || '');
    let cursor = 0;
    const located = fragments.map((f) => {
        const t = (f.text || '').trim();
        const at = t ? src.indexOf(t, cursor) : -1;
        if (at >= 0) cursor = at + t.length;
        return { unit: f, start: at, end: at >= 0 ? at + t.length : -1 };
    });
    const out = [];
    for (const item of located) {
        const prev = out[out.length - 1];
        const mergeable = prev
            && prev.unit.type === item.unit.type
            && prev.unit.type !== 'dialogue' && !prev.unit.audio && !item.unit.audio;
        if (mergeable) {
            const text = (prev.start >= 0 && item.start >= 0)
                ? src.slice(prev.start, item.end)
                : `${(prev.unit.text || '').trim()} ${(item.unit.text || '').trim()}`;
            const short = getUnitDurationSec(prev.unit.text) < MIN_UNIT_DURATION_SEC
                || getUnitDurationSec(item.unit.text) < MIN_UNIT_DURATION_SEC;
            if (short && getUnitDurationSec(text) <= MAX_UNIT_DURATION_SEC) {
                prev.unit = { ...prev.unit, text };
                prev.end = item.end;
                if (item.start < 0) prev.start = -1;
                continue;
            }
        }
        out.push({ ...item });
    }
    return out.map((x) => x.unit);
}

// ── AI reprompt logic ──

/**
 * Call AI to split a single long unit into multiple units.
 * @param {string} sessionId
 * @param {object} unit - The long unit
 * @param {number} unitIndex - Index in the original units array
 * @returns {Promise<Array<{text: string, type: string}>|null>} Split units, or null on failure
 */
async function askAIToSplitUnit(sessionId, unit, unitIndex) {
    const prompt = SYSTEM_PROMPTS.unit_splitter
        .replace('%UNIT_TEXT%', unit.text || '')
        .replace('%UNIT_TYPE%', unit.type || 'perception');

    const messages = [
        { role: 'system', content: prompt },
        { role: 'user', content: `Split this unit into separate visual acts:\\n\\n\`\`\`\\n${unit.text}\\n\`\`\`` },
    ];

    try {
        const result = await aiCaller.callAI(messages, { maxTokens: 2048 });
        // logConversation is best-effort — don't let DB errors discard the AI result
        try {
            await aiCaller.logConversation(sessionId, `split-unit-${unitIndex}`, messages, JSON.stringify(result));
        } catch (_) {
            // Non-fatal: logConversation needs a real session UUID
        }
        const splitUnits = result.units || [];
        if (!Array.isArray(splitUnits) || splitUnits.length < 2) {
            console.warn(`[UNIT-SPLITTER] AI returned ${splitUnits.length} units for long unit ${unitIndex} — expected >= 2`);
            return null;
        }
        // Validate: all split units must have text
        const valid = splitUnits.filter(u => u.text && u.text.trim());
        if (valid.length < 2) {
            console.warn(`[UNIT-SPLITTER] AI returned only ${valid.length} valid units for unit ${unitIndex}`);
            return null;
        }
        // Preserve audio from original dialogue unit (first split fragment gets the full audio)
        if (unit.audio) {
            valid[0].audio = { ...unit.audio };
        }
        return valid;
    } catch (err) {
        console.warn(`[UNIT-SPLITTER] AI call failed for unit ${unitIndex}: ${err.message}`);
        return null;
    }
}

/**
 * Replace a unit at index with multiple split units.
 * @param {Array} units - Original units array
 * @param {number} index - Index of unit to replace
 * @param {Array} splitUnits - Replacement units
 * @returns {Array} New units array
 */
function spliceUnits(units, index, splitUnits) {
    const result = [...units];
    result.splice(index, 1, ...splitUnits);
    return result;
}

/**
 * Split a single long unit using the full chain: AI first, then emergency fallback.
 * @param {string} sessionId
 * @param {Array} units - Current units array (may have been partially split already)
 * @param {number} longIndex - Index of the long unit to split
 * @param {object} longUnit - The unit object
 * @returns {Promise<Array>} Updated units array
 */
async function splitOneUnit(sessionId, units, longIndex, longUnit) {
    let result = null;

    // Try AI reprompt (up to MAX_UNIT_SPLIT_RETRIES times)
    for (let retry = 0; retry < MAX_UNIT_SPLIT_RETRIES; retry++) {
        const attempt = retry + 1;
        result = await askAIToSplitUnit(sessionId, longUnit, longIndex);
        if (result) {
            // Verify: each split piece must be ≤ MAX_UNIT_DURATION_SEC
            const allOk = result.every(u => getUnitDurationSec(u.text) <= MAX_UNIT_DURATION_SEC);
            if (allOk) {
                return spliceUnits(units, longIndex, mergeShortFragments(result, longUnit.text));
            }
            // Some pieces are still too long — log and retry
            const longPieces = result.filter(u => getUnitDurationSec(u.text) > MAX_UNIT_DURATION_SEC);
            console.warn(`[UNIT-SPLITTER] AI split retry ${attempt}: ${longPieces.length}/${result.length} pieces still > ${MAX_UNIT_DURATION_SEC}s`);
        }
    }

    // If AI failed or returned still-long pieces, use emergency fallback
    const emergencyUnits = mergeShortFragments(emergencySplit(longUnit), longUnit.text);
    return spliceUnits(units, longIndex, emergencyUnits);
}

// ── Main entry point ──

/**
 * Post-processing step: split long Imagination Units into multiple shorter units.
 *
 * Called after stepCreateUnits, before stepCreateVisuals.
 * Each unit's text is checked for estimated audio duration.
 * If any unit exceeds MAX_UNIT_DURATION_SEC (20s), it is split:
 *   1. Try AI reprompt (semantic split)
 *   2. Verify resulting durations
 *   3. Emergency fallback (sentence → comma → word-count)
 *
 * @param {string} sessionId - Agent session ID
 * @param {object} scene - The scene object
 * @param {Array<{text: string, type: string}>} units - Units created by stepCreateUnits
 * @param {number} sceneIndex - Global scene index
 * @param {number} stepIndex - Pipeline step index
 * @param {function} progress - Progress callback
 * @returns {Promise<Array>} Split units (or original if none were too long)
 */
async function splitLongUnits(sessionId, scene, units, sceneIndex, stepIndex, progress) {
    const _progress = progress || (() => {});

    if (!units || units.length === 0) {
        return units || [];
    }

    // 1. Find long units
    const longUnits = findLongUnits(units);
    if (longUnits.length === 0) {
        return units;
    }

    // Only update session progress when there's actual work to do
    const msg = PROGRESS_STAGES.splitting_long_units
        ? PROGRESS_STAGES.splitting_long_units(sceneIndex)
        : `⟳ Проверяю длительность юнитов сцены ${sceneIndex + 1}...`;
    _progress({ stage: 'splitting_long_units', message: msg });
    await updateSession(sessionId, { progress_msg: msg }).catch(err => {
        console.warn(`[UNIT-SPLITTER] Failed to update session progress: ${err.message}`);
    });

    // 2. Split each long unit (process right-to-left so indices stay valid)
    let result = [...units];
    for (const { index } of longUnits.sort((a, b) => b.index - a.index)) {
        result = await splitOneUnit(sessionId, result, index, result[index]);
    }

    // 3. Final verification
    const finalLong = findLongUnits(result);
    if (finalLong.length > 0) {
        console.warn(`[UNIT-SPLITTER] Scene ${sceneIndex}: ${finalLong.length}/${result.length} units STILL exceed ${MAX_UNIT_DURATION_SEC}s after split`,
            finalLong.map(({ index, duration }) => `#${index}=${duration}s`).join(', '));
    }

    return result;
}

module.exports = {
    splitLongUnits,
    findLongUnits,
    getUnitDurationSec,
    emergencySplit,
    splitBySentences,
    splitByCommas,
    splitByWordCount,
    mergeShortFragments,
    // Exported for testing
    MAX_UNIT_DURATION_SEC,
    MIN_UNIT_DURATION_SEC,
    MAX_UNIT_SPLIT_RETRIES,
};
