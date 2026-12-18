// ======================================================
// orchestration-v2/audio-ports — host ports of the gen core for AUDIO (ADR §5)
// ======================================================
// Every port CALLS existing category-B code; no workflow / naming / merge
// logic is copied here:
//   planUnits     ← vbook-runtime collectPlaybackOrder (scenes + pages, gen-targets) + audio/segments.buildSegments
//                   + audio/generation.buildMergedDialogueWorkflow / buildSegmentWorkflow;
//                   every voice the scope needs has a locked reference, or the command makes
//                   one first (AUTO_VOICE_REFERENCE.md: auto voice_reference units; the scenes
//                   of that voice follow in the core's voice stage, ctx.afterVoice)
//   inputFiles    ← the voice references of the chunk (VOICE_REFERENCES.md)
//   buildPayload  ← the workflow snapshot taken by planUnits (input.workflow_json)
//   artifactPath  ← @animastor/generation artifactNaming + audio/helpers.getOutputPath
//   runLocal      ← audio/generation.trimPaddedSceneAudio + audio/pipeline.buildSceneAudio;
//                   1.3.0: measures every chunk before the merge (audio/ffmpeg.probeDuration,
//                   the last one also after the tail-only trim — as trackChunkDurations) and
//                   returns the records as meta
//   onArtifactPlaced ← audio/placeholder-marker.clearPlaceholderMarker; 1.3.0 (ADR §13 п.11 п.7):
//                   audio_merge recalculates the IU timings of the scene IN the acceptance
//                   transaction (orchestration-v2/iu-timings — the legacy IU-RECALC formulas)
// The unit grammar mirrors the legacy path exactly: a pure-dialogue scene is
// ONE merged chunk (0001); otherwise one chunk per segment, NNNN = segment
// order (1-based, padded to 4).

'use strict';

/** units of a scene payload: the injected facade's collectSceneUnits, else vbook-runtime's (same function) */
function collectUnits(book) {
    return typeof book.collectSceneUnits === 'function' ? book.collectSceneUnits : require('@animastor/vbook-runtime').collectSceneUnits;
}

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { VoiceReferenceError, AUTO_SERIES_PER_DAY } = require('../audio/voice-references');
// VBook 5 §6.1: pages are generated too — chapter '_pages', scene_id = page_id
const genTargets = require('./gen-targets');

function deps(overrides = {}) {
    return {
        // the book facade is INJECTED by the composition root (Phase 7 raw-book consumer guard)
        book: overrides.book || (() => { throw new Error('audio-ports: deps.book (loadBook/collectScenes) is required'); })(),
        segments: overrides.segments || require('../audio/segments'),
        generation: overrides.generation || require('../audio/generation'),
        pipeline: overrides.pipeline || require('../audio/pipeline'),
        helpers: overrides.helpers || require('../audio/helpers'),
        marker: overrides.marker || require('../audio/placeholder-marker'),
        ffmpeg: overrides.ffmpeg || require('../audio/ffmpeg'),
        // duration of the merged scene file — music-metadata, as the legacy IU-RECALC
        probeMerged: overrides.probeMerged || (async (p) => {
            try { return Number((await require('music-metadata').parseFile(p)).format.duration) || 0; } catch (_) { return 0; }
        }),
        iuTimings: overrides.iuTimings || require('./iu-timings'),
        tailOnly: overrides.tailOnly !== undefined ? overrides.tailOnly : !!process.env.AUDIO_CLEANUP_TAIL_ONLY,
        artifactNaming: overrides.artifactNaming || require('@animastor/generation').artifactNaming,
        // VOICE_REFERENCES.md: locked voice references → worker input files
        voiceRefs: overrides.voiceRefs || null,
        // AUTO_VOICE_REFERENCE.md: the VoiceDesign workflow of an auto candidate
        provider: overrides.provider || require('@animastor/generation').comfyuiProvider,
    };
}

/**
 * gen scope → does a runtime entry (scene or page) fall inside it?
 * A page (chapter '_pages') belongs to the chapter scope of its owner chapter
 * (gen-targets: a chapter title page → its chapter; part title / epigraph →
 * the first chapter of the part; the cover → the book scope only, §6.1).
 */
function inScope(scope, s) {
    if (!scope || scope.level === 'book') return true;
    if (scope.level === 'chapter') {
        if (genTargets.isPageEntry(s)) return !!s.owner_chapter_id && s.owner_chapter_id === scope.chapter_id;
        return s.chapter_id === scope.chapter_id;
    }
    if (scope.level === 'scenes') return Array.isArray(scope.scene_ids) && scope.scene_ids.includes(s.scene_id);
    return s.scene_id === scope.scene_id && (!scope.chapter_id || s.chapter_id === scope.chapter_id);
}

function createAudioPorts(opts = {}) {
    const d = deps(opts.deps);
    const log = opts.log || ((m) => console.log(m));

    /** The units of one scene, exactly as the legacy dispatch would send them. */
    function sceneUnits(loadedBook, sceneData, bookId, buildId, segList = d.segments.buildSegments(sceneData)) {
        const chapterId = sceneData.chapter_id;
        const sceneId = sceneData.scene_id;
        if (!segList.length) return [];
        const units = [];
        const isPureDialogue = segList.every((seg) => seg.segment_type === 'dialogue');
        const merged = isPureDialogue ? d.generation.buildMergedDialogueWorkflow(segList, loadedBook, sceneData, d.voiceRefs) : null;
        if (merged) {
            units.push({ index: 1, workflow: merged.workflow, input_files: merged.input_files, workflow_name: 'merged_dialogue',
                meta: { segment_type: 'dialogue', padded: false, original_text_length: null, unit_id: null } });
        } else {
            segList.forEach((segment, i) => {
                const built = d.generation.buildSegmentWorkflow(segment, sceneData, loadedBook, d.voiceRefs);
                units.push({
                    index: i + 1,
                    workflow: built.workflow,
                    input_files: built.input_files,
                    workflow_name: segment.segment_type === 'dialogue' ? d.generation.WORKFLOW_DIALOGUE : d.generation.WORKFLOW_NARRATION,
                    meta: {
                        segment_type: segment.segment_type,
                        padded: segment.padded === true,
                        original_text_length: segment.original_text_length ?? null,
                        unit_id: segment.unit_id || null,
                        // narration: the units this chunk reads and their characters (segments.assignNarrationUnitIds)
                        ...(Array.isArray(segment.unit_spans) && segment.unit_spans.length ? { unit_spans: segment.unit_spans } : {}),
                    },
                });
            });
        }
        // «ready for the current content» = the exact audio inputs (texts + voices +
        // workflow template) — any change re-renders the scene (ADR §6.1 п.3)
        // the snapshot is kept as a JSON STRING: JSONB would reorder the keys —
        // the worker must receive byte-for-byte the legacy payload
        for (const u of units) u.workflow_json = JSON.stringify(u.workflow);
        const sceneHash = 'audio-v2:' + crypto.createHash('sha256')
            .update(units.map((u) => u.workflow_json).join('\n')).digest('hex').slice(0, 32);
        const expected = units.length;
        return units.map((u) => ({
            chapter_id: chapterId,
            scene_id: sceneId,
            kind: 'audio_chunk',
            unit_key: String(u.index).padStart(4, '0'),
            build_id: buildId,
            scene_hash: sceneHash,
            input: {
                workflow_json: u.workflow_json,
                workflow_name: u.workflow_name,
                scene_type: sceneData.scene_type,
                // the locked voice references this chunk is cloned from (vref_<sha>.wav)
                input_files: u.input_files || [],
                part_meta: { ...u.meta, chunk_index: u.index, expected_chunk_count: expected },
            },
        }));
    }

    /**
     * The audio plan of a scope (AUTO_VOICE_REFERENCE.md, owner's decisions 06.12).
     * Every voice the scope needs is classified (voiceRefs.classifyVoice):
     *   ok     → its scenes are planned now;
     *   auto   → no reference: the command makes one — an auto voice_reference unit
     *            (`auto-<series>-<n>`), or joins the live one (waits: chapter '_voices');
     *            the scenes of the voice are planned by the core's voice stage after the
     *            auto job (ctx.afterVoice);
     *   broken → 409 voice_reference_required {character_ids, reasons} (В6).
     * At creation a voice whose series are used up (AUTO_SERIES_PER_DAY in 24 h for its
     * description) → 409 auto_exhausted (В8). In the voice stage (ctx.afterVoice) no new
     * series starts: the scenes of a voice whose series ended without a pin are skipped
     * (skipped_voice_auto_failed, В2); the next candidate of a series is planned.
     * The whole result is {units, waits, skipped} (core ≥ 2.1.0).
     */
    async function planUnits(bookRef, scope, layer, ctx = {}) {
        if (layer !== 'audio') return [];
        const loadedBook = d.book.loadBook(bookRef.bookId);
        if (!loadedBook) throw Object.assign(new Error(`book ${bookRef.bookId} not found`), { status: 404 });
        const buildId = loadedBook.manifest?.build_id || 'default';
        if (!d.voiceRefs) throw new Error('audio-ports: deps.voiceRefs is required (voice references)');
        const after = ctx && typeof ctx.afterVoice === 'string' ? ctx.afterVoice : null;
        const scenes = [];
        const needed = new Set();
        // scenes AND pages, in playback order (VBook 5 §6.1)
        for (const s of genTargets.genEntries(d.book, loadedBook)) {
            if (!s.chapter_id || !s.scene_id || !inScope(scope, s)) continue;
            const segList = d.segments.buildSegments(s);
            if (!segList.length) continue;                       // a page without audio, a scene without text
            const voices = d.generation.requiredVoiceIds(segList, s, loadedBook);
            if (after && !voices.includes(after)) continue;      // the voice stage: only the scenes of that voice
            for (const id of voices) needed.add(id);
            scenes.push({ s, segList, voices });
        }
        if (!ctx || !ctx.db) {
            // no transaction to read the series from (core < 2.1.0 or a direct call): the 409 of before
            d.voiceRefs.requireReferences(loadedBook, [...needed]);
            const out = [];
            for (const { s, segList } of scenes) out.push(...sceneUnits(loadedBook, s, bookRef.bookId, buildId, segList));
            return out;
        }

        // voice id → ok | broken | wait (live auto job) | plan (an auto candidate) | failed (series over)
        const state = new Map();
        const broken = {};
        const exhausted = {};
        const autoUnits = [];
        const waits = [];
        for (const id of needed) {
            const c = d.voiceRefs.classifyVoice(loadedBook, id);
            if (c.kind === 'ok') { state.set(id, 'ok'); continue; }
            if (c.kind === 'broken') { state.set(id, 'broken'); broken[id] = c.status; continue; }
            const a = await d.voiceRefs.autoState(ctx.db, loadedBook, bookRef.bookId, id);
            let next = null;
            if (a.live) {
                state.set(id, 'wait');
                waits.push({ chapter_id: d.voiceRefs.VOICES_CHAPTER, scene_id: id });
                continue;
            }
            if (a.next) next = a.next;
            else if (!after && a.series_in_window < AUTO_SERIES_PER_DAY) next = { series: a.new_series, n: 1 };
            else if (!after) { state.set(id, 'failed'); exhausted[id] = 'auto_exhausted'; continue; }
            if (after && !a.next) { state.set(id, 'failed'); continue; }
            const u = next && d.voiceRefs.planAutoCandidate(loadedBook, bookRef.bookId, id, next, d.provider);
            if (!u) { state.set(id, 'failed'); continue; }
            autoUnits.push(u);
            state.set(id, 'plan');
        }
        if (!after) {
            if (Object.keys(broken).length) {
                const ids = Object.keys(broken);
                throw new VoiceReferenceError('voice_reference_required', 409,
                    `voice reference unusable for: ${ids.join(', ')}`, { character_ids: ids, reasons: broken });
            }
            if (Object.keys(exhausted).length) {
                const ids = Object.keys(exhausted);
                throw new VoiceReferenceError('auto_exhausted', 409,
                    `automatic voice reference failed ${AUTO_SERIES_PER_DAY} times today for: ${ids.join(', ')} — pin a voice in the hero card or press «Создать заново»`,
                    { character_ids: ids, reasons: exhausted, series_per_day: AUTO_SERIES_PER_DAY });
            }
        }
        const out = { units: [], waits, skipped: [] };
        let waiting = 0;
        for (const { s, segList, voices } of scenes) {
            const st = voices.map((v) => state.get(v));
            if (st.every((x) => x === 'ok')) { out.units.push(...sceneUnits(loadedBook, s, bookRef.bookId, buildId, segList)); continue; }
            if (st.includes('broken')) { out.skipped.push({ chapter_id: s.chapter_id, scene_id: s.scene_id, reason: d.voiceRefs.SKIP_REFERENCE_BROKEN }); continue; }
            if (st.includes('failed')) { out.skipped.push({ chapter_id: s.chapter_id, scene_id: s.scene_id, reason: d.voiceRefs.SKIP_AUTO_FAILED }); continue; }
            waiting += 1;                                         // planned by the voice stage
        }
        out.units.push(...autoUnits);
        const chunks = out.units.length - autoUnits.length;
        log(`[ORCH-V2] planUnits ${bookRef.bookId} scope=${scope.level}${scope.level === 'scenes' ? `[${scope.scene_ids.length}]` : ''}${scope.chapter_id ? '/' + scope.chapter_id : ''}${scope.scene_id ? '/' + scope.scene_id : ''}${after ? ` after voice ${after}` : ''}: ${chunks} audio chunk(s)${autoUnits.length ? `, auto voice ${autoUnits.map((u) => `${u.scene_id}/${u.unit_key}`).join(' ')}` : ''}${waits.length ? `, joins ${waits.map((w) => w.scene_id).join(' ')}` : ''}${waiting ? `, ${waiting} scene(s) wait for a voice` : ''}${out.skipped.length ? `, ${out.skipped.length} skipped` : ''}`);
        return out;
    }

    /**
     * AUTO_VOICE_REFERENCE.md §7 (owner's decision В9) — computed on read, nothing stored:
     * the scenes that use `voiceId` and have READY audio of this build whose scene_hash is
     * not the hash of the current content (another reference, timbre, text …). Such a scene
     * would be voiced again by «missing»; the card offers «Перегенерировать N сцен»
     * (audio, plus video when that scene's video is ready). A scene whose current hash
     * cannot be computed (another voice has no usable reference) is not listed.
     */
    async function staleScenes(db, bookId, voiceId) {
        const loadedBook = d.book.loadBook(bookId);
        if (!loadedBook) throw Object.assign(new Error(`book ${bookId} not found`), { status: 404 });
        const buildId = loadedBook.manifest?.build_id || 'default';
        const rows = (await db.query(
            `SELECT chapter_id, scene_id, asset_type, scene_hash FROM scene_assets
             WHERE book_id = $1 AND build_id = $2 AND status = 'ready' AND asset_type IN ('audio', 'video')`, [bookId, buildId])).rows;
        const key = (c, sc) => `${c}\u0000${sc}`;
        const audio = new Map(rows.filter((r) => r.asset_type === 'audio').map((r) => [key(r.chapter_id, r.scene_id), r.scene_hash]));
        const video = new Set(rows.filter((r) => r.asset_type === 'video').map((r) => key(r.chapter_id, r.scene_id)));
        const scenes = [];
        for (const s of genTargets.genEntries(d.book, loadedBook)) {
            if (!s.chapter_id || !s.scene_id || !audio.has(key(s.chapter_id, s.scene_id))) continue;
            const segList = d.segments.buildSegments(s);
            if (!d.generation.requiredVoiceIds(segList, s, loadedBook).includes(voiceId)) continue;
            let current = null;
            try { const u = sceneUnits(loadedBook, s, bookId, buildId, segList); current = u.length ? u[0].scene_hash : null; } catch (_) { current = null; }
            if (!current || current === audio.get(key(s.chapter_id, s.scene_id))) continue;
            scenes.push({ chapter_id: s.chapter_id, scene_id: s.scene_id, video_ready: video.has(key(s.chapter_id, s.scene_id)) });
        }
        return { book_id: bookId, hero_id: voiceId, count: scenes.length, scenes };
    }

    async function buildPayload(job) {
        if (!job.input || typeof job.input.workflow_json !== 'string') throw Object.assign(new Error('audio job without workflow snapshot'), { error_class: 'deterministic' });
        return JSON.parse(job.input.workflow_json);
    }

    function artifactPath(job) {
        const n = d.artifactNaming;
        if (job.kind === 'audio_chunk') {
            return d.helpers.getOutputPath(job.build_id, n.sceneChunkAudioName(job.book_id, job.chapter_id, job.scene_id, Number(job.unit_key)));
        }
        if (job.kind === 'audio_merge') {
            return d.helpers.getOutputPath(job.build_id, n.sceneAudioName(job.book_id, job.chapter_id, job.scene_id));
        }
        throw Object.assign(new Error(`orchestration v2: kind ${job.kind} not supported yet`), { error_class: 'deterministic' });
    }

    /** audio_merge: the legacy merge on private copies of the accepted chunks. */
    async function runLocal(job) {
        if (job.kind !== 'audio_merge') {
            throw Object.assign(new Error(`runLocal: kind ${job.kind} not supported`), { error_class: 'deterministic' });
        }
        const parts = [...(job.input.parts || [])].sort((a, b) => a.unit_key.localeCompare(b.unit_key));
        if (!parts.length) throw Object.assign(new Error('audio_merge without parts'), { error_class: 'deterministic' });
        const finalPath = artifactPath(job);
        const incoming = path.join(path.dirname(finalPath), '.incoming');
        const work = path.join(incoming, `merge-${job.job_id}.${job.attempt}`);
        fs.mkdirSync(work, { recursive: true });
        try {
            const copies = [];
            for (const p of parts) {
                if (!p.path || !fs.existsSync(p.path)) throw Object.assign(new Error(`chunk ${p.unit_key} missing on disk`), { error_class: 'deterministic' });
                const copy = path.join(work, `${p.unit_key}.mp3`);
                fs.copyFileSync(p.path, copy);
                // padded short text: the legacy result path trims the duplicate before the merge
                if (p.meta && p.meta.padded) await d.generation.trimPaddedSceneAudio(copy, p.meta.original_text_length);
                copies.push(copy);
            }
            // 1.3.0: real chunk durations bound to their unit (the input of the IU timings,
            // same measurement as the legacy trackChunkDurations: raw, + tail-only of the last)
            const records = [];
            for (let i = 0; i < copies.length; i++) {
                const raw = await d.ffmpeg.probeDuration(copies[i]);
                let tail = raw;
                if (d.tailOnly && i === copies.length - 1) {
                    const tmp = copies[i].replace(/\.mp3$/, '.tailonly.mp3');
                    try { await d.ffmpeg.runFFmpegTrim(copies[i], tmp, 0, null, true); tail = await d.ffmpeg.probeDuration(tmp); } catch (_) { tail = raw; }
                    finally { try { fs.unlinkSync(tmp); } catch (_) { /* absent */ } }
                }
                const meta = parts[i].meta || {};
                records.push({ chunk_index: i + 1, unit_id: meta.unit_id || null,
                    ...(Array.isArray(meta.unit_spans) && meta.unit_spans.length ? { unit_spans: meta.unit_spans } : {}),
                    raw_duration_sec: Number(raw) || 0, tail_duration_sec: Number(tail) || 0 });
            }
            const out = path.join(incoming, `${job.job_id}.${job.attempt}.merge.mp3`);
            const built = await d.pipeline.buildSceneAudio(copies, out, job.build_id, true);
            if (!built || !fs.existsSync(out)) throw Object.assign(new Error('audio merge produced no output'), { error_class: 'transient' });
            return { path: out, meta: { chunk_records: records, tail_only: !!d.tailOnly } };
        } finally {
            try { fs.rmSync(work, { recursive: true, force: true }); } catch (_) { /* best effort */ }
        }
    }

    /**
     * Inside the acceptance tx after the rename: the scene file is real audio now.
     * 1.3.0 (ADR §13 п.11 п.7): the IU timings of the scene follow this audio — in the SAME
     * transaction (ctx.db), so a video stage planned right after sees them, and a rolled
     * back acceptance leaves the old ones.
     */
    async function onArtifactPlaced(job, finalPath, ctx = {}) {
        if (job.kind !== 'audio_merge') return;
        if (d.marker.clearPlaceholderMarker(finalPath)) log(`[ORCH-V2] placeholder marker cleared: ${path.basename(finalPath)}`);
        // VBook 5: a page has no image units — nothing reads IU timings of a page (§6.2)
        if (job.chapter_id === genTargets.PAGES_CHAPTER) return;
        if (!ctx || !ctx.db) { log(`[ORCH-V2] IU timings of ${job.chapter_id}/${job.scene_id} not recalculated (core without acceptance db)`); return; }
        const loadedBook = d.book.loadBook(job.book_id);
        const sceneData = loadedBook && d.book.collectScenes(loadedBook).find((s) => s.chapter_id === job.chapter_id && s.scene_id === job.scene_id);
        if (!sceneData) { log(`[ORCH-V2] IU timings: scene ${job.chapter_id}/${job.scene_id} not in the book — skipped`); return; }
        const units = collectUnits(d.book)(sceneData.payload || sceneData.scene)
            .map((u) => ({ unit_id: String(u.id), text: u.text || '', text_length: (u.text || '').length }));
        if (!units.length) return;
        const realSec = Number(await d.probeMerged(finalPath)) || 0;
        let records = ctx.meta && Array.isArray(ctx.meta.chunk_records) ? ctx.meta.chunk_records : null;
        // a chunk that could not be measured (0 s) would zero its unit → no per-unit data at all
        if (records && records.some((r) => !(r.raw_duration_sec > 0))) records = null;
        const rows = d.iuTimings.computeUnitTimings(units, realSec, records);
        const n = await d.iuTimings.writeUnitTimings(ctx.db, {
            buildId: job.build_id, bookId: job.book_id, chapterId: job.chapter_id, sceneId: job.scene_id,
            sceneAudioFile: d.artifactNaming.sceneAudioName(job.book_id, job.chapter_id, job.scene_id),
        }, rows, units);
        log(`[ORCH-V2] IU timings ${job.chapter_id}/${job.scene_id}: ${n} unit(s), ${rows[0] ? rows[0].mode : '-'}, scene ${realSec.toFixed(3)}s — ${rows.map((r) => `${r.unit_id}=${r.end_ms - r.start_ms}ms`).join(', ')}`);
    }

    /** audio_chunk: the voice references of the chunk (absolute paths, sha256 checked by the worker) */
    function inputFiles(job) {
        if (job.kind !== 'audio_chunk') return [];
        return (job.input && Array.isArray(job.input.input_files)) ? job.input.input_files : [];
    }

    /**
     * Core 2.1.1 port scopeScenes: the scenes of a scope that need audio (they have
     * segments). Read by the sweeper when an audio command finishes — a scene with no
     * audio job, no skip and no ready audio becomes skipped_voice_wait_lost (safety net).
     */
    function scopeScenes(bookRef, scope, layer) {
        if (layer !== 'audio') return [];
        const loadedBook = d.book.loadBook(bookRef.bookId);
        if (!loadedBook) return [];
        const out = [];
        for (const s of genTargets.genEntries(d.book, loadedBook)) {
            if (!s.chapter_id || !s.scene_id || !inScope(scope, s)) continue;
            if (d.segments.buildSegments(s).length) out.push({ chapter_id: s.chapter_id, scene_id: s.scene_id });
        }
        return out;
    }

    return { planUnits, buildPayload, artifactPath, runLocal, onArtifactPlaced, inputFiles, staleScenes, scopeScenes, _sceneUnits: sceneUnits };
}

module.exports = { createAudioPorts, inScope };
