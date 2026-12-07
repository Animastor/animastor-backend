// ======================================================
// book-timeline — the book merge in PLAYBACK ORDER (VBook 5 §6.3)
// ======================================================
// The one layout both book tracks follow — the merged mp3 (audio/generation
// mergeBookAudio, GET /audio) and the merged mp4 (video/video-merge
// mergeBookVideosFromSources, GET /export, «Сохранить видео»):
//
//   order  collectPlaybackOrder (orchestration-v2/gen-targets): cover →
//          [part title → epigraph] → chapter title → scenes of the chapter …
//   D      the element's duration on BOTH tracks:
//            an element with audio  → the duration of its audio file;
//            a page without audio   → page.hold_seconds, else the config
//                                     PAGE_HOLD_SECONDS (default 5 s, runtime
//                                     PAGE_HOLD_SECONDS_DEFAULT);
//            a scene without audio  → SKIPPED on both tracks (warning).
//   mp3    an element with audio → its file; a page without audio → silence D.
//   mp4    a page → the page picture for D seconds (no picture → black frame);
//          a scene with video → its video (as before VBook 5);
//          a scene with audio but no video → black frame for D (logged).
//
// Pure planning: it reads the disk (which files exist) and probes durations
// through the injected probe; it writes nothing.

'use strict';

const fs = require('fs');
const path = require('path');
const artifactNaming = require('@animastor/generation').artifactNaming;
const config = require('../config/runtime-config');
const genTargets = require('../orchestration-v2/gen-targets');

function outputPath(buildId, name) {
    return path.join(config.OUTPUT_DIR, buildId, name);
}

/** The hold of a page without audio (seconds). */
function pageHoldSeconds(page, holdDefault = config.PAGE_HOLD_SECONDS) {
    const own = page && Number(page.hold_seconds);
    if (Number.isFinite(own) && own > 0) return own;
    const def = Number(holdDefault);
    return Number.isFinite(def) && def > 0 ? def : 5;
}

/**
 * The entries of a book merge: scenes and pages in playback order.
 * `items` may already be a list (the caller's entries, e.g. a fake scene list
 * of a test) — then it is used as is.
 */
function mergeEntries(facade, loaded) {
    return genTargets.genEntries(facade, loaded);
}

/**
 * @param {object} o
 * @param {Array}  o.entries   scenes / pages (gen-targets entries or {chapter_id, scene_id})
 * @param {string} o.buildId
 * @param {string} o.bookId
 * @param {(p:string)=>Promise<number>} o.probe  duration of an audio file (s), 0 when unknown
 * @param {number} [o.holdDefault]
 * @param {(m:string)=>void} [o.warn]
 * @returns {Promise<{items: Array, skipped: Array}>}
 *   item: { kind:'page'|'scene', chapter_id, scene_id, page_kind?, audio: path|null,
 *           duration, hold: boolean, image: path|null (a page picture on disk) }
 */
async function buildBookTimeline({ entries, buildId, bookId, probe, holdDefault, warn = () => {} }) {
    const items = [];
    const skipped = [];
    for (const e of entries || []) {
        if (!e || !e.chapter_id || !e.scene_id) continue;
        const isPage = genTargets.isPageEntry(e) || e.chapter_id === genTargets.PAGES_CHAPTER;
        const audioFile = outputPath(buildId, artifactNaming.sceneAudioName(bookId, e.chapter_id, e.scene_id));
        const hasAudio = fs.existsSync(audioFile);
        const audioSec = hasAudio ? (Number(await probe(audioFile)) || 0) : 0;
        if (isPage) {
            const image = outputPath(buildId, artifactNaming.sceneImageName(bookId, e.chapter_id, e.scene_id, genTargets.PAGE_IMAGE_UNIT));
            const withAudio = hasAudio && audioSec > 0;
            items.push({
                kind: 'page',
                chapter_id: e.chapter_id,
                scene_id: e.scene_id,
                page_kind: e.page_kind || (e.page && e.page.kind) || null,
                audio: withAudio ? audioFile : null,
                duration: withAudio ? audioSec : pageHoldSeconds(e.page || e.payload, holdDefault),
                hold: !withAudio,
                image: fs.existsSync(image) ? image : null,
            });
            continue;
        }
        if (!hasAudio || !(audioSec > 0)) {
            warn(`book timeline: scene ${e.chapter_id}/${e.scene_id} has no audio — skipped on both tracks`);
            skipped.push({ chapter_id: e.chapter_id, scene_id: e.scene_id, reason: 'no_audio' });
            continue;
        }
        items.push({ kind: 'scene', chapter_id: e.chapter_id, scene_id: e.scene_id, audio: audioFile, duration: audioSec, hold: false, image: null });
    }
    return { items, skipped };
}

/** Total length of a timeline (s). */
function timelineSeconds(items) {
    return (items || []).reduce((a, it) => a + (Number(it.duration) || 0), 0);
}

module.exports = { buildBookTimeline, mergeEntries, pageHoldSeconds, timelineSeconds };
