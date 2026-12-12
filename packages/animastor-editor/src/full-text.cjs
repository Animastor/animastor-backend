// ======================================================
// full-text — who owns scene.audio.full_text (EDITOR_LAYOUT_V2 §6.6)
// ======================================================
// For a narration scene full_text IS the voice source. Until 0.12.0 every
// edit of a unit replaced it by the joined unit texts and a manual edit was
// lost. Now the server looks at the scene BEFORE the write:
//   auto    full_text is empty or equals the joined unit texts → rebuilt
//   manual  it differs → left alone; only the explicit command
//           (POST …/full-text/rebuild) replaces it
// The comparison folds every run of whitespace into one space: imported
// scenes keep the line breaks of the source, the joined text has none.
// No field in the book marks a manual edit — older edits are protected too.
// Dialogue scenes are voiced from units[].audio.text: full_text is a preview
// there and is never rebuilt, the state is null.

'use strict';

const NARRATION_TYPES = new Set(['narration', 'perception', 'description', 'action', 'transition']);

const isNarrationScene = (scene) => !!scene && (!scene.type || NARRATION_TYPES.has(scene.type));
const fold = (text) => String(text === undefined || text === null ? '' : text).replace(/\s+/g, ' ').trim();
const currentText = (scene) => (scene && scene.audio && scene.audio.full_text) || '';

/** The voice text the units of the scene give. */
function joinUnitTexts(scene) {
    return (Array.isArray(scene && scene.units) ? scene.units : [])
        .map((u) => String((u && u.text) || '').trim())
        .filter((t) => t.length > 0)
        .join(' ');
}

/** Does full_text say the same as the units? null — not a narration scene. */
function fullTextInSync(scene) {
    if (!isNarrationScene(scene)) return null;
    return fold(currentText(scene)) === fold(joinUnitTexts(scene));
}

/** 'auto' | 'manual' | null (not a narration scene). Ask BEFORE the write. */
function fullTextState(scene) {
    if (!isNarrationScene(scene)) return null;
    return fold(currentText(scene)) === '' || fullTextInSync(scene) ? 'auto' : 'manual';
}

/**
 * Write the joined unit texts into full_text, whatever it holds now (narration
 * scenes only). Returns whether full_text changed.
 */
function rebuildFullText(scene) {
    if (!isNarrationScene(scene)) return false;
    const joined = joinUnitTexts(scene);
    if (!scene.audio) scene.audio = {};
    const current = String(currentText(scene)).trim();
    if (current === joined) return false;
    scene.audio.full_text = joined;
    return true;
}

/** Rebuild after a unit change, unless the text was edited by hand. */
function rebuildIfAuto(scene, stateBefore) {
    return stateBefore === 'manual' ? false : rebuildFullText(scene);
}

/**
 * A whole scene replaces the old one. A full_text that differs from the old
 * one is an explicit edit and stays. The same (or an absent) one follows the
 * state of the OLD scene: auto → rebuilt, manual → kept.
 */
function applyReplacedScene(oldScene, incoming) {
    if (!isNarrationScene(incoming)) return false;
    const sent = incoming.audio && incoming.audio.full_text !== undefined;
    if (sent && fold(currentText(incoming)) !== fold(currentText(oldScene))) return false;
    // the old text against the old units, whatever the type of the old scene was
    if (fullTextState({ ...oldScene, type: 'narration' }) !== 'manual') return rebuildFullText(incoming);
    if (!sent) {
        incoming.audio = { ...(incoming.audio || {}), full_text: currentText(oldScene) };
    }
    return false;
}

/** The `full_text` block of an answer; null for a dialogue scene. */
function fullTextReport(scene, stateBefore, rebuilt) {
    if (!isNarrationScene(scene)) return null;
    return { state: stateBefore || 'auto', rebuilt: !!rebuilt, in_sync: fullTextInSync(scene) };
}

module.exports = {
    isNarrationScene, joinUnitTexts, fullTextInSync, fullTextState,
    rebuildFullText, rebuildIfAuto, applyReplacedScene, fullTextReport,
};
