// ======================================================
// orchestration-v2/progress-adapter — gen.progress → the CURRENT front contract
// ======================================================
// The old progress-stream SSE of a v2 book (kept until task H): every NOTIFY →
// {type:'progress', layer, command_id, ready, total}; a command reaching a
// terminal status → {type:'generation_complete'} once. The legacy panel rows
// (GET /progress-panel) were removed 2026-11-28 with the route (ADR §11.3).
//
// aggregate() (2026-11-27, generate API v2, ADR §9 / §11.1) — the NEW format of
// GET /generate/progress and GET /generate/stream: the gen.progress rows as they
// are (command × layer × scene: queued / running / done / failed / cancelled)
// plus per layer ready / total / percent (the same counting as the panel rows)
// and the scope labels. No legacy grammar, no build_id.

'use strict';

const FINISHED_VISIBLE_MS = 10 * 60_000;
const MERGED_LAYERS = new Set(['audio', 'video']);

const COUNTERS = ['queued', 'running', 'done', 'failed', 'cancelled', 'retrying', 'joined_queued', 'joined_running'];
// gen_jobs.chapter_id of voice_reference jobs (audio/voice-references VOICES_CHAPTER): not a scene
const VOICES_CHAPTER = '_voices';
// gen_jobs.chapter_id of image_reference jobs (image/image-references IMAGE_REFS_CHAPTER): not a scene either
const IMAGE_REFS_CHAPTER = '_image_refs';
const NON_SCENE_CHAPTERS = new Set([VOICES_CHAPTER, IMAGE_REFS_CHAPTER]);
// gen_jobs.chapter_id of a page (VBOOK_FORMAT_V5 §6.1)
const runtime = require('@animastor/vbook-runtime');
const { PAGES_CHAPTER } = runtime;
const labels = require('@animastor/vbook-runtime/labels');

/**
 * AUTO_VOICE_REFERENCE.md §8 — «готовим голоса: диктор, Иван…»: the voices whose auto
 * reference an audio command is waiting for (live voice_reference rows of the command).
 * name: the hero's name (null for the narrator — the fronts say «диктор» in their language).
 */
function voicesPreparing(c, bookData) {
    if (c.kind === 'voice_reference') return [];
    const out = [];
    for (const s of c.scenes) {
        if (s.chapter_id !== VOICES_CHAPTER || !((s.queued || 0) + (s.running || 0))) continue;
        if (out.some((v) => v.hero_id === s.scene_id)) continue;
        const hero = bookData && Array.isArray(bookData.heroes) ? bookData.heroes.find((h) => h && h.id === s.scene_id) : null;
        const name = s.scene_id === 'narrator' ? null : (hero && typeof hero.name === 'string' && hero.name.trim() ? hero.name.trim() : s.scene_id);
        out.push({ hero_id: s.scene_id, name, status: s.running ? 'running' : 'queued' });
    }
    return out;
}

/**
 * [{hero_id, look, name, status}] — auto image references a command is making or waiting for
 * (IMAGE_REFERENCES.md §5): the portrait of a look, then its full-length reference.
 */
function imageRefsPreparing(c, bookData) {
    if (c.kind === 'image_reference') return [];
    const out = [];
    for (const s of c.scenes) {
        if (s.chapter_id !== IMAGE_REFS_CHAPTER || !((s.queued || 0) + (s.running || 0))) continue;
        const [heroId, look] = String(s.scene_id).split('.');
        if (out.some((v) => v.hero_id === heroId && v.look === look)) continue;
        const hero = bookData && Array.isArray(bookData.heroes) ? bookData.heroes.find((h) => h && h.id === heroId) : null;
        out.push({ hero_id: heroId, look, name: (hero && typeof hero.name === 'string' && hero.name.trim()) || heroId, status: s.running ? 'running' : 'queued' });
    }
    return out;
}

/**
 * IMAGE_REFERENCES §5.2, §8.1 (Р4 изменено 18.12.2026): what the frames of image commands were
 * planned with, from their jobs (input.asset_meta — the same data the accepted part keeps):
 *   text_heroes — [{hero_id, look, name, reason}] drawn by their text (reference_broken |
 *                 auto_exhausted | auto_failed | clothes_empty), the frame was NOT held;
 *   image_path  — {image_profile: 'passport', reason: 'no_reference_worker'} when the command drew
 *                 by text for want of a node for references; null otherwise.
 * @returns {Promise<Map<string, {text:Array, path:object|null}>>} by command_id
 */
async function imagePlanNotes(db, commandIds, bookData) {
    const out = new Map();
    if (!db || !commandIds.length) return out;
    const rows = (await db.query(
        `SELECT cj.command_id, j.input->'asset_meta'->'text_heroes' AS text, j.input->'asset_meta'->>'reason' AS reason
         FROM gen_command_jobs cj JOIN gen_jobs j ON j.job_id = cj.job_id
         WHERE cj.command_id = ANY($1::uuid[]) AND j.kind = 'iu_image'
           AND (j.input->'asset_meta' ? 'text_heroes' OR j.input->'asset_meta'->>'image_path' = 'text')`, [commandIds])).rows;
    const nameOf = (id) => {
        const h = bookData && Array.isArray(bookData.heroes) ? bookData.heroes.find((x) => x && x.id === id) : null;
        return (h && typeof h.name === 'string' && h.name.trim()) || id;
    };
    for (const r of rows) {
        const o = out.get(r.command_id) || { text: [], path: null };
        if (r.reason && !Array.isArray(r.text)) o.path = { image_profile: 'passport', reason: r.reason };
        for (const t of Array.isArray(r.text) ? r.text : []) {
            if (!t || o.text.some((x) => x.hero_id === t.hero && x.look === t.look)) continue;
            o.text.push({ hero_id: t.hero, look: t.look, name: nameOf(t.hero), reason: t.reason });
        }
        out.set(r.command_id, o);
    }
    return out;
}

/**
 * Labels of a loaded book (VBOOK_FORMAT_V5 §5): the one server helper
 * `labels` in the book language — the chapter label («Глава первая — Утро»)
 * and the label of every playback element by its generation pair
 * (scene: «Сцена N»; page `_pages`/page_id: «Обложка», «Титул: …»).
 * Fronts show these as they are; no «Chapter N» built from indices.
 */
function bookLabels(bookData) {
    const out = { chapter: new Map(), item: new Map() };
    if (!bookData) return out;
    const lang = bookData.book && bookData.book.language;
    try {
        for (const [id, label] of labels.chapterLabels(bookData, lang)) out.chapter.set(id, label);
        for (const it of runtime.collectPlaybackOrder(bookData)) {
            out.item.set(`${it.gen_chapter_id}/${it.gen_scene_id}`, { label: it.label, chapter_id: it.chapter_id });
        }
    } catch (_) { /* a book the runtime cannot walk: no labels */ }
    return out;
}

/** Chapter / scene labels of a command scope. sceneId may be a page id. */
function labelsOf(lab, chapterId, sceneId) {
    const out = { chapter_label: null, scene_label: null };
    if (sceneId) {
        const key = chapterId ? `${chapterId}/${sceneId}` : null;
        let hit = key ? lab.item.get(key) : null;
        if (!hit) hit = lab.item.get(`${PAGES_CHAPTER}/${sceneId}`) || null;
        if (hit) {
            out.scene_label = hit.label || null;
            if (!chapterId || chapterId === PAGES_CHAPTER) chapterId = hit.chapter_id;
        }
    }
    if (chapterId && chapterId !== PAGES_CHAPTER) out.chapter_label = lab.chapter.get(chapterId) || null;
    return out;
}

/** ready / total of one layer of a command (audio / video: + one merge per scene). */
function layerCounts(c, layer) {
    const t = c.by_layer[layer] || {};
    // a reference row ('_voices', '_image_refs') is not a scene: no merge counted for it
    const scenes = c.scenes.filter((s) => s.layer === layer && !NON_SCENE_CHAPTERS.has(s.chapter_id));
    const all = (t.queued || 0) + (t.running || 0) + (t.done || 0) + (t.failed || 0) + (t.cancelled || 0);
    const merges = (c.merges && c.merges[layer]) || 0;
    const total = all + (MERGED_LAYERS.has(layer) ? Math.max(0, scenes.length - merges) : 0);
    const done = c.status === 'done';
    const ready = done ? total : (t.done || 0);
    return { ready, total, percent: done ? 100 : Math.round(ready * 100 / Math.max(1, total)), scenes: scenes.length };
}

/**
 * Scenes and pages of one layer apart (VBOOK_FORMAT_V5 §5, step 4b): «22 audio»
 * of a book with 12 scenes and 10 pages reads as { scenes: 12, pages: 10 }.
 * Step 4c (решение 20): an item is done when its jobs are done (or the command
 * finished) AND the readiness says the layer of the item is ready — progress and
 * the player can never disagree. A job done whose item is not ready (stale after
 * an edit, file missing, placeholder) is not counted and is logged.
 * Without a readiness view (PG / book unavailable) the job counters decide.
 */
async function itemCounts(c, layer, view, log = () => {}) {
    const out = { scenes: { done: 0, total: 0 }, pages: { done: 0, total: 0 } };
    const finished = c.status === 'done';
    for (const s of c.scenes) {
        if (s.layer !== layer || NON_SCENE_CHAPTERS.has(s.chapter_id)) continue;
        const bucket = s.chapter_id === PAGES_CHAPTER ? out.pages : out.scenes;
        bucket.total++;
        const open = (s.queued || 0) + (s.running || 0) + (s.failed || 0) + (s.cancelled || 0) + (s.retrying || 0);
        const jobsDone = finished || (open === 0 && (s.done || 0) > 0);
        if (!jobsDone) continue;
        if (view) {
            let st = null;
            try { st = (await view.get(s.chapter_id, s.scene_id, layer)).state; } catch (_) { st = null; }
            if (st !== 'ready') {
                log(`[ORCH-V2] progress: ${c.command_id} ${layer} ${s.chapter_id}/${s.scene_id} — jobs done, readiness ${st || 'unknown'}: not counted`);
                continue;
            }
        }
        bucket.done++;
    }
    return out;
}

function sceneOf(scope) {
    if (!scope) return { chapter_id: null, scene_id: null };
    if (scope.level === 'scenes') return { chapter_id: null, scene_id: Array.isArray(scope.scene_ids) ? scope.scene_ids[0] || null : null };
    return { chapter_id: scope.chapter_id || null, scene_id: scope.scene_id || null };
}

function createProgressAdapter({ orch, book = null, readiness = null, db = null, log = () => {} }) {
    const announced = new Map();      // command_id → ts (terminal event sent)

    /**
     * ADR §9 aggregate of the book (GET /generate/progress, GET /generate/stream).
     * Active commands plus those finished within the last 10 minutes.
     */
    async function aggregate(bookId) {
        const p = await orch.progress(bookId, { finishedWithinMs: FINISHED_VISIBLE_MS });
        let bookData = null;
        if (p.commands.length && book && typeof book.loadBook === 'function') {
            try { bookData = book.loadBook(bookId); } catch (_) { bookData = null; }
        }
        const pick = (o) => { const x = {}; for (const k of COUNTERS) x[k] = (o && o[k]) || 0; return x; };
        const findChapter = (sceneId) => {
            if (!bookData || !sceneId) return null;
            const ch = (bookData.chapters || []).find((c) => (c.scenes || []).some((s) => s.scene_id === sceneId));
            return ch ? (ch.chapter_id ?? ch.chapter) : null;
        };
        const bookLab = bookLabels(bookData);
        // step 4c: one readiness view of the book for every command of the aggregate
        let view = null;
        const svc = typeof readiness === 'function' ? readiness() : readiness;
        if (p.commands.length && bookData && svc && typeof svc.forBook === 'function') {
            try { view = await svc.forBook(bookId, { loaded: bookData }); } catch (_) { view = null; }
        }
        let notes = new Map();
        const pool = typeof db === 'function' ? db() : db;
        const imageCommands = p.commands.filter((c) => c.kind !== 'image_reference' && (c.layers || []).includes('image')).map((c) => c.command_id);
        try { notes = await imagePlanNotes(pool, imageCommands, bookData); } catch (err) { log(`[ORCH-V2] progress ${bookId}: image notes unavailable (${err.message})`); }
        const commands = await Promise.all(p.commands.map(async (c) => {
            const scope = c.scope || { level: 'book' };
            const at = sceneOf(scope);
            const chapterId = at.chapter_id || findChapter(at.scene_id);
            const lab = labelsOf(bookLab, chapterId, scope.level === 'chapter' ? null : at.scene_id);
            const byLayer = {};
            for (const layer of c.layers) byLayer[layer] = { ...pick(c.by_layer[layer]), ...layerCounts(c, layer), items: await itemCounts(c, layer, view, log) };
            return {
                command_id: c.command_id,
                kind: c.kind,
                status: c.status,
                mode: c.force ? 'all' : 'missing',
                scope,
                layers: c.layers,
                created_at: c.created_at,
                finished_at: c.finished_at,
                error: c.error || null,
                summary: c.summary || null,
                skipped: c.skipped || {},
                labels: { chapter_label: lab.chapter_label, scene_label: lab.scene_label, scene_count: scope.level === 'scenes' ? (scope.scene_ids || []).length : null },
                totals: pick(c.totals),
                by_layer: byLayer,
                scenes: c.scenes.filter((s) => !NON_SCENE_CHAPTERS.has(s.chapter_id))
                    .map((s) => {
                        const it = bookLab.item.get(`${s.chapter_id}/${s.scene_id}`);
                        // label: «Сцена N» / «Титул: Глава первая» — pages are no longer «_pages / pg-…»
                        return { chapter_id: s.chapter_id, scene_id: s.scene_id, layer: s.layer, label: it ? it.label : null, ...pick(s) };
                    }),
                // auto voice references the audio of this command waits for (AUTO_VOICE_REFERENCE.md)
                voices_preparing: voicesPreparing(c, bookData),
                // auto image references its frames wait for (IMAGE_REFERENCES.md §5)
                image_refs_preparing: imageRefsPreparing(c, bookData),
                // Р4 изменено 18.12.2026: heroes drawn by text and why; §8.1: the command drew by text
                image_refs_text: (notes.get(c.command_id) || { text: [] }).text,
                image_path: (notes.get(c.command_id) || { path: null }).path,
            };
        }));
        return {
            book_id: bookId,
            orchestration: 'v2',
            generated_at: new Date().toISOString(),
            active: commands.some((c) => c.status === 'active'),
            totals: pick(p.totals),
            commands,
        };
    }

    /** NOTIFY gen_progress → SSE on the existing progress-stream channel. */
    async function onNotify(evt, publish) {
        if (!evt || !evt.book_id) return;
        const p = await orch.progress(evt.book_id, { finishedWithinMs: FINISHED_VISIBLE_MS });
        for (const c of p.commands) {
            if (evt.command_id && c.command_id !== evt.command_id && c.status === 'active') continue;
            for (const layer of c.layers) {
                const t = c.by_layer[layer] || {};
                const total = (t.queued || 0) + (t.running || 0) + (t.done || 0) + (t.failed || 0) + (t.cancelled || 0);
                await publish(evt.book_id, { type: 'progress', layer, command_id: c.command_id, ready: t.done || 0, total });
            }
            if (c.status !== 'active' && !announced.has(c.command_id)) {
                announced.set(c.command_id, Date.now());
                await publish(evt.book_id, { type: 'generation_complete', command_id: c.command_id, status: c.status });
            }
        }
        if (announced.size > 5000) {
            const cutoff = Date.now() - FINISHED_VISIBLE_MS;
            for (const [k, ts] of announced) if (ts < cutoff) announced.delete(k);
        }
    }

    return { aggregate, onNotify };
}

module.exports = { createProgressAdapter, labelsOf, voicesPreparing, imageRefsPreparing };
