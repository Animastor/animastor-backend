// ======================================================
// scene-save-guard — the last check before a window's scenes are written
// ======================================================
// A scene is saved only when it is anchored in the source text and reads text
// no other scene of the book reads. The pipeline is supposed to guarantee both;
// this guard is the safety net for when it does not (2026-12-18, «За пределами
// алгоритмов»: a cached scene without offsets was saved, the next window
// analysed the same paragraph again, and the narrator read it twice).
//
// Dropped:
//   - a scene without numeric source_start / source_end (source_end > source_start);
//   - a scene whose [source_start, source_end) intersects a scene already in the
//     book or an earlier scene of the same batch;
//   - a scene whose text opens like a scene already in the book (same first
//     words after normalisation) — wrong offsets must not let a repeat through.
// Every dropped scene is logged (event scene_dropped_on_save) and returned as a
// warning; the caller shows it to the person.

'use strict';

const fs = require('fs');
const path = require('path');

const OPENING_CHARS = 80;

function hasSpan(scene) {
    return !!scene
        && Number.isFinite(scene.source_start)
        && Number.isFinite(scene.source_end)
        && scene.source_end > scene.source_start;
}

function sceneText(scene) {
    if (!scene) return '';
    if (typeof scene.text === 'string' && scene.text.trim()) return scene.text;
    if (scene.audio && typeof scene.audio.full_text === 'string') return scene.audio.full_text;
    if (Array.isArray(scene.units)) return scene.units.map((u) => (u && u.text) || '').join(' ');
    return '';
}

function opening(text) {
    const norm = String(text || '')
        .toLowerCase()
        .replace(/ё/g, 'е')
        .replace(/[^\p{L}\p{N}]+/gu, ' ')
        .trim();
    return norm.length >= 20 ? norm.slice(0, OPENING_CHARS) : '';
}

/** Ranges and openings of the scenes the book already has on disk (its chapter directory). */
function existingScenes(chapterDir) {
    const out = [];
    if (!chapterDir || !fs.existsSync(chapterDir)) return out;
    for (const file of fs.readdirSync(chapterDir)) {
        if (!file.endsWith('.json')) continue;
        let chapter;
        try {
            chapter = JSON.parse(fs.readFileSync(path.join(chapterDir, file), 'utf8'));
        } catch (_) {
            continue;
        }
        for (const s of (chapter && chapter.scenes) || []) {
            out.push({
                scene_id: s.scene_id || s.id || null,
                source_start: hasSpan(s) ? s.source_start : null,
                source_end: hasSpan(s) ? s.source_end : null,
                opening: opening(sceneText(s)),
            });
        }
    }
    return out;
}

const overlaps = (a, b) => a.source_start < b.source_end && b.source_start < a.source_end;

/**
 * @param {Array<object>} scenes   scenes of one window, about to be saved
 * @param {Array<object>} existing scenes already in the book ({source_start, source_end, opening, scene_id})
 * @returns {{ scenes: object[], dropped: Array<{index:number, reason:string, other:(string|null), preview:string}> }}
 */
function filterScenes(scenes, existing = []) {
    const kept = [];
    const dropped = [];
    const seen = existing.slice();
    (scenes || []).forEach((scene, index) => {
        const text = sceneText(scene);
        const preview = text.slice(0, 80);
        if (!hasSpan(scene)) {
            dropped.push({ index, reason: 'no_source_offsets', other: null, preview });
            return;
        }
        const span = { source_start: scene.source_start, source_end: scene.source_end };
        const hit = seen.find((e) => e.source_start !== null && overlaps(span, e));
        if (hit) {
            dropped.push({ index, reason: 'source_overlap', other: hit.scene_id || null, preview });
            return;
        }
        const op = opening(text);
        const same = op && seen.find((e) => e.opening && e.opening === op);
        if (same) {
            dropped.push({ index, reason: 'same_text', other: same.scene_id || null, preview });
            return;
        }
        kept.push(scene);
        seen.push({ ...span, opening: op, scene_id: scene.scene_id || null });
    });
    return { scenes: kept, dropped };
}

/**
 * Filter a window's scenes against the book on disk. Logs every drop.
 * @param {string} bookId
 * @param {Array<object>} scenes
 * @param {object} context  { chapterDir, window }
 * @returns {{ scenes: object[], dropped: object[], warnings: string[] }}
 */
function guardScenesForSave(bookId, scenes, context = {}) {
    const { scenes: kept, dropped } = filterScenes(scenes, existingScenes(context.chapterDir));
    const warnings = [];
    for (const d of dropped) {
        console.warn(JSON.stringify({
            event: 'scene_dropped_on_save',
            book_id: bookId,
            window: context.window ?? null,
            scene_index: d.index,
            reason: d.reason,
            other_scene: d.other,
            preview: d.preview,
        }));
        warnings.push(`Сцена ${d.index + 1} окна не сохранена (${d.reason}${d.other ? `, ${d.other}` : ''}): «${d.preview}…»`);
    }
    return { scenes: kept, dropped, warnings };
}

module.exports = { guardScenesForSave, filterScenes, existingScenes, hasSpan, opening };
