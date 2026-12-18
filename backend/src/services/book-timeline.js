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
// Pure planning: readiness (services/readiness) says what is ready and how long
// it is (step 4c); it writes nothing.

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
 * VBook 5 step 4c (решения 20, 21): the layout follows THE readiness — the
 * same answer the player gets:
 *   scene  → ready audio: its exact length (readiness duration); the scene's
 *            video counts only when it is ready; not ready audio → skipped
 *            (placeholder / stale audio is never merged);
 *   page   → ready audio: its length; else a ready picture: the hold; else
 *            skipped (the player skips it too). The picture is used only when
 *            ready.
 * @param {object} o
 * @param {Array}  o.entries   scenes / pages (gen-targets entries)
 * @param {string} o.buildId
 * @param {string} o.bookId
 * @param {object} o.readiness a readiness view of the book (services/readiness forBook)
 * @param {number} [o.holdDefault]
 * @param {(m:string)=>void} [o.warn]
 * @returns {Promise<{items: Array, skipped: Array}>}
 *   item: { kind:'page'|'scene', chapter_id, scene_id, page_kind?, audio: path|null,
 *           audio_version, duration, hold: boolean, image: path|null, image_version,
 *           video_ready: boolean, video_version }
 */
/** The picture of a page for the export: the composite of an overlay page (its background when drawing fails). */
async function pictureOf(img, warn, pageId) {
    if (!img || !img.overlay) return img ? img.file : null;
    try {
        return await img.overlay.render();
    } catch (err) {
        warn(`book timeline: page ${pageId} — the text could not be laid over (${err.message}); the background is used`);
        return img.overlay.background;
    }
}

async function buildBookTimeline({ entries, buildId, bookId, readiness, holdDefault, warn = () => {} }) {
    if (!readiness || typeof readiness.get !== 'function') throw new Error('buildBookTimeline: a readiness view is required (VBook 5 step 4c)');
    const items = [];
    const skipped = [];
    for (const e of entries || []) {
        if (!e || !e.chapter_id || !e.scene_id) continue;
        const isPage = genTargets.isPageEntry(e) || e.chapter_id === genTargets.PAGES_CHAPTER;
        const st = await readiness.item(e.chapter_id, e.scene_id);
        const audioReady = st.audio.state === 'ready';
        const audioSec = audioReady ? Number(await readiness.duration(e.chapter_id, e.scene_id)) || 0 : 0;
        const withAudio = audioReady && audioSec > 0;
        if (isPage) {
            const imageReady = st.image.state === 'ready';
            if (!withAudio && !imageReady) {
                warn(`book timeline: page ${e.scene_id} has neither ready audio nor a ready picture — skipped (as in the player)`);
                skipped.push({ chapter_id: e.chapter_id, scene_id: e.scene_id, reason: 'not_ready', audio: st.audio.state, image: st.image.state });
                continue;
            }
            items.push({
                kind: 'page',
                chapter_id: e.chapter_id,
                scene_id: e.scene_id,
                page_kind: e.page_kind || (e.page && e.page.kind) || null,
                audio: withAudio ? st.audio.file : null,
                audio_version: withAudio ? st.audio.version : null,
                duration: withAudio ? audioSec : pageHoldSeconds(e.page || e.payload, holdDefault),
                hold: !withAudio,
                // §6.5: an overlay page — the background with its text (the composite, drawn when missing)
                image: imageReady ? await pictureOf(st.image, warn, e.scene_id) : null,
                image_version: imageReady ? st.image.version : null,
                video_ready: false, video_version: null,
            });
            continue;
        }
        if (!withAudio) {
            warn(`book timeline: scene ${e.chapter_id}/${e.scene_id} has no ready audio (${st.audio.state}) — skipped on both tracks`);
            skipped.push({ chapter_id: e.chapter_id, scene_id: e.scene_id, reason: 'no_audio', audio: st.audio.state });
            continue;
        }
        const videoReady = st.video.state === 'ready';
        items.push({
            kind: 'scene', chapter_id: e.chapter_id, scene_id: e.scene_id,
            audio: st.audio.file, audio_version: st.audio.version, duration: audioSec, hold: false,
            image: null, image_version: null,
            video_ready: videoReady, video_version: videoReady ? st.video.version : null,
        });
    }
    return { items, skipped };
}

/**
 * The inputs manifest of a merged track: the elements in play order with the
 * versions of their inputs. A merged file is reused only when its manifest
 * equals the current one (§4) — never on «the file exists and is valid».
 */
function inputsManifest(items, track) {
    const crypto = require('crypto');
    const list = (items || []).map((it) => (track === 'video'
        ? [it.chapter_id, it.scene_id, it.audio_version, it.video_version, it.image_version, Number(it.duration).toFixed(3)]
        : [it.chapter_id, it.scene_id, it.audio_version, it.hold ? Number(it.duration).toFixed(3) : null]));
    return crypto.createHash('sha256').update(JSON.stringify({ track, list })).digest('hex');
}

/** Total length of a timeline (s). */
function timelineSeconds(items) {
    return (items || []).reduce((a, it) => a + (Number(it.duration) || 0), 0);
}

module.exports = { buildBookTimeline, inputsManifest, mergeEntries, pageHoldSeconds, timelineSeconds };
