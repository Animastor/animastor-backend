// ======================================================
// PLAYER ROUTES — PLAYBACK QUEUE (book chunks + assets-state)
// ======================================================
// Byte-for-byte relocation from the host routes/book/chunks-routes.cjs
// (Player route split, then physical move to packages/animastor-player — no
// behavior change):
//   - GET /api/v1/book/:bookId/playback-queue — the playback queue by the
//     book playback order (VBook 5; GET /chunks, cover_chunk_id and
//     cover_iu_* are gone);
//   - GET /api/v1/book/:bookId/assets-state — readiness counters.
//
// assets-state is a SHARED endpoint: the Generate page gates on it as much
// as the Player does (dirty-unit counters, layer config) — recorded as an
// intentional mixed responsibility (audit §3.4.5). PG scene-assets repo and
// Redis chunk reads stay host-side infra (a full playback-projection port is
// deliberately premature); the pure IU math stays host-side
// (routes/book/iu-progress-utils.cjs — kept pure, injected as the
// computeIuReady port). Consumers: web generateStore/playbackStore,
// Android, tests.

const path = require('path');
const fs = require('fs');
const naming = require('./artifact-naming.cjs');

const PAGES_CHAPTER = '_pages';

module.exports = function(app, ctx, deps) {
    const { getAllChunks, getBookWindowStatus, sceneAssetsRepo, computeIuReady, image, bookProjections } = deps;
    const pageHoldDefault = Number(deps.pageHoldSeconds) > 0 ? Number(deps.pageHoldSeconds) : 5;

    // ── PLAYBACK QUEUE (VBook 5 §5, §5.1) ─────────────────────────────────
    // One element per entry of the book playback order (collectPlaybackOrder):
    //   cover → [part title → epigraph] → chapter title → scenes.
    // A page plays as ONE picture for its whole duration with its own audio:
    //   duration = length of the page mp3, else hold_seconds, else the
    //   PAGE_HOLD_SECONDS default (5 s); no picture yet → image: null (the
    //   fronts show the curtains, owner decision 15).
    // A scene keeps its storyboard / timings routes (duration_sec: null here —
    // the storyboard gives it). `background` is the picture shown before the
    // start: the cover picture when it exists.
    // Replaces GET /book/:id/chunks (removed — no front read it; ADR §9).
    app.get('/api/v1/book/:bookId/playback-queue', async (req, res) => {
        try {
            const { bookId } = req.params;
            const book = ctx.playerModel.loadBook(bookId);
            if (!book) return res.status(404).json({ error: 'Book not found' });
            const buildId = ctx.getEffectiveBuildId(bookId, req.query.build_id, ctx.log);
            const dir = buildId ? ctx.buildDir(buildId) : null;
            const has = (name) => !!dir && fs.existsSync(path.join(dir, name));
            const enc = encodeURIComponent;
            const media = (ch, sc, kind) => `/api/v1/scene/${enc(bookId)}/${enc(ch)}/${enc(sc)}/${kind}`;
            const order = bookProjections.collectPlaybackOrder(book);
            const items = [];
            for (let i = 0; i < order.length; i++) {
                const it = order[i];
                const ch = it.gen_chapter_id;
                const sc = it.gen_scene_id;
                const audioReady = has(naming.sceneAudioName(bookId, ch, sc));
                const base = {
                    index: i,
                    kind: it.kind,
                    label: it.label,
                    chapter_id: it.chapter_id,
                    gen_chapter_id: ch,
                    gen_scene_id: sc,
                    chunk_id: `${naming.sceneArtifactPrefix(bookId, ch, sc)}_0001`,
                    audio: { url: media(ch, sc, 'audio'), ready: audioReady },
                };
                if (it.kind === 'page') {
                    const found = bookProjections.findPage(book, it.page_id);
                    const page = found ? found.page : {};
                    const imageReady = has(naming.pageImageName(bookId, it.page_id));
                    let duration = null;
                    if (audioReady && image && typeof image.getSceneDuration === 'function') {
                        try { duration = await image.getSceneDuration(buildId, bookId, ch, sc); } catch (_) { duration = null; }
                    }
                    const hold = Number(page.hold_seconds) > 0 ? Number(page.hold_seconds) : pageHoldDefault;
                    items.push({
                        ...base,
                        page_id: it.page_id,
                        page_kind: it.page_kind,
                        has_audio: !!page.audio,
                        image: imageReady ? media(ch, sc, 'image') : null,
                        hold_seconds: hold,
                        duration_sec: duration > 0 ? duration : hold,
                    });
                } else {
                    items.push({
                        ...base,
                        scene_id: it.scene_id,
                        storyboard: media(ch, sc, 'storyboard'),
                        duration_sec: null,
                    });
                }
            }
            const cover = items.find((x) => x.kind === 'page' && x.page_kind === 'cover');
            const windowStatus = await getBookWindowStatus(bookId);
            return res.json({
                book_id: bookId,
                build_id: buildId || null,
                total: items.length,
                items,
                background: { image: cover && cover.image ? cover.image : null },
                ...windowStatus,
            });
        } catch (err) {
            console.error('[PLAYBACK-QUEUE] Error:', err.message);
            return res.status(500).json({ error: err.message });
        }
    });

    // ── ASSETS STATE (readiness — shared with Generator gating) ──────────
    app.get('/api/v1/book/:bookId/assets-state', async (req, res) => {
        try {
            const { bookId } = req.params;
            const { scope, chapter_id, scene_id } = req.query;

            const allChunkIds = await getAllChunks(bookId);
            const totalChunks = allChunkIds.length;

            const chunkById = new Map();
            if (allChunkIds.length > 0) {
                try {
                    const raw = await ctx.redis.mget(allChunkIds.map(id => `animastor:chunk:${id}`));
                    for (let i = 0; i < allChunkIds.length; i++) {
                        if (!raw[i]) continue;
                        try {
                            const c = JSON.parse(raw[i]);
                            if (!c.audio_status) c.audio_status = 'pending';
                            if (!c.image_status) c.image_status = c.image ? 'ready' : 'pending';
                            if (!c.video_status) c.video_status = 'pending';
                            chunkById.set(allChunkIds[i], c);
                        } catch (_) {}
                    }
                } catch (mgetErr) {
                    for (const cid of allChunkIds) {
                        try { const c = await ctx.getChunk(cid); if (c) chunkById.set(cid, c); } catch (_) {}
                    }
                }
            }

            let filteredIds = allChunkIds;
            if ((scope === 'current_chapter' || scope === 'chapter') && chapter_id) {
                filteredIds = allChunkIds.filter(cid => chunkById.get(cid)?.chapter_id === chapter_id);
            } else if ((scope === 'current_scene' || scope === 'scene') && chapter_id && scene_id) {
                filteredIds = allChunkIds.filter(cid => {
                    const c = chunkById.get(cid);
                    return c?.chapter_id === chapter_id && c?.scene_id === scene_id;
                });
            }

            let audioReady = 0, audioReadyReal = 0, imageReady = 0, videoReady = 0;
            let audioError = 0, imageError = 0, videoError = 0;
            let hasAudio = false, hasImage = false, hasVideo = false;

            const isErr = (s) => s === 'error' || s === 'failed';
            for (const cid of filteredIds) {
                const chunk = chunkById.get(cid);
                if (!chunk) continue;
                if (chunk.audio_status === 'ready' || chunk.audio_status === 'placeholder') {
                    audioReady++; hasAudio = true;
                    if (chunk.audio_status === 'ready') audioReadyReal++;
                } else if (isErr(chunk.audio_status)) { audioError++; }
                if (chunk.image_status === 'ready') { imageReady++; hasImage = true; }
                else if (isErr(chunk.image_status)) { imageError++; }
                if (chunk.video_status === 'ready') { videoReady++; hasVideo = true; }
                else if (isErr(chunk.video_status)) { videoError++; }
            }

            let scopeIuTotal = 0, scopeIuReady = 0;
            try {
                let buildId = chunkById.get(filteredIds[0])?.build_id;
                if (!buildId) {
                    for (const cid of allChunkIds) {
                        const b = chunkById.get(cid)?.build_id;
                        if (b) { buildId = b; break; }
                    }
                }

                if (buildId) {
                    const uniqueScenes = new Map();
                    for (const cid of filteredIds) {
                        const chunk = chunkById.get(cid);
                        if (chunk?.chapter_id && chunk?.scene_id) {
                            uniqueScenes.set(`${chunk.chapter_id}:${chunk.scene_id}`, {
                                chapter_id: chunk.chapter_id, scene_id: chunk.scene_id,
                            });
                        }
                    }

                    for (const { chapter_id: ch, scene_id: sc } of uniqueScenes.values()) {
                        const rows = await ctx.iuRepo.getImageUnitsForScene(buildId, bookId, ch, sc);
                        if (rows.length > 0) {
                            scopeIuTotal += rows.length;
                            scopeIuReady += await computeIuReady(ctx.redis, sceneAssetsRepo, bookId, ch, sc, rows.length);
                        }
                    }

                }
            } catch (_) {}

            const sceneCounts = { total: 0, audio_ready: 0, image_ready: 0, video_ready: 0 };
            for (const cid of filteredIds) {
                const c = chunkById.get(cid);
                if (!c || c.chapter_id === PAGES_CHAPTER) continue;
                sceneCounts.total++;
                if (c.audio_status === 'ready') sceneCounts.audio_ready++;
                if (c.image_status === 'ready') sceneCounts.image_ready++;
                if (c.video_status === 'ready') sceneCounts.video_ready++;
            }
            const pageCounts = { total: 0, audio_total: 0, audio_ready: 0, image_ready: 0 };
            try {
                const book = ctx.playerModel.loadBook(bookId);
                const buildId = book && book.manifest && book.manifest.build_id;
                const dir = buildId ? ctx.buildDir(buildId) : null;
                const has = (name) => !!dir && fs.existsSync(path.join(dir, name));
                const wanted = (it) => {
                    if (scope === 'current_scene' || scope === 'scene') return chapter_id === PAGES_CHAPTER && it.page_id === scene_id;
                    if ((scope === 'current_chapter' || scope === 'chapter') && chapter_id) return it.chapter_id === chapter_id;
                    return true;
                };
                for (const it of (book && typeof bookProjections.collectPlaybackOrder === 'function') ? bookProjections.collectPlaybackOrder(book) : []) {
                    if (it.kind !== 'page' || !wanted(it)) continue;
                    pageCounts.total++;
                    const found = bookProjections.findPage(book, it.page_id);
                    if (found && found.page && found.page.audio) {
                        pageCounts.audio_total++;
                        if (has(naming.sceneAudioName(bookId, PAGES_CHAPTER, it.page_id))) pageCounts.audio_ready++;
                    }
                    if (has(naming.pageImageName(bookId, it.page_id))) pageCounts.image_ready++;
                }
            } catch (_) { /* no pages counted */ }

            res.json({
                book_id: bookId, scope: scope || 'book', total_chunks: totalChunks,
                audio_ready: audioReady, audio_ready_real: audioReadyReal,
                image_ready: imageReady, video_ready: videoReady,
                has_audio: hasAudio, has_image: hasImage, has_video: hasVideo,
                all_audio_ready: audioReadyReal === filteredIds.length && filteredIds.length > 0,
                all_image_ready: imageReady === filteredIds.length && filteredIds.length > 0,
                all_video_ready: videoReady === filteredIds.length && filteredIds.length > 0,
                has_assets: audioReady > 0 || imageReady > 0 || videoReady > 0,
                scope_total: filteredIds.length,
                scope_audio_ready: audioReady, scope_audio_ready_real: audioReadyReal,
                scope_image_ready: imageReady, scope_video_ready: videoReady,
                scope_all_audio_ready: audioReadyReal === filteredIds.length && filteredIds.length > 0,
                scope_all_image_ready: imageReady === filteredIds.length && filteredIds.length > 0,
                scope_all_video_ready: videoReady === filteredIds.length && filteredIds.length > 0,
                scope_iu_total: scopeIuTotal, scope_iu_ready: scopeIuReady,
                // VBook 5: scenes and pages apart (pages from the files on disk)
                scenes: sceneCounts, pages: pageCounts,
                audio_error: audioError, image_error: imageError, video_error: videoError,
            });
        } catch (err) {
            console.error('[ASSETS-STATE] Error:', err.message);
            res.status(500).json({ error: err.message });
        }
    });
};
