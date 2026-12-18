// ======================================================
// PLAYER ROUTES — SCENE DATA (status / storyboard / timings / waveform)
// ======================================================
// 0.3.0 (VBook 5 step 4c, решения 20 и 22):
//   - readiness comes from the ONE host function (deps.readiness): ready ⇔
//     accepted by orchestration + hash of the current content + file on disk;
//   - units, their text and their order come from the book JSON ONLY; PG
//     image_units gives nothing but the timings of a unit_id (derived data);
//     a PG row whose unit is not in the JSON is ignored;
//   - GET never writes (the storyboard / timings self-heal upserts are gone —
//     image_units are written by the audio acceptance and by PUT /timings);
//   - durations: ready audio → its exact length (readiness), otherwise the
//     text estimate — the editor timeline and the player's draft mode
//     (0.4.0, решение 21 поправка: the same number as the queue's
//     preview_duration_sec).
// Ports: computeVideoStartMs and computeWaveform arrive via playerPorts.

const fs = require('fs');

module.exports = function(app, ctx, deps) {
    const { bookProjections } = deps;

    /** JSON units of an element in order: [{unit_id, text}] ([] for a page / unknown scene). */
    function jsonUnits(book, chapterId, sceneId) {
        if (!book) return [];
        const sceneData = bookProjections.findSceneRuntimeData(book, chapterId, sceneId);
        if (!sceneData || !sceneData.payload) return [];
        const seen = new Set();
        const out = [];
        for (const u of bookProjections.collectSceneUnits(sceneData.payload) || []) {
            if (!u || u.id == null) continue;
            const id = String(u.id);
            if (seen.has(id)) continue;
            seen.add(id);
            out.push({ unit_id: id, text: u.text == null ? '' : String(u.text) });
        }
        return out;
    }

    /** PG timings by unit_id (only rows of units the JSON has; end > start). */
    async function pgTimings(buildId, bookId, chapterId, sceneId, wanted) {
        const map = new Map();
        try {
            const rows = await ctx.iuRepo.getImageUnitsForScene(buildId, bookId, chapterId, sceneId);
            for (const r of rows || []) {
                const id = String(r.unit_id);
                if (!wanted.has(id)) continue;
                const s = r.start_ms == null ? null : Number(r.start_ms);
                const e = r.end_ms == null ? null : Number(r.end_ms);
                if (s != null && e != null && e > s) map.set(id, { start_ms: s, end_ms: e });
            }
        } catch (err) {
            ctx.log(`[SCENE DATA] PG timings unreadable for ${bookId}/${chapterId}/${sceneId}: ${err.message}`);
        }
        return map;
    }

    /** Duration of the element: ready audio, else the text estimate. */
    async function durationOf(view, chapterId, sceneId) {
        if (!view) return { sec: 0, source: 'none', audio: null };
        const audio = await view.get(chapterId, sceneId, 'audio');
        if (audio.state === 'ready') {
            const sec = await view.duration(chapterId, sceneId);
            if (sec > 0) return { sec, source: 'audio', audio };
        }
        return { sec: await view.estimate(chapterId, sceneId), source: 'estimate', audio };
    }

    /** Cursor timings from text proportions (not persisted). */
    function proportional(units, sceneSec) {
        const total = units.reduce((s, u) => s + u.text.length, 0);
        const sceneMs = Math.round(sceneSec * 1000);
        let cursor = 0;
        return units.map((u) => {
            const prop = total > 0 ? u.text.length / total : 1 / Math.max(1, units.length);
            const est = sceneSec > 0 ? parseFloat((sceneSec * prop).toFixed(3)) : 0;
            const dur = Math.max(200, Math.round((est || 1) * 1000));
            const start = cursor;
            let end = cursor + dur;
            if (sceneMs > 0 && end > sceneMs) end = sceneMs;
            cursor = end;
            return { text_proportion: prop, estimated_duration_sec: est, start_ms: start, end_ms: end };
        });
    }

    /**
     * THE unit timings of a scene — one rule for the editor (GET /timings) and the
     * player (GET /storyboard), 19.12.2026: ready audio and a PG row with end > start
     * for EVERY unit → those rows (end clamped to the audio); otherwise the text
     * proportions of the scene duration (mode 'proportional'). Before, /storyboard took
     * PG rows even when some units had none and returned start_ms = null for them —
     * the player then jumped to the last such unit (sc-42f603b3, units 2 and 3).
     * @returns {{dur, est, mode:'measured'|'proportional', rows:Array<{start_ms:number,end_ms:number}>}}
     */
    async function sceneTimings(view, buildId, bookId, chapterId, sceneId, units) {
        const dur = await durationOf(view, chapterId, sceneId);
        const sceneMs = Math.round(dur.sec * 1000);
        const timed = dur.source === 'audio' && units.length
            ? await pgTimings(buildId, bookId, chapterId, sceneId, new Set(units.map((u) => u.unit_id)))
            : new Map();
        const est = proportional(units, dur.sec);
        const measured = units.length > 0 && units.every((u) => timed.has(u.unit_id));
        const rows = units.map((u, i) => {
            const t = measured ? timed.get(u.unit_id) : est[i];
            const end = sceneMs > 0 ? Math.min(t.end_ms, sceneMs) : t.end_ms;
            return { start_ms: Math.min(t.start_ms, end), end_ms: end };
        });
        return { dur, est, mode: measured ? 'measured' : 'proportional', rows };
    }

    // ── Scene status (editor; the player builds its queue from /playback-queue) ──
    app.get('/api/v1/scene/:bookId/:chapterId/:sceneId/status', async (req, res) => {
        try {
            const { bookId, chapterId, sceneId } = req.params;
            const buildId = ctx.getEffectiveBuildId(bookId, req.query.build_id, ctx.log);
            const view = await ctx.readinessOf(bookId);
            const none = { state: 'none', version: null };
            const st = view ? await view.item(chapterId, sceneId) : { audio: none, image: none, video: none };
            let sceneType = 'narration';
            try {
                const b = view ? view.loaded : ctx.playerModel.loadBook(bookId);
                const sd = b ? bookProjections.findSceneRuntimeData(b, chapterId, sceneId) : null;
                if (sd) sceneType = sd.scene_type || (sd.payload && (sd.payload.type || sd.payload.scene_type)) || 'narration';
            } catch (_) { /* default */ }
            res.json({
                book_id: bookId, chapter_id: chapterId, scene_id: sceneId,
                build_id: buildId, scene_type: sceneType,
                audio_ready: st.audio.state === 'ready',
                image_ready: st.image.state === 'ready',
                video_ready: st.video.state === 'ready',
                state: { audio: st.audio.state, image: st.image.state, video: st.video.state },
                version: { audio: st.audio.version || null, image: st.image.version || null, video: st.video.version || null },
            });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    // ── Scene storyboard (JSON units + PG timings, read only) ────────────
    app.get('/api/v1/scene/:bookId/:chapterId/:sceneId/storyboard', async (req, res) => {
        try {
            const { bookId, chapterId, sceneId } = req.params;
            const buildId = ctx.getEffectiveBuildId(bookId, req.query.build_id, ctx.log);
            const view = await ctx.readinessOf(bookId);
            const book = view ? view.loaded : ctx.playerModel.loadBook(bookId);
            const units = jsonUnits(book, chapterId, sceneId);
            const { dur, est, mode, rows } = await sceneTimings(view, buildId, bookId, chapterId, sceneId, units);
            const image = view ? await view.get(chapterId, sceneId, 'image') : { state: 'none', units: {} };
            const enc = encodeURIComponent;
            const ius = units.map((u, i) => {
                const start = rows[i].start_ms;
                const end = rows[i].end_ms;
                const real = end - start;
                const img = (image.units && image.units[u.unit_id]) || { state: 'pending', version: null };
                return {
                    unit_id: u.unit_id, scene_id: sceneId, text: u.text,
                    text_proportion: est[i].text_proportion,
                    estimated_duration_sec: est[i].estimated_duration_sec,
                    start_ms: start, end_ms: end,
                    duration_ms: real > 0 ? real : (est[i].estimated_duration_sec > 0 ? Math.round(est[i].estimated_duration_sec * 1000) : 2000),
                    image: {
                        url: ctx.withVersion(`/api/v1/iu-image/${enc(bookId)}/${enc(chapterId)}/${enc(sceneId)}/${enc(u.unit_id)}`, img.version),
                        state: img.state,
                    },
                };
            });
            try {
                await ctx.playerPorts.computeVideoStartMs(ius, buildId, bookId, chapterId, sceneId, ctx.outputRoot);
            } catch (tlErr) {
                console.warn(`[SCENE STORYBOARD] video_start_ms failed for ${bookId}/${chapterId}/${sceneId}: ${tlErr.message}`);
            }
            res.json({
                book_id: bookId, chapter_id: chapterId, scene_id: sceneId, build_id: buildId,
                duration_sec: dur.sec > 0 ? Math.round(dur.sec * 1000) / 1000 : null,
                duration_source: dur.source,
                timing_mode: mode,
                ius,
            });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    // ── Scene waveform (ffmpeg peaks via injected port) ──────────────────
    app.get('/api/v1/scene/:bookId/:chapterId/:sceneId/waveform', async (req, res) => {
        try {
            const { bookId, chapterId, sceneId } = req.params;
            const buildId = ctx.getEffectiveBuildId(bookId, req.query.build_id, ctx.log);
            const audioPath = ctx.sceneAudioPath(buildId, bookId, chapterId, sceneId);
            if (!fs.existsSync(audioPath)) return res.status(404).json({ error: 'audio not ready' });
            const peaks = await ctx.playerPorts.computeWaveform(audioPath);
            const view = await ctx.readinessOf(bookId);
            const duration = view ? await view.duration(chapterId, sceneId) : 0;
            res.json({ peaks, duration_sec: Math.round(duration * 1000) / 1000, peak_count: peaks.length });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    // ── Scene timings (GET read only + PUT) ──────────────────────────────
    app.get('/api/v1/scene/:bookId/:chapterId/:sceneId/timings', async (req, res) => {
        try {
            const { bookId, chapterId, sceneId } = req.params;
            const buildId = ctx.getEffectiveBuildId(bookId, req.query.build_id, ctx.log);
            const view = await ctx.readinessOf(bookId);
            const book = view ? view.loaded : ctx.playerModel.loadBook(bookId);
            const units = jsonUnits(book, chapterId, sceneId);
            if (units.length === 0) return res.json({ units: [], total_duration_ms: 0 });
            const { dur, est, mode, rows } = await sceneTimings(view, buildId, bookId, chapterId, sceneId, units);
            const out = units.map((u, i) => ({
                unit_id: u.unit_id, scene_order: i, start_ms: rows[i].start_ms, end_ms: rows[i].end_ms,
                estimated_duration_sec: est[i].estimated_duration_sec, text_proportion: est[i].text_proportion,
            }));
            const totalMs = out.reduce((s, u) => s + (u.end_ms - u.start_ms), 0);
            res.json({ units: out, total_duration_ms: totalMs, duration_source: dur.source, timing_mode: mode });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    // Shortest unit a manual edit may leave (= the shortest proportional unit).
    const MIN_UNIT_MS = 200;

    /**
     * Manual unit boundaries (editor waveform), 0.5.2 (19.12.2026). Pure: the input
     * of PUT /timings → { ok, rows } or { ok:false, code, … }.
     *   - the units and their order come from the book JSON; the body must carry
     *     EVERY unit of the scene exactly once (→ every unit is written, the scene
     *     reads as measured);
     *   - gapless: a unit starts where the previous one ends (the first may keep a
     *     lead-in gap); an end past the audio is clamped to the audio end;
     *   - every unit lasts at least MIN_UNIT_MS — otherwise the edit is refused
     *     (400), nothing is written. Before 0.5.2 a boundary dragged onto or past
     *     its neighbour was "healed" into overlapping or 50 ms units.
     */
    function manualTimings(jsonList, bodyUnits, sceneMs) {
        if (!Array.isArray(bodyUnits)) return { ok: false, code: 'units_required', error: 'units array required' };
        const by = new Map();
        for (const u of bodyUnits) {
            const id = u && u.unit_id != null ? String(u.unit_id) : null;
            if (!id || by.has(id)) return { ok: false, code: 'units_mismatch', error: `unit ${id || '(none)'} missing id or repeated` };
            by.set(id, u);
        }
        const want = jsonList.map((u) => u.unit_id);
        const missing = want.filter((id) => !by.has(id));
        const extra = [...by.keys()].filter((id) => !want.includes(id));
        if (missing.length || extra.length) {
            return { ok: false, code: 'units_mismatch', error: 'the body must carry every unit of the scene once', missing, extra };
        }
        const rows = [];
        let cursor = null;
        for (const id of want) {
            const u = by.get(id);
            const s = Number(u.start_ms);
            const e = Number(u.end_ms);
            if (!Number.isFinite(s) || !Number.isFinite(e)) return { ok: false, code: 'invalid_timings', error: 'start_ms / end_ms must be numbers', unit_id: id };
            const start = cursor == null ? Math.max(0, Math.round(s)) : cursor;
            const end = Math.min(Math.round(e), sceneMs);
            if (end - start < MIN_UNIT_MS) {
                return { ok: false, code: 'invalid_timings', error: `unit shorter than ${MIN_UNIT_MS} ms (or past its neighbour)`, unit_id: id, start_ms: start, end_ms: end, min_ms: MIN_UNIT_MS };
            }
            rows.push({ unit_id: id, start_ms: start, end_ms: end });
            cursor = end;
        }
        return { ok: true, rows };
    }

    app.put('/api/v1/scene/:bookId/:chapterId/:sceneId/timings', async (req, res) => {
        try {
            const { bookId, chapterId, sceneId } = req.params;
            const { build_id: rawBuildId, units } = req.body || {};
            const build_id = ctx.getEffectiveBuildId(bookId, rawBuildId, ctx.log);
            if (!units || !Array.isArray(units)) return res.status(400).json({ error: 'units array required', code: 'units_required' });

            const view = await ctx.readinessOf(bookId);
            const book = view ? view.loaded : ctx.playerModel.loadBook(bookId);
            const list = jsonUnits(book, chapterId, sceneId);
            if (!list.length) return res.status(404).json({ error: 'scene has no units', code: 'no_units' });
            const dur = await durationOf(view, chapterId, sceneId);
            // manual boundaries belong to a real audio — the text estimate is never stored
            if (dur.source !== 'audio') return res.status(409).json({ error: 'scene audio is not ready', code: 'audio_not_ready' });
            const result = manualTimings(list, units, Math.round(dur.sec * 1000));
            if (!result.ok) {
                const { ok, ...body } = result;
                return res.status(400).json(body);
            }
            for (const u of result.rows) {
                await ctx.iuRepo.upsertIuTiming(build_id, bookId, chapterId, sceneId, u.unit_id, u.start_ms, u.end_ms);
            }
            res.json({ units: result.rows, recalculated: true, timing_mode: 'measured' });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });
};
