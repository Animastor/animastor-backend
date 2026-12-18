// ======================================================
// PLAYER ROUTES — PLAYBACK QUEUE + ASSETS STATE
// ======================================================
//   GET /api/v1/book/:bookId/playback-queue — THE source of the player queue
//   GET /api/v1/book/:bookId/assets-state   — readiness counters (Generator)
//
// 0.3.0 (VBook 5 step 4c, решения 20–22): both answer from the ONE host
// readiness function (deps.readiness) — ready ⇔ accepted by orchestration +
// hash of the current content + file on disk. No Redis chunk is read (the
// chunk records are gone).
// 0.4.0 (решение 21, поправка 10.12; решение 23): «готово» и «можно показать»
// — разные вещи. `playable` (readiness) is unchanged — the navigator and the
// generator gates read it. `mode` says how the player SHOWS the element:
// ready → as before; preview → draft mode (silence on a client timer,
// subtitles / frames by the storyboard; a page — its text over the curtains);
// none → skipped. No placeholder files and no `placeholder` state any more.
//
// Queue item (one per entry of the book playback order):
//   state     { audio, image, video } — ready|stale|pending|missing|none
//   playable  решение 20/21: a scene plays ⇔ its audio is ready; a page plays
//             with its ready audio, else holds hold_seconds / 5 s when its
//             picture is ready (the navigator shows the rest «не сгенерировано»)
//   duration_sec  exact length of the ready audio / the hold of a page; null
//             when the item is not playable
//   mode      ready (= playable) | preview | none
//             scene: preview ⇔ not ready and the text estimate > 0 (the SAME
//             readiness.estimate that times the storyboard units — one number);
//             page: preview ⇔ not ready and page.text is not empty
//   preview_duration_sec  the draft length (null unless mode = preview);
//             scene — the text estimate; page — max(reading estimate of its
//             text, hold_seconds / PAGE_HOLD_SECONDS)
//   preview_text  a page in preview: page.text (the text of its picture);
//             scenes carry no text — subtitles come from /storyboard
//   media URLs carry ?v=<content version> — clients cache by URL, not build_id.

module.exports = function(app, ctx, deps) {
    const { getBookWindowStatus, bookProjections } = deps;
    const pageHoldDefault = Number(deps.pageHoldSeconds) > 0 ? Number(deps.pageHoldSeconds) : 5;
    const enc = encodeURIComponent;
    const round3 = (x) => Math.round(Number(x) * 1000) / 1000;

    async function requireView(bookId, res) {
        const view = await ctx.readinessOf(bookId);
        if (!view) {
            res.status(404).json({ error: 'Book not found' });
            return null;
        }
        return view;
    }

    async function buildItems(bookId, view) {
        const media = (ch, sc, kind) => `/api/v1/scene/${enc(bookId)}/${enc(ch)}/${enc(sc)}/${kind}`;
        const order = bookProjections.collectPlaybackOrder(view.loaded);
        // 0.5.2: the timings of a scene are a part of its storyboard version — a manual
        // PUT /timings (or a new acceptance) gives a new storyboard URL, so the players
        // re-read it (host port iuRepo.getSceneTimingTokens; absent → as before)
        let timingTokens = null;
        if (ctx.iuRepo && typeof ctx.iuRepo.getSceneTimingTokens === 'function') {
            try {
                const buildId = view.build_id || ctx.getEffectiveBuildId(bookId, undefined, ctx.log);
                timingTokens = await ctx.iuRepo.getSceneTimingTokens(buildId, bookId);
            } catch (err) {
                ctx.log(`[PLAYBACK QUEUE] timings tokens unreadable for ${bookId}: ${err.message}`);
            }
        }
        const items = [];
        for (let i = 0; i < order.length; i++) {
            const it = order[i];
            const ch = it.gen_chapter_id;
            const sc = it.gen_scene_id;
            const st = await view.item(ch, sc);
            const state = { audio: st.audio.state, image: st.image.state, video: st.video.state };
            const audioReady = st.audio.state === 'ready';
            const base = {
                index: i,
                kind: it.kind,
                label: it.label,
                chapter_id: it.chapter_id,
                gen_chapter_id: ch,
                gen_scene_id: sc,
                state,
                audio: audioReady ? { url: ctx.withVersion(media(ch, sc, 'audio'), st.audio.version), version: st.audio.version } : null,
            };
            if (it.kind === 'page') {
                const found = bookProjections.findPage(view.loaded, it.page_id);
                const page = found ? found.page : {};
                const imageReady = st.image.state === 'ready';
                const hold = Number(page.hold_seconds) > 0 ? Number(page.hold_seconds) : pageHoldDefault;
                const playable = audioReady || imageReady;
                const duration = audioReady ? await view.duration(ch, sc) : hold;
                const text = typeof page.text === 'string' ? page.text.trim() : '';
                let mode = 'none';
                let previewSec = null;
                if (playable) mode = 'ready';
                else if (text) {
                    mode = 'preview';
                    previewSec = round3(Math.max(await view.estimate(ch, sc), hold));
                }
                items.push({
                    ...base,
                    page_id: it.page_id,
                    page_kind: it.page_kind,
                    has_audio: !!page.audio,
                    image: imageReady ? ctx.withVersion(media(ch, sc, 'image'), st.image.version) : null,
                    hold_seconds: hold,
                    playable,
                    duration_sec: playable ? (duration > 0 ? duration : hold) : null,
                    mode,
                    preview_duration_sec: previewSec,
                    preview_text: mode === 'preview' ? text : null,
                });
            } else {
                const videoReady = st.video.state === 'ready';
                const tTok = timingTokens && timingTokens.get(`${ch}/${sc}`);
                const sbVersion = `${st.audio.version || '0'}.${st.image.version || '0'}${tTok ? `.t${tTok}` : ''}`;
                let mode = audioReady ? 'ready' : 'none';
                let previewSec = null;
                if (!audioReady) {
                    const est = await view.estimate(ch, sc);
                    if (est > 0) { mode = 'preview'; previewSec = round3(est); }
                }
                items.push({
                    ...base,
                    scene_id: it.scene_id,
                    playable: audioReady,
                    duration_sec: audioReady ? await view.duration(ch, sc) : null,
                    mode,
                    preview_duration_sec: previewSec,
                    storyboard: ctx.withVersion(media(ch, sc, 'storyboard'), sbVersion),
                    video: videoReady ? { url: ctx.withVersion(media(ch, sc, 'video'), st.video.version), version: st.video.version } : null,
                });
            }
        }
        return items;
    }

    app.get('/api/v1/book/:bookId/playback-queue', async (req, res) => {
        try {
            const { bookId } = req.params;
            const view = await requireView(bookId, res);
            if (!view) return undefined;
            const items = await buildItems(bookId, view);
            const cover = items.find((x) => x.kind === 'page' && x.page_kind === 'cover');
            const windowStatus = getBookWindowStatus ? await getBookWindowStatus(bookId) : {};
            return res.json({
                book_id: bookId,
                build_id: view.build_id || null,
                total: items.length,
                playable: items.filter((x) => x.playable).length,
                preview: items.filter((x) => x.mode === 'preview').length,
                items,
                background: { image: cover && cover.image ? cover.image : null },
                ...windowStatus,
            });
        } catch (err) {
            console.error('[PLAYBACK-QUEUE] Error:', err.message);
            return res.status(500).json({ error: err.message });
        }
    });

    // ── ASSETS STATE (readiness counters — shared with Generator gating) ──
    // scope: book (default) | chapter|current_chapter (+chapter_id) |
    // scene|current_scene (+chapter_id, scene_id; a page: chapter_id '_pages').
    // A chapter scope holds the pages whose owner chapter it is.
    app.get('/api/v1/book/:bookId/assets-state', async (req, res) => {
        try {
            const { bookId } = req.params;
            const { scope, chapter_id, scene_id } = req.query;
            const view = await requireView(bookId, res);
            if (!view) return undefined;
            const order = bookProjections.collectPlaybackOrder(view.loaded);
            const wanted = (it) => {
                if ((scope === 'current_scene' || scope === 'scene') && chapter_id && scene_id) {
                    return it.gen_chapter_id === chapter_id && it.gen_scene_id === scene_id;
                }
                if ((scope === 'current_chapter' || scope === 'chapter') && chapter_id) return it.chapter_id === chapter_id;
                return true;
            };
            const layers = ['audio', 'image', 'video'];
            const zero = () => ({ ready: 0, stale: 0, pending: 0, missing: 0, none: 0 });
            const byState = { audio: zero(), image: zero(), video: zero() };
            const scenes = { total: 0, audio_ready: 0, image_ready: 0, video_ready: 0 };
            const pages = { total: 0, audio_total: 0, audio_ready: 0, image_ready: 0 };
            let total = 0, iuTotal = 0, iuReady = 0;
            for (const it of order) {
                if (!wanted(it)) continue;
                total++;
                const st = await view.item(it.gen_chapter_id, it.gen_scene_id);
                for (const l of layers) byState[l][st[l].state] = (byState[l][st[l].state] || 0) + 1;
                if (it.kind === 'page') {
                    pages.total++;
                    if (st.audio.state !== 'none') pages.audio_total++;
                    if (st.audio.state === 'ready') pages.audio_ready++;
                    if (st.image.state === 'ready') pages.image_ready++;
                } else {
                    scenes.total++;
                    if (st.audio.state === 'ready') scenes.audio_ready++;
                    if (st.image.state === 'ready') scenes.image_ready++;
                    if (st.video.state === 'ready') scenes.video_ready++;
                    for (const u of Object.values(st.image.units || {})) {
                        iuTotal++;
                        if (u.state === 'ready') iuReady++;
                    }
                }
            }
            const need = (l) => total - byState[l].none;
            const all = (l) => need(l) > 0 && byState[l].ready === need(l);
            res.json({
                book_id: bookId, scope: scope || 'book',
                total,
                audio_ready: byState.audio.ready, image_ready: byState.image.ready, video_ready: byState.video.ready,
                has_audio: byState.audio.ready > 0, has_image: byState.image.ready > 0, has_video: byState.video.ready > 0,
                all_audio_ready: all('audio'), all_image_ready: all('image'), all_video_ready: all('video'),
                has_assets: byState.audio.ready + byState.image.ready + byState.video.ready > 0,
                scope_total: total,
                scope_audio_ready: byState.audio.ready, scope_image_ready: byState.image.ready, scope_video_ready: byState.video.ready,
                scope_all_audio_ready: all('audio'), scope_all_image_ready: all('image'), scope_all_video_ready: all('video'),
                scope_iu_total: iuTotal, scope_iu_ready: iuReady,
                states: byState,
                scenes, pages,
            });
        } catch (err) {
            console.error('[ASSETS-STATE] Error:', err.message);
            res.status(500).json({ error: err.message });
        }
    });
};
