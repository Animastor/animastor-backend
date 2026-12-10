// ======================================================
// Text duration estimate — the length of an element that has no ready audio
// ======================================================
// VBook 5, решения 21 (поправка 10.12) и 23: the player shows what is not
// generated in a draft (preview) mode — silence on a client timer, subtitles
// and frames by the storyboard. Its length is this estimate, and ONLY this
// estimate: the same number goes into `GET /playback-queue`
// (`preview_duration_sec`) and into `GET /storyboard` (unit timings, through
// readiness.estimate). There are no silent placeholder files any more (решение
// 23) — this module replaced services/placeholder-audio.js.
//
//   scene → narration-rate heuristic over `audio.full_text` of the scene
//           (@animastor/generation speech-estimation: 0.3 s/word, min 2 s);
//           no text / no scene → 0 (nothing to show: the queue says `none`);
//   page  → max(reading estimate of `page.text`, hold_seconds |
//           PAGE_HOLD_SECONDS); a page without text → its hold.
//
// Readiness is NOT affected: an estimate never makes anything ready (решение
// 20) — progress, export, the merged audio and «Сохранить видео» ignore it.

'use strict';

// S-4: the narration speech-rate heuristic, canonical home — the Generation
// package dirty-grammar tier.
const { estimateSpeechDurationSec } = require('@animastor/generation').dirtyGrammar;

const PAGES_CHAPTER = '_pages';

function log(msg) { console.log(`[TEXT-DURATION] ${msg}`); }

function loadPage(bookId, pageId) {
    try {
        const bookModule = require('../book');
        const loaded = bookModule.loadBook(bookId);
        const found = loaded ? bookModule.findPage(loaded, pageId) : null;
        return found ? found.page : null;
    } catch (_) {
        return null;
    }
}

/** hold_seconds of a page, else PAGE_HOLD_SECONDS (the book merge rule). */
function pageHoldFor(bookId, pageId) {
    const { pageHoldSeconds } = require('./book-timeline');
    return pageHoldSeconds(loadPage(bookId, pageId));
}

/**
 * Preview length of a page: max(reading estimate of its text, its hold).
 * @param {object|null} page
 * @returns {number} seconds
 */
function pagePreviewSec(page) {
    const { pageHoldSeconds } = require('./book-timeline');
    const hold = pageHoldSeconds(page);
    const text = page && typeof page.text === 'string' ? page.text.trim() : '';
    return text ? Math.max(estimateSpeechDurationSec(text), hold) : hold;
}

/**
 * Text estimate of an element without ready audio (seconds).
 * @param {string} bookId
 * @param {string} chapterId  '_pages' for a page
 * @param {string} sceneId    the page_id for a page
 * @returns {Promise<number>} 0 when a scene has no text
 */
async function estimateDurationFromSceneText(bookId, chapterId, sceneId) {
    if (chapterId === PAGES_CHAPTER) return pagePreviewSec(loadPage(bookId, sceneId));
    try {
        const bookSource = require('./book-source');
        const scene = bookSource.getCanonicalScene(bookId, chapterId, sceneId);
        const fullText = scene && scene.payload && scene.payload.audio ? scene.payload.audio.full_text || '' : '';
        if (!String(fullText).trim()) return 0;
        return estimateSpeechDurationSec(fullText);
    } catch (err) {
        log(`estimate failed for ${bookId}/${chapterId}/${sceneId}: ${err.message}`);
        return 0;
    }
}

module.exports = {
    PAGES_CHAPTER,
    estimateSpeechDurationSec,
    estimateDurationFromSceneText,
    pageHoldFor,
    pagePreviewSec,
};
