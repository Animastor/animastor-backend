// ======================================================
// readiness — ONE answer to «is this element ready?» (VBook 5, решение 20)
// ======================================================
// An element (a scene, or a page: chapter '_pages' / page_id) is READY on a
// layer ⇔
//   1. orchestration v2 accepted its result: scene_assets row of the book's
//      build with status 'ready' (written only by the acceptance transaction);
//   2. the row's scene_hash equals the hash of the CURRENT content — the very
//      hash orchestration v2 computes when it plans (orchestration-v2 ports:
//      audio `audio-v2:…`, image `image-v2:…` / part `iu-v2:…`, video
//      `video-v2:…` — the ports are called, nothing is recomputed here);
//   3. the file is on disk.
// Решение 23 (10.12): silent placeholder files are no longer produced; the
// former `placeholder` state is gone. A legacy silent file left on disk (its
// sidecar marker, or a legacy 'placeholder' row) is `stale`
// (reason legacy_placeholder) — never ready.
//
// States: ready | stale | pending | missing, plus `none` — the
// element has no such layer (a page without audio, a scene without text, a
// page's video).
//   stale   — accepted for older content (hash differs, row stale), or a file
//             on disk that orchestration has not accepted for this content
//   pending — nothing accepted, no file
//   missing — accepted for the current content, the file is gone
//
// Users: the player (@animastor/player — /status, /playback-queue,
// /assets-state, storyboard durations), the progress adapter (cross-check),
// the book timeline (export / merged audio and video). One function, so the
// player, the generator, the export and the editor never disagree.
//
// Read only: one SELECT of scene_assets per book view (scene-assets-repo); the video hash runs the
// video planner (read-only SELECTs of gen_jobs / scene_assets / image_units).

'use strict';

const fs = require('fs');
const path = require('path');
const genTargets = require('../orchestration-v2/gen-targets');
const { noReferenceOf } = require('../orchestration-v2/image-ports');
const composite = require('../image/page-composite');

const STATES = Object.freeze(['ready', 'stale', 'pending', 'missing', 'none']);
const LAYERS = Object.freeze(['audio', 'image', 'video']);

const short = (h) => (typeof h === 'string' && h ? h.replace(/^[a-z0-9-]+:/, '').slice(0, 16) : null);
/**
 * The file to show / export for an image answer: an overlay page → its composite
 * (drawn now when missing), anything else → the file as it is. Null — nothing.
 */
async function pictureFile(img) {
    if (!img) return null;
    if (img.overlay) return img.overlay.render();
    return img.file || null;
}
const exists = (p) => { try { return !!p && fs.statSync(p).isFile(); } catch (_) { return false; } };
const mtimeVersion = (p) => { try { return Math.floor(fs.statSync(p).mtimeMs).toString(16); } catch (_) { return null; } };

function result(state, extra = {}) {
    return { state, file: null, hash: null, current_hash: null, duration_sec: null, version: null, reason: null, ...extra };
}

/**
 * @param {object} o
 * @param {object} o.book          vbook-runtime facade (loadBook / collectScenes)
 * @param {object} o.audioPorts    orchestration-v2 audio ports (_sceneUnits)
 * @param {object} o.imagePorts    orchestration-v2 image ports (_sceneUnits)
 * @param {object} [o.videoPorts]  orchestration-v2 video ports (_planScene); absent → video never ready
 * @param {Function} o.loadAssets  (bookId, buildId) → Promise<rows> (scene-assets-repo.listLayerAssetsOfBuild)
 * @param {Function} [o.db]        () → {query} for the video planner (read-only SELECTs)
 * @param {string|Function} o.outputDir   artifact root (or a getter)
 * @param {object} o.artifactNaming       @animastor/generation artifactNaming
 * @param {object} o.segments      audio/segments (buildSegments)
 * @param {object} [o.marker]      audio/placeholder-marker (isPlaceholderAudioFile) — the
 *                                 legacy guard: a marked silent file is never ready
 * @param {Function} [o.probe]     (file) → Promise<seconds>, when the row has no duration
 * @param {Function} [o.pageHold]  (page) → seconds (book-timeline.pageHoldSeconds)
 * @param {Function} [o.estimate]  (bookId, ch, sc) → Promise<seconds> (text estimate: storyboard
 *                                 timings and the player's preview length — services/text-duration)
 * @param {Function} [o.imageProfile] (bookId) → Promise<{image_profile, image_reference_mode}> (absent: passport)
 * @param {Function} [o.log]
 */
function createReadiness(o) {
    const log = o.log || (() => {});
    const outDir = () => (typeof o.outputDir === 'function' ? o.outputDir() : o.outputDir);
    const naming = o.artifactNaming;

    /**
     * A view of one book: the book is loaded and scene_assets read ONCE; every
     * answer of the view is memoised. Null when the book is not on disk.
     */
    async function forBook(bookId, opts = {}) {
        const loaded = opts.loaded || o.book.loadBook(bookId);
        if (!loaded) return null;
        const buildId = (loaded.manifest && loaded.manifest.build_id) || 'default';
        const dir = path.join(outDir(), buildId);
        let rows = [];
        let assetsRead = false; // false: every file looks «not accepted»
        try {
            rows = (await o.loadAssets(bookId, buildId)) || [];
            assetsRead = true;
        } catch (err) {
            // no PG → nothing is accepted → nothing is ready (never a false READY)
            log(`[READINESS] ${bookId}: scene_assets unreadable (${err.message}) — nothing ready`);
            rows = [];
        }
        // IMAGE_REFERENCES.md §2: the image profile of the book decides the current hash of its frames
        let imageProfile;
        if (typeof o.imageProfile === 'function') {
            try { imageProfile = await o.imageProfile(bookId); } catch (err) { log(`[READINESS] ${bookId}: image profile unreadable (${err.message})`); }
        }
        const key = (c, s, l) => `${c}\u0000${s}\u0000${l}`;
        const rowOf = new Map(rows.map((r) => [key(r.chapter_id, r.scene_id, r.asset_type), r]));
        const entries = genTargets.genEntries(o.book, loaded);
        const entryOf = new Map(entries.map((e) => [`${e.chapter_id}\u0000${e.scene_id}`, e]));
        const memo = new Map();

        const file = (name) => path.join(dir, name);

        function audioOf(entry, ch, sc) {
            let segs = [];
            try { segs = o.segments.buildSegments(entry); } catch (_) { segs = []; }
            if (!segs.length) return result('none', { reason: 'no_audio_in_book' });
            const f = file(naming.sceneAudioName(bookId, ch, sc));
            const has = exists(f);
            const row = rowOf.get(key(ch, sc, 'audio'));
            let current = null;
            try {
                const units = o.audioPorts._sceneUnits(loaded, entry, bookId, buildId, segs);
                current = units.length ? units[0].scene_hash : null;
            } catch (err) { current = null; }
            const base = { file: has ? f : null, hash: row ? row.scene_hash || null : null, current_hash: current };
            const legacySilence = (has && o.marker && o.marker.isPlaceholderAudioFile(f)) || (row && row.status === 'placeholder');
            if (legacySilence) return result(has ? 'stale' : 'pending', { ...base, reason: 'legacy_placeholder' });
            if (row && row.status === 'ready') {
                if (!has) return result('missing', { ...base, reason: 'file_absent' });
                if (!current) return result('stale', { ...base, reason: 'hash_unavailable' });
                if (row.scene_hash !== current) return result('stale', { ...base, reason: 'hash_differs' });
                return result('ready', {
                    ...base,
                    duration_sec: Number(row.duration_sec) > 0 ? Number(row.duration_sec) : null,
                    version: short(row.sha256) || short(row.scene_hash) || mtimeVersion(f),
                });
            }
            if (row && row.status === 'stale') return result('stale', { ...base, reason: 'row_stale' });
            if (has) return result('stale', { ...base, reason: 'not_accepted' });
            return result('pending', base);
        }

        function imageOf(entry, ch, sc) {
            const row = rowOf.get(key(ch, sc, 'image'));
            const parts = row && row.metadata && row.metadata.gen_parts && typeof row.metadata.gen_parts === 'object'
                ? row.metadata.gen_parts : {};
            // Р4 изменено 18.12.2026: heroes an accepted frame was drawn with by text compare by text
            const textFor = typeof o.imagePorts._textForParts === 'function' ? o.imagePorts._textForParts(parts) : null;
            let units = [];
            try { units = o.imagePorts._sceneUnits(loaded, entry, buildId, imageProfile, textFor); } catch (_) { units = []; }
            if (!units.length) return result('none', { reason: 'no_image_units' });
            let refHashes = null;
            const refHashOf = (unitKey) => {
                if (!refHashes) {
                    refHashes = new Map();
                    const byRefs = { ...(imageProfile || {}), image_profile: 'reference', reason: null };
                    try { for (const t of o.imagePorts._sceneUnits(loaded, entry, buildId, byRefs, textFor)) refHashes.set(t.unit_key, t.input.part_hash); } catch (_) { /* none */ }
                }
                return refHashes.get(unitKey);
            };
            let textHashes = null;
            const textHashOf = (unitKey) => {
                if (!textHashes) {
                    textHashes = new Map();
                    const byText = imageProfile && imageProfile.reason ? imageProfile
                        : { ...(imageProfile || {}), image_profile: 'passport', reason: 'no_reference_worker' };
                    try { for (const t of o.imagePorts._sceneUnits(loaded, entry, buildId, byText)) textHashes.set(t.unit_key, t.input.part_hash); } catch (_) { /* none */ }
                }
                return textHashes.get(unitKey);
            };
            const current = units[0].scene_hash;
            const unitStates = {};
            let anyFile = false;
            let allFiles = true;
            for (const u of units) {
                const f = file(naming.sceneImageName(bookId, ch, sc, u.unit_key));
                const has = exists(f);
                anyFile = anyFile || has;
                allFiles = allFiles && has;
                const p = parts[u.unit_key];
                // §8.1: drawn by text for want of a node for references — its own state, not stale, while the
                // text of the frame is what it was drawn from (the hash of the by-text plan)
                const noRef = noReferenceOf(p) && p.part_hash === textHashOf(u.unit_key) ? noReferenceOf(p) : null;
                // §8.1 (owner 18.12.2026): drawn by references, the node is gone → it stays ready while its
                // text is the same (the hash of the plan by references); it is never redrawn by text
                const keptRef = !!(p && imageProfile && imageProfile.reason && p.image_profile === 'reference'
                    && p.part_hash === refHashOf(u.unit_key));
                let state;
                if (p && (p.part_hash === u.input.part_hash || noRef || keptRef)) state = has ? 'ready' : 'missing';
                else if (p || has) state = 'stale';
                else state = 'pending';
                // file_version: the version of the picture on disk whatever its state (the
                // editor shows a stale picture too); `version` stays «ready only» (player)
                const fileVersion = has ? ((p && short(p.sha256)) || mtimeVersion(f)) : null;
                unitStates[u.unit_key] = {
                    state, file: has ? f : null,
                    ...(noRef && state === 'ready' ? { no_reference: noRef } : {}),
                    version: state === 'ready' ? fileVersion : null,
                    file_version: fileVersion,
                };
            }
            const page = genTargets.isPageEntry(entry);
            // VBOOK_FORMAT_V5 §6.5: an overlay page shows its background WITH the text laid over it —
            // the composite (page-composite): its own file name and version (background version + text
            // layer), drawn on first read through `overlay.render()`; readiness stays the background's
            let overlay = null;
            const pu = page ? unitStates[genTargets.PAGE_IMAGE_UNIT] : null;
            if (pu && pu.file && units[0].text_mode === 'overlay' && entry.page) {
                const bgFile = pu.file;
                const bgVersion = pu.file_version;
                const cVersion = composite.compositeVersion(bgVersion, entry.page);
                overlay = {
                    background: bgFile,
                    background_version: bgVersion,
                    file: file(composite.compositeName(path.basename(bgFile), bgVersion, entry.page)),
                    version: cVersion,
                    render: () => composite.ensure({ background: bgFile, backgroundVersion: bgVersion, page: entry.page, log }),
                };
                Object.assign(pu, { background_file: bgFile, file: overlay.file, file_version: cVersion, version: pu.version ? cVersion : null });
            }
            const base = {
                // the element's picture: a page → its `page` unit; a scene → the
                // picture of its first unit (JSON order) that has a file (exact names)
                file: page
                    ? (unitStates[genTargets.PAGE_IMAGE_UNIT] ? unitStates[genTargets.PAGE_IMAGE_UNIT].file : null)
                    : ((units.map((u) => unitStates[u.unit_key]).find((x) => x.file) || {}).file || null),
                hash: row ? row.scene_hash || null : null, current_hash: current, units: unitStates,
                ...(overlay ? { overlay } : {}),
            };
            if (row && row.status === 'ready') {
                if (!allFiles) return result('missing', { ...base, reason: 'file_absent' });
                // a scene whose other frames are current and some are «без референса» is ready to play
                const allReady = units.every((u) => unitStates[u.unit_key].state === 'ready');
                if (row.scene_hash !== current && !allReady) return result('stale', { ...base, reason: 'hash_differs' });
                return result('ready', { ...base, version: overlay ? overlay.version : (short(row.sha256) || short(row.scene_hash)) });
            }
            if (row && row.status === 'stale') return result('stale', { ...base, reason: 'row_stale' });
            if (anyFile) return result('stale', { ...base, reason: 'not_accepted' });
            return result('pending', base);
        }

        async function videoOf(entry, ch, sc) {
            if (genTargets.isPageEntry(entry)) return result('none', { reason: 'pages_have_no_video' });
            const f = file(naming.sceneVideoName(bookId, ch, sc));
            const has = exists(f);
            const row = rowOf.get(key(ch, sc, 'video'));
            const base = { file: has ? f : null, hash: row ? row.scene_hash || null : null };
            if (row && row.status === 'ready') {
                if (!has) return result('missing', { ...base, reason: 'file_absent' });
                let current = null;
                let why = 'hash_unavailable';
                if (o.videoPorts && typeof o.videoPorts._planScene === 'function' && typeof o.db === 'function') {
                    try {
                        const plan = await o.videoPorts._planScene(o.db(), bookId, loaded, entry, buildId, { profile: imageProfile });
                        if (plan && plan.groups && plan.groups.length) current = plan.groups[0].scene_hash;
                        else why = plan && plan.skip ? plan.skip : (plan && plan.wait ? 'inputs_in_work' : why);
                    } catch (err) { why = 'hash_unavailable'; }
                }
                if (!current) return result('stale', { ...base, reason: why });
                if (row.scene_hash !== current) return result('stale', { ...base, current_hash: current, reason: 'hash_differs' });
                return result('ready', {
                    ...base, current_hash: current,
                    duration_sec: Number(row.duration_sec) > 0 ? Number(row.duration_sec) : null,
                    version: short(row.sha256) || short(row.scene_hash) || mtimeVersion(f),
                });
            }
            if (row && row.status === 'stale') return result('stale', { ...base, reason: 'row_stale' });
            if (has) return result('stale', { ...base, reason: 'not_accepted' });
            return result('pending', base);
        }

        /**
         * readiness(item, layer) of this book.
         * @returns {Promise<{state, file, hash, current_hash, duration_sec, version, reason, units?}>}
         */
        async function get(chapterId, sceneId, layer) {
            if (!LAYERS.includes(layer)) throw new Error(`readiness: unknown layer ${JSON.stringify(layer)}`);
            const k = key(chapterId, sceneId, layer);
            if (memo.has(k)) return memo.get(k);
            const p = (async () => {
                const entry = entryOf.get(`${chapterId}\u0000${sceneId}`);
                if (!entry) return result('none', { reason: 'not_in_book' });
                if (layer === 'audio') {
                    const r = audioOf(entry, chapterId, sceneId);
                    if (r.state === 'ready' && !(r.duration_sec > 0) && o.probe) {
                        try { r.duration_sec = Number(await o.probe(r.file)) || null; } catch (_) { /* unknown */ }
                    }
                    return r;
                }
                if (layer === 'image') return imageOf(entry, chapterId, sceneId);
                return videoOf(entry, chapterId, sceneId);
            })();
            memo.set(k, p);
            return p;
        }

        /** All three layers of one element. */
        async function item(chapterId, sceneId) {
            const [audio, image, video] = await Promise.all(LAYERS.map((l) => get(chapterId, sceneId, l)));
            return { audio, image, video };
        }

        /**
         * The playback duration of an element (§4): ready audio → its exact length
         * (scene_assets.duration_sec, measured on the file at acceptance; else the
         * file is probed); a page → hold_seconds / PAGE_HOLD_SECONDS; else 0 (an
         * unready scene has no playback duration — the player's draft mode uses
         * estimate()). image_units are not a source of duration.
         */
        async function duration(chapterId, sceneId) {
            const a = await get(chapterId, sceneId, 'audio');
            if (a.state === 'ready' && a.duration_sec > 0) return a.duration_sec;
            const entry = entryOf.get(`${chapterId}\u0000${sceneId}`);
            if (entry && genTargets.isPageEntry(entry)) return o.pageHold ? o.pageHold(entry.page) : 5;
            return 0;
        }

        /**
         * Text estimate of an element that has no ready audio: storyboard timings
         * and the preview length of the queue (решение 21, поправка 10.12) — one
         * number. Never makes anything ready.
         */
        async function estimate(chapterId, sceneId) {
            if (!o.estimate) return 0;
            try { return Number(await o.estimate(bookId, chapterId, sceneId)) || 0; } catch (_) { return 0; }
        }

        return { book_id: bookId, build_id: buildId, assets_read: assetsRead, loaded, entries, get, item, duration, estimate };
    }

    /** Shortcut: readiness of one element of one layer. */
    async function readiness(bookId, item, layer) {
        const view = await forBook(bookId);
        if (!view) return result('none', { reason: 'book_not_found' });
        const ch = item.chapter_id || (item.page_id ? genTargets.PAGES_CHAPTER : null);
        const sc = item.scene_id || item.page_id;
        return view.get(ch, sc, layer);
    }

    return { forBook, readiness };
}

module.exports = { createReadiness, pictureFile, STATES, LAYERS };
