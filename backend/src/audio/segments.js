// ======================================================
// Audio Segments
// ======================================================

const helpers = require('./helpers');

function splitTextIntoChunks(text, maxChars = 250) {
    if (!text?.trim()) return [];
    const sentences = text.match(/[^.!?]+[.!?]+/g) || [text];
    const chunks = [];
    let current = "";
    for (const sentence of sentences) {
        const test = current ? current + " " + sentence : sentence;
        if (test.length > maxChars) {
            if (current.trim()) chunks.push(current.trim());
            current = sentence;
        } else {
            current = test;
        }
    }
    if (current.trim()) chunks.push(current.trim());
    return chunks;
}

function splitDialogueIntoChunks(text, maxChars = 250) {
    if (!text?.trim()) return [];
    text = text.replace(/\r/g, "").trim();
    // Speaker label = any text before the first ": " — character_id OR natural
    // designation of an episodic speaker ("женщина в будочке", "продавец").
    const lines = text.match(/[^:\n]+:\s.*?(?=\n[^:\n]+:|$)/gis) || [text];
    const chunks = [];
    let current = "";
    for (const rawLine of lines) {
        const line = rawLine.trim();
        const test = current ? current + "\n" + line : line;
        if (test.length > maxChars) {
            if (current.trim()) chunks.push(current.trim());
            current = line;
        } else {
            current = test;
        }
    }
    if (current.trim()) chunks.push(current.trim());
    return chunks;
}

function padShortText(text) {
    if (text.length >= 40) return text;
    return text + " " + text;
}

/**
 * TEMPORARY (research): bind narration segments (split from scene full_text) to
 * the units they came from. Units and segments are both ordered by text position;
 * we locate each unit's normalized text in the normalized full text, then assign
 * every segment that falls inside a unit's range to that unit.
 *
 * Segments that cannot be matched are left without unit_id (no timing bound).
 */
function assignNarrationUnitIds(segments, units, fullText) {
    if (!units || units.length === 0 || segments.length === 0) return;
    const norm = s => (s || '').replace(/\s+/g, ' ').trim();
    const normFull = norm(fullText);
    if (!normFull) return;

    // Ordered ranges of each unit inside the normalized full text.
    const ranges = [];
    let cursor = 0;
    for (const u of units) {
        const uText = norm(u.text || '');
        if (!uText) continue;
        const idx = normFull.indexOf(uText, cursor);
        if (idx === -1) continue;
        ranges.push({ id: u.id, start: idx, end: idx + uText.length });
        cursor = idx + uText.length;
    }
    if (ranges.length === 0) return;

    let segCursor = 0;
    let ri = 0;
    for (const seg of segments) {
        const sText = norm(seg.text);
        if (!sText) continue;
        const idx = normFull.indexOf(sText, segCursor);
        if (idx === -1) continue;
        segCursor = idx + sText.length;
        while (ri < ranges.length && idx >= ranges[ri].end) ri++;
        if (ri < ranges.length && idx >= ranges[ri].start && idx < ranges[ri].end) {
            seg.unit_id = ranges[ri].id;
        }
        // Every unit the segment covers, with the characters it covers: one TTS
        // segment of a narration scene usually reads several units (sentences
        // are packed up to 250 chars) — the chunk duration is split by these
        // (orchestration-v2/iu-timings.computeUnitTimings). Without them every
        // unit but the first got zero width (19.12.2026, sc-42f603b3).
        const segEnd = idx + sText.length;
        const spans = [];
        for (let k = ri; k < ranges.length && ranges[k].start < segEnd; k++) {
            const chars = Math.min(segEnd, ranges[k].end) - Math.max(idx, ranges[k].start);
            if (chars > 0) spans.push({ unit_id: ranges[k].id, chars });
        }
        if (spans.length) seg.unit_spans = spans;
    }
}

/**
 * Check that a substring match is at a word boundary (not inside another word).
 * Uses Unicode letter class \p{L} for multilingual support.
 *
 * Prevents substring collisions like matching "да" inside "дала".
 */
function isAtWordBoundary(text, idx, matchLen) {
    if (idx > 0) {
        const before = text[idx - 1];
        if (/\p{L}/u.test(before)) return false;
    }
    if (idx + matchLen < text.length) {
        const after = text[idx + matchLen];
        if (/\p{L}/u.test(after)) return false;
    }
    return true;
}

/**
 * Extract embedded narration from a hybrid dialogue unit (language-agnostic).
 *
 * Handles two patterns across ALL languages:
 *
 * Pattern A — post-dialogue narration:  "— DIALOGUE, — narration."
 *   🇷🇺 «— Нарзану нету, — ответила женщина.»
 *   🇬🇧 «"Nope," said the woman.»
 *   🇫🇷 «« Non, » répondit la femme.»
 *   → narration extracted from AFTER the spoken dialogue.
 *
 * Pattern B — pre-dialogue narration:   "Narration: — DIALOGUE."
 *   🇷🇺 «Женщина ответила: — Нарзану нету.»
 *   🇬🇧 «The woman said: "Nope."»
 *   → narration extracted from BEFORE the spoken dialogue.
 *
 * Returns:
 *   null        → fallback: extraction is crooked (substring collision, AI
 *                 inconsistency, or missing data). Caller should send the
 *                 ENTIRE unit.text to the narrator voice.
 *   ''          → clean extraction: no embedded narration found.
 *                 Caller should proceed with dialogue segment only.
 *   {pre, post} → clean extraction with pre-dialogue narration (.pre) and/or
 *                 post-dialogue narration (.post). Caller should emit:
 *                 [pre-narration] → [dialogue] → [post-narration]
 */
function extractNarrationFromDialogueUnit(unit) {
    if (!unit.audio?.text || !unit.text) return null;

    const fullText = unit.text.trim();
    const dialogueText = unit.audio.text.trim();

    // Universal normalisation: strip common opening dialogue markers
    // for text-matching purposes. Covers all major languages:
    //   —  (em dash: Russian, Spanish)
    //   "  (double quote: English, many)
    //   « » (guillemets: French, Italian, Russian alt)
    //   „ „ (low-high: German, Bulgarian)
    //   ‘ ’ (single quote: English alt)
    const openers = /^["'`'«»„“\s— \-]+/;
    const normFull = fullText.replace(openers, '');
    const normDialogue = dialogueText.replace(openers, '');

    // Guard: empty normDialogue after stripping opener markers
    // (e.g. audio.text was only "— " or """ — edge case)
    if (!normDialogue) return null;

    // Find the spoken dialogue text in the full text
    const idx = normFull.indexOf(normDialogue);
    if (idx === -1) return null;

    // Word-boundary guard: reject if dialogue text matches inside another word
    // e.g. audio.text="да" matching inside "дала"
    if (!isAtWordBoundary(normFull, idx, normDialogue.length)) return null;

    // Extract prefix (Pattern B: narration BEFORE dialogue)
    const prefix = normFull.substring(0, idx).trim();

    // Extract suffix (Pattern A: narration AFTER dialogue)
    const suffix = normFull.substring(idx + normDialogue.length).trim();

    // Return pre/post separately so caller can order segments correctly.
    // Preserve ALL punctuation — it carries prosody and affects timing.
    const pre = (prefix && prefix.length >= 2) ? prefix : '';
    const post = (suffix && suffix.length >= 2) ? suffix : '';

    if (!pre && !post) return '';

    return { pre, post };
}

/**
 * Split a dash-dialogue paragraph into speech and author's remark (attribution)
 * by the punctuation of the text itself — the Russian (and Spanish / Bulgarian …)
 * dash convention:
 *
 *   «— Что это? — спросил Юра. — Похоже на обрыв.»
 *     → speech «Что это?» · author «спросил Юра.» · speech «Похоже на обрыв.»
 *
 * Pattern A / B of extractNarrationFromDialogueUnit need unit.audio.text to be
 * the bare speech. When the model wrote the WHOLE paragraph into audio.text
 * (seen 18.12.2026, «За пределами алгоритмов»), or when the remark sits INSIDE
 * the line (speech — remark — speech, the usual Russian form), they give the
 * character the remark or the narrator the second half of the line. This split
 * reads the boundaries from unit.text (verbatim source), not from the model.
 *
 * Boundaries are « — » after , . ! ? … (a dash between plain words — «История —
 * сложная наука» — stays inside the speech). After a speech part, the next part
 * is the remark only when it starts with a lowercase letter («спросил Юра»);
 * after a remark the next part is speech again.
 *
 * @returns {null|Array<{kind:'speech'|'author', text:string}>} null — the
 *   paragraph is not a dash line or has no remark (callers keep the old path)
 */
function splitDashDialogue(text) {
    const t = String(text || '').trim();
    if (!/^[—–]\s*/.test(t)) return null;
    const body = t.replace(/^[—–]\s*/, '');
    const raw = body.split(/(?<=[,.!?…])\s+[—–]\s+/);
    if (raw.length < 2) return null;
    const parts = [];
    for (const piece of raw) {
        const prev = parts[parts.length - 1];
        if (!prev) { parts.push({ kind: 'speech', text: piece }); continue; }
        if (prev.kind === 'author') { parts.push({ kind: 'speech', text: piece }); continue; }
        if (/^\p{Ll}/u.test(piece)) parts.push({ kind: 'author', text: piece });
        else prev.text += ` — ${piece}`; // a dash inside the speech («Нет. — Да.»)
    }
    if (!parts.some((p) => p.kind === 'author')) return null;
    const out = parts
        .map((p) => ({ kind: p.kind, text: (p.kind === 'speech' ? p.text.replace(/,\s*$/, '') : p.text).trim() }))
        .filter((p) => p.text.length > 0);
    return out.some((p) => p.kind === 'speech') ? out : null;
}

/**
 * VBook 5 §6.2: the narration of a page (cover, part title, epigraph, chapter
 * title) — page.audio.text in the voice page.audio.voice; a page without
 * audio (audio: null) has no segments (it is held hold_seconds in the merge).
 * Same short-text rule as a scene: < 40 characters → padded, the duplicate is
 * trimmed by trimPaddedSceneAudio after generation.
 */
function buildPageSegments(page) {
    const rawText = (page && page.audio && typeof page.audio.text === 'string') ? page.audio.text.trim() : '';
    if (!rawText) return [];
    const isPadded = rawText.length < 40;
    const fullText = isPadded ? padShortText(rawText) : rawText;
    if (isPadded) {
        helpers.log(`📐 buildSegments (page ${page.page_id}): short text (${rawText.length} chars) → padded mode ON for "${rawText}"`);
    }
    return splitTextIntoChunks(fullText).map((text, i) => ({
        segment_id: String(i + 1).padStart(4, "0"),
        segment_type: "narration",
        text,
        padded: isPadded,
        original_text_length: isPadded ? rawText.length : undefined,
    }));
}

function buildSegments(runtimeEntry) {
    if (runtimeEntry.runtime_type === "page") return buildPageSegments(runtimeEntry.payload || runtimeEntry.page);
    if (runtimeEntry.runtime_type === "scene" && runtimeEntry.scene_type === "narration") {
        const rawText = runtimeEntry.payload?.audio?.full_text || "";
        const isPadded = rawText.length < 40;
        const fullText = isPadded ? padShortText(rawText) : rawText;
        if (isPadded) {
            helpers.log(`📐 buildSegments: short text (${rawText.length} chars) → padded mode ON for "${rawText}"`);
        }
        const chunks = splitTextIntoChunks(fullText);
        const segments = chunks.map((text, i) => ({
            segment_id: String(i + 1).padStart(4, "0"),
            segment_type: "narration",
            text,
            padded: isPadded,
            original_text_length: isPadded ? rawText.length : undefined
        }));
        // TEMPORARY (research): bind narration segments to their source units by
        // position in the full text — so chunk durations can be mapped back to IUs.
        assignNarrationUnitIds(segments, runtimeEntry.payload?.units || [], fullText);
        return segments;
    }
    if (runtimeEntry.runtime_type === "scene" && runtimeEntry.scene_type === "dialogue") {
        // Build TTS segments from ALL units in order, preserving interleaving.
        //   dialogue units → dialogue TTS (character voice)
        //   narration/perception/description/action/transition units → narration TTS (narrator voice)
        // units[].audio.speaker is the character_id, units[].audio.text is the dialogue line.
        const units = runtimeEntry.payload?.units || [];
        const segments = [];
        let segmentIdx = 0;

        for (const unit of units) {
            if (unit.type === 'dialogue') {
                const speaker = unit.audio?.speaker;
                const text = unit.audio?.text;
                if (!speaker || !text) continue;

                // Try to extract embedded narration.
                // null → fallback (crooked), '' → pure dialogue,
                // {pre, post} → hybrid with ordering info
                const extractResult = extractNarrationFromDialogueUnit(unit);

                // Dash line with the author's remark read from unit.text: used
                // when Pattern A/B cannot separate it — audio.text is the whole
                // paragraph ('' above), is not a substring (null), or the remark
                // sits between two parts of the line (2+ speech parts).
                // A crooked audio.text (null) is trusted only when every one of its
                // words is a word of the speech parts — otherwise the old
                // fallback below (whole unit to the narrator) stays.
                const dash = splitDashDialogue(unit.text);
                const words = (s) => (String(s).toLowerCase().match(/[\p{L}\p{N}]+/gu) || []);
                const speechWords = dash ? new Set(dash.filter((p) => p.kind === 'speech').flatMap((p) => words(p.text))) : null;
                const audioFits = !!dash && words(text).length > 0 && words(text).every((w) => speechWords.has(w));
                const useDash = !!dash && (extractResult === null ? audioFits
                    : extractResult === '' || dash.filter((p) => p.kind === 'speech').length > 1);
                if (useDash) {
                    for (const part of dash) {
                        segmentIdx++;
                        if (part.kind === 'speech') {
                            segments.push({
                                segment_id: String(segmentIdx).padStart(4, "0"),
                                segment_type: "dialogue",
                                text: `${speaker}: ${part.text}`,
                                unit_id: unit.id,
                            });
                            continue;
                        }
                        const isPadded = part.text.length < 40;
                        if (isPadded) {
                            helpers.log(`📐 buildSegments (dash dialogue): short author's remark (${part.text.length} chars) → padded mode ON for "${part.text}"`);
                        }
                        segments.push({
                            segment_id: String(segmentIdx).padStart(4, "0"),
                            segment_type: "narration",
                            text: isPadded ? padShortText(part.text) : part.text,
                            padded: isPadded,
                            original_text_length: isPadded ? part.text.length : undefined,
                            unit_id: unit.id,
                        });
                    }
                    continue;
                }

                if (extractResult === null) {
                    // FALLBACK: crooked extraction (substring collision, AI
                    // inconsistency). Whole unit goes to narrator voice — no
                    // dialogue segment. Better safe than character says wrong text.
                    const rawText = unit.text || '';
                    if (!rawText.trim()) continue;

                    const isPadded = rawText.length < 40;
                    const fullText = isPadded ? padShortText(rawText) : rawText;
                    if (isPadded) {
                        helpers.log(`📐 buildSegments (hybrid fallback): crooked dialogue → whole unit to narrator, padded for "${rawText}"`);
                    }
                    const chunks = splitTextIntoChunks(fullText);
                    for (const chunk of chunks) {
                        segmentIdx++;
                        segments.push({
                            segment_id: String(segmentIdx).padStart(4, "0"),
                            segment_type: "narration",
                            text: chunk,
                            padded: isPadded,
                            original_text_length: isPadded ? rawText.length : undefined,
                            unit_id: unit.id,
                        });
                    }
                    continue;
                }

                // Pre-narration BEFORE dialogue
                // Pattern B: "Narration: — DIALOGUE." → narrator sets up, character speaks
                // Pad if short (< 40 chars): Qwen-TTS produces garbage for <3s audio.
                // trimPaddedSceneAudio later removes the duplicate per-chunk.
                if (extractResult && extractResult.pre) {
                    const isPadded = extractResult.pre.length < 40;
                    const fullNarration = isPadded ? padShortText(extractResult.pre) : extractResult.pre;
                    if (isPadded) {
                        helpers.log(`📐 buildSegments (hybrid unit): short embedded narration (pre ${extractResult.pre.length} chars) → padded mode ON for "${extractResult.pre}"`);
                    }
                    segmentIdx++;
                    segments.push({
                        segment_id: String(segmentIdx).padStart(4, "0"),
                        segment_type: "narration",
                        text: fullNarration,
                        padded: isPadded,
                        original_text_length: isPadded ? extractResult.pre.length : undefined,
                        unit_id: unit.id,
                    });
                }

                // Dialogue segment in the middle
                segmentIdx++;
                segments.push({
                    segment_id: String(segmentIdx).padStart(4, "0"),
                    segment_type: "dialogue",
                    text: `${speaker}: ${text}`,
                    unit_id: unit.id,
                });

                // Post-narration AFTER dialogue
                // Pattern A: "— DIALOGUE, — narration." → character speaks, narrator describes
                // Same padding reasoning as pre-narration.
                if (extractResult && extractResult.post) {
                    const isPadded = extractResult.post.length < 40;
                    const fullNarration = isPadded ? padShortText(extractResult.post) : extractResult.post;
                    if (isPadded) {
                        helpers.log(`📐 buildSegments (hybrid unit): short embedded narration (post ${extractResult.post.length} chars) → padded mode ON for "${extractResult.post}"`);
                    }
                    segmentIdx++;
                    segments.push({
                        segment_id: String(segmentIdx).padStart(4, "0"),
                        segment_type: "narration",
                        text: fullNarration,
                        padded: isPadded,
                        original_text_length: isPadded ? extractResult.post.length : undefined,
                        unit_id: unit.id,
                    });
                }
            } else {
                // narration, perception, description, action, transition, performance — all read by narrator
                const rawText = unit.text || '';
                if (!rawText.trim()) continue;

                const isPadded = rawText.length < 40;
                const fullText = isPadded ? padShortText(rawText) : rawText;
                if (isPadded) {
                    helpers.log(`📐 buildSegments (hybrid): short narration text (${rawText.length} chars) → padded mode ON for "${rawText}"`);
                }
                const chunks = splitTextIntoChunks(fullText);
                for (const chunk of chunks) {
                    segmentIdx++;
                    segments.push({
                        segment_id: String(segmentIdx).padStart(4, "0"),
                        segment_type: "narration",
                        text: chunk,
                        padded: isPadded,
                        original_text_length: isPadded ? rawText.length : undefined,
                        unit_id: unit.id,
                    });
                }
            }
        }

        if (segments.length === 0) {
            helpers.warn('buildSegments: dialogue scene has no valid units — no TTS segments generated');
            return [];
        }

        return segments;
    }
    return [];
}

module.exports = {
    splitTextIntoChunks,
    splitDialogueIntoChunks,
    padShortText,
    buildSegments,
    buildPageSegments,
    extractNarrationFromDialogueUnit,
    splitDashDialogue,
    assignNarrationUnitIds,
};
