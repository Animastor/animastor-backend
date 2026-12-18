// ======================================================
// orchestration-v2/image-ports — host ports of the gen core for IMAGES (ADR §5, §12 этап 2a)
// ======================================================
// Every port CALLS existing category-B code; no prompt / workflow / naming
// logic is copied here:
//   planUnits     ← vbook-runtime collectPlaybackOrder (scenes + pages, gen-targets) + image/registry.collectSceneUnits
//                   + image/iu-workflow.buildIUWorkflow (the workflow the legacy
//                   dispatch sent, moved out of iu-processor on 2026-11-28)
//   buildPayload  ← the workflow snapshot taken by planUnits (input.workflow_json)
//   artifactPath  ← @animastor/generation artifactNaming.sceneImageName + getOutputPath
//                   ({OUTPUT_DIR}/{build}/{book}_{chapter}_{scene}_{unit_id}.png — the
//                   canonical IU file every reader serves, разведка §2.1)
//   onArtifactPlaced ← drops the derived preview {prefix}_pr{id}.png of the IU (the
//                   backend rebuilds it lazily on the next GET /preview, разведка §2.2);
//                   same invalidation as the legacy result publication
// Unit grammar (one job per image unit of the scene, legacy order units[] then
// dialogue_blocks[].units[]):
//   unit_key        = unit.id (iu-<hex> / legacy iu0001); a page (chapter '_pages',
//                     scene_id = page_id): ONE unit, unit_key 'page' (VBook 5 §6.1)
//   input.part_hash = 'iu-v2:' + sha256(workflow_json)  — prompt + negative + the whole
//                     template (seed, size, steps, LoRA): «готово для текущего контента»
//   scene_hash      = 'image-v2:' + sha256 of the scene's (unit_key:part_hash) list
//   input.scene_parts = that list — the core marks the scene image ready when all are in
// Profile of the book (IMAGE_REFERENCES.md §2, stage 2): `passport` (default) — everything above,
// byte for byte; `reference` — image/reference-frame (Edit-2511 with the look references of the
// heroes). There the plan has the object form {units, waits, skipped}: a frame whose reference is
// not made yet waits for the auto candidates this plan adds (§5), part_hash is over seed 0 (§4.3),
// input.inputs — the pictures, input.asset_meta — profile, mode, seed and references of the frame.
// No side effects: planning writes nothing (legacy saveIUMetadata / iu-registry /
// in-flight markers are not used by v2; the storyboard self-heals image_units).

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const pagesLib = require('@animastor/vbook-runtime/pages');

const { inScope } = require('./audio-ports');
// VBook 5 §6.1: a page has ONE image — unit_key 'page', file {book}__pages_{page_id}_page.png
const genTargets = require('./gen-targets');
const refFrame = require('../image/reference-frame');

const PASSPORT = Object.freeze({ image_profile: 'passport', image_reference_mode: 'quality' });
const SKIP_REFERENCE_FAILED = 'skipped_image_reference_failed';
const SKIP_REFERENCE_BROKEN = 'skipped_image_reference_broken';
// IMAGE_REFERENCES §8.1: a job that needs Edit-2511 goes only to a worker that reported this profile
const REFERENCE_PROFILE = 'image/qwen-image-edit';
// Р4 изменено 18.12.2026: why a hero of a frame is drawn by its text (no 409, the frame is not held)
const TEXT_REASONS = Object.freeze({
    broken: 'reference_broken', exhausted: 'auto_exhausted', failed: 'auto_failed', clothes: 'clothes_empty',
});

/** A unit id that is safe as a file-name component (no separators, no traversal). */
const SAFE_UNIT_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

function deps(overrides = {}) {
    return {
        book: overrides.book || (() => { throw new Error('image-ports: deps.book (loadBook/collectScenes) is required'); })(),
        iuProcessor: overrides.iuProcessor || require('../image/iu-workflow'),
        registry: overrides.registry || require('../image/registry'),
        helpers: overrides.helpers || require('../image/helpers'),
        artifactNaming: overrides.artifactNaming || require('@animastor/generation').artifactNaming,
        // reference profile: the host's image references; (bookId) → {image_profile, image_reference_mode}
        imageRefs: overrides.imageRefs || null,
        imageProfile: overrides.imageProfile || (async () => PASSPORT),
        provider: overrides.provider || require('@animastor/generation').comfyuiProvider,
        // VBOOK_FORMAT_V5 §6.5: how the text of a page is drawn (overlay | model)
        pageTextMode: overrides.pageTextMode || require('../image/page-text-mode'),
    };
}

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

/**
 * IMAGE_REFERENCES §8.1 (owner 18.12.2026): the state «без референса» of an accepted frame — drawn
 * by the text because the book had no node for references. null = not such a frame.
 * Only frames marked image_path 'text' at planning; with a node a `missing` command redraws them
 * (their hash is of the by-text plan), without one it leaves them (the same hash).
 */
function noReferenceOf(part) {
    // only a frame the planner drew by text for want of a node (asset_meta image_path 'text', §8.1);
    // a passport frame of before 18.12.2026 is an ordinary frame: ready / stale by its hash
    return part && part.image_path === 'text' ? (part.reason || 'no_reference_worker') : null;
}

function createImagePorts(opts = {}) {
    const d = deps(opts.deps);
    const log = opts.log || ((m) => console.log(m));

    /** One frame of the reference profile: {workflow_json, workflow_name, frame}; `seed` null → seed 0 (hash form). */
    function referenceFrame(unit, sceneData, loadedBook, profile, asText = null) {
        if (!d.imageRefs) throw new Error('image-ports: deps.imageRefs is required for image_profile=reference');
        const counts = () => refFrame.frameCounts(loadedBook, d.book.collectScenes, d.registry.collectSceneUnits);
        return refFrame.buildReferenceFrame(unit, sceneData, loadedBook, {
            mode: profile.image_reference_mode || 'quality',
            refOf: (hero, look, variant) => d.imageRefs.frameReference(loadedBook, hero, look, variant),
            framesOf: (hero) => counts().get(hero) || 0,
            asText,
        });
    }

    /**
     * The image units of one scene, exactly as the legacy dispatch would send them.
     * `profile` {image_profile, image_reference_mode} of the book; absent → passport.
     * reference: a unit carries `frame` (not stored) with needs / refs; a frame without a usable
     * reference gets a part_hash no picture can have — it is never «ready».
     * textFor(unitKey) → (hero, look) => reason | null: heroes of that frame drawn by their text
     * (Р4 изменено 18.12.2026) — the planner's decision, or (readiness) what the accepted part says.
     */
    function sceneUnits(loadedBook, sceneData, buildId, profile = PASSPORT, textFor = null) {
        const byRefs = !!profile && profile.image_profile === 'reference';
        const chapterId = sceneData.chapter_id;
        const sceneId = sceneData.scene_id;
        const seen = new Set();
        const parts = [];
        // a page: one image unit, the page itself (prompt-builder: page branch); text_mode — how its
        // text is drawn (§6.5): the page's text_rendering, else the profile that draws it, by the book language
        const isPage = genTargets.isPageEntry(sceneData);
        const textMode = isPage
            ? d.pageTextMode.modeOf(sceneData.page, d.pageTextMode.langOf(loadedBook), d.pageTextMode.profileNameFor(byRefs ? profile : PASSPORT))
            : null;
        const units = isPage
            ? [{ ...sceneData.page, id: genTargets.PAGE_IMAGE_UNIT, type: 'page', text_mode: textMode }]
            : d.registry.collectSceneUnits(sceneData.payload);
        for (const unit of units) {
            const id = unit && unit.id != null ? String(unit.id) : '';
            if (!SAFE_UNIT_ID.test(id)) {
                log(`[ORCH-V2] image ${chapterId}/${sceneId}: unit id ${JSON.stringify(id)} skipped (not a safe file name)`);
                continue;
            }
            if (seen.has(id)) continue;                     // same id twice → one file, one job
            seen.add(id);
            // the snapshot is kept as a JSON STRING: JSONB would reorder the keys —
            // the worker must receive byte-for-byte the legacy payload
            const frame = byRefs ? referenceFrame(unit, sceneData, loadedBook, profile, textFor ? textFor(id) : null) : null;
            const workflowJson = JSON.stringify(frame ? frame.workflow : d.iuProcessor.buildIUWorkflow(unit, sceneData, loadedBook).workflow);
            // a page (VBook 5 §6.4, §6.5): model — text / style / image.prompt make its picture stale
            // (text and style also when an edit left the stored prompt as it was); overlay — the
            // BACKGROUND: style, the zone and the prompt; the text and the text layer never (they are
            // laid over by page-composite on read)
            const hashed = !isPage ? workflowJson
                : textMode === 'overlay'
                    ? `${workflowJson}\n${JSON.stringify({ style: unit.style || null, text_rendering: 'overlay', zone: pagesLib.pageTextLayer(unit).zone })}`
                    : `${workflowJson}\n${JSON.stringify({ text: unit.text || '', style: unit.style || null })}`;
            const hash = frame && frame.needs.length
                ? 'iu-v2:no-ref:' + sha(`${hashed}\n${JSON.stringify(frame.needs)}`).slice(0, 32)
                : 'iu-v2:' + sha(hashed).slice(0, 32);
            parts.push({ unit_key: id, part_hash: hash, workflow_json: workflowJson, frame, text_mode: textMode });
        }
        if (!parts.length) return [];
        const sceneParts = parts.map((p) => ({ unit_key: p.unit_key, part_hash: p.part_hash }));
        const sceneHash = 'image-v2:' + sha(sceneParts.map((p) => `${p.unit_key}:${p.part_hash}`).join('\n')).slice(0, 32);
        return parts.map((p, i) => ({
            chapter_id: chapterId,
            scene_id: sceneId,
            kind: 'iu_image',
            unit_key: p.unit_key,
            build_id: buildId,
            scene_hash: sceneHash,
            input: {
                workflow_json: p.workflow_json,
                workflow_name: p.frame ? p.frame.workflow_name : 'img-qwen-image',
                scene_type: sceneData.scene_type,
                part_hash: p.part_hash,
                scene_parts: sceneParts,
                part_meta: { unit_index: i, unit_count: parts.length },
                ...(p.frame && p.frame.inputs.length ? { inputs: p.frame.inputs } : {}),
            },
            ...(p.frame ? { frame: p.frame } : {}),
            // a page: how its text is drawn (not stored; readiness lays the text over an overlay page)
            ...(p.text_mode ? { text_mode: p.text_mode } : {}),
        }));
    }

    const scopeText = (scope) => `scope=${scope.level}${scope.level === 'scenes' ? `[${scope.scene_ids.length}]` : ''}${scope.chapter_id ? '/' + scope.chapter_id : ''}${scope.scene_id ? '/' + scope.scene_id : ''}${scope.unit_id ? '/' + scope.unit_id : ''}`;

    /** gen_parts of the scenes: `${chapter}\0${scene}` → {unit_key: entry} */
    async function acceptedParts(db, bookId, buildId) {
        const r = await db.query(
            `SELECT chapter_id, scene_id, metadata->'gen_parts' AS parts FROM scene_assets
             WHERE book_id = $1 AND build_id = $2 AND asset_type = 'image'`, [bookId, buildId]);
        return new Map(r.rows.map((x) => [`${x.chapter_id}\u0000${x.scene_id}`, x.parts && typeof x.parts === 'object' ? x.parts : {}]));
    }

    /** The keys `<hero>.<look>` of the references a frame depends on: A of the look and the portrait it is made from. */
    function refKeys(loadedBook, frame) {
        const keys = new Set();
        for (const p of [...frame.refs, ...frame.needs, ...(frame.text_heroes || [])]) {
            keys.add(`${p.hero}.${p.look}`);
            const info = d.imageRefs.lookInfo(loadedBook, p.hero, p.look);
            if (info.ref_look) keys.add(`${p.hero}.${info.ref_look}`);
        }
        return keys;
    }

    /**
     * Readiness / affected of accepted frames (Р4 изменено 18.12.2026): heroes the part was drawn
     * with by text are by text in the comparison too — while they still have no usable reference.
     * @param {object} have gen_parts of the scene
     */
    function textForParts(have) {
        return (unitKey) => {
            const list = have && have[unitKey] && Array.isArray(have[unitKey].text_heroes) ? have[unitKey].text_heroes : null;
            if (!list || !list.length) return null;
            const by = new Map(list.map((x) => [`${x.hero}.${x.look}`, x.reason]));
            return (hero, look) => by.get(`${hero}.${look}`) || null;
        };
    }

    /** The unit as it is queued: the seed of §4.3 in the snapshot, what the frame was made with in asset_meta. */
    function queuedUnit(u, bookId, profile, prev, force) {
        const { frame, text_mode: _textMode, ...unit } = u;
        const before = prev && Number.isInteger(prev.seed_n) ? prev.seed_n : 0;
        const n = prev && force ? before + 1 : before;          // +1 only by an explicit regeneration
        const seed = refFrame.frameSeed(bookId, u.unit_key, n);
        return {
            ...unit,
            input: {
                ...unit.input,
                workflow_json: JSON.stringify(refFrame.withSeed(frame.workflow, frame.workflow_name, seed)),
                requires_profile: REFERENCE_PROFILE,
                asset_meta: {
                    image_profile: 'reference', mode: profile.image_reference_mode, model: refFrame.FRAME_MODEL,
                    seed, seed_n: n, refs: frame.refs, refs_truncated: frame.refs_truncated, only_heroes: frame.only_heroes,
                    ...(frame.look_patch.length ? { look_patch: frame.look_patch } : {}),
                    ...(frame.text_heroes.length ? { text_heroes: frame.text_heroes } : {}),
                },
            },
        };
    }

    /**
     * The plan of a book with image_profile=reference (§5.1): frames with every reference at hand go
     * at once; for the others the next auto candidate is planned (portrait, then A) and the frames wait.
     * ctx.afterRef '<hero>.<look>' (stage after an auto candidate) — only frames that depend on it.
     */
    async function planByReferences(bookRef, loadedBook, buildId, scope, ctx, profile) {
        const db = ctx && ctx.db;
        if (!db) throw Object.assign(new Error('image planner needs ctx.db for image_profile=reference'), { error_class: 'deterministic' });
        const after = (ctx && ctx.afterRef) || null;
        const bookId = bookRef.bookId;
        let textOf = null;              // '<hero>.<look>' → reason: drawn by text (Р4 изменено 18.12.2026)
        const pick = () => {
            const out = [];
            const textFor = textOf ? () => (hero, look) => textOf.get(`${hero}.${look}`) || null : null;
            for (const s of genTargets.genEntries(d.book, loadedBook)) {
                if (!s.chapter_id || !s.scene_id || !inScope(scope, s)) continue;
                for (const u of sceneUnits(loadedBook, s, buildId, profile, textFor)) {
                    if (scope.level === 'unit' && u.unit_key !== scope.unit_id) continue;
                    if (after && !refKeys(loadedBook, u.frame).has(after)) continue;
                    out.push(u);
                }
            }
            return out;
        };
        let units = pick();
        const pairs = () => new Map(units.flatMap((u) => u.frame.needs.map((x) => [`${x.hero}.${x.look}`, x])));
        // a lost waist crop is only derived data: made again from its A before anything is refused
        let restored = false;
        for (const p of pairs().values()) if (p.reason === 'broken' && await d.imageRefs.restoreWaist(loadedBook, p.hero, p.look)) restored = true;
        if (restored) units = pick();

        const steps = new Map();          // '<hero>.<look>' → autoStep
        const auto = new Map();           // unit of an auto candidate by its key (looks may share a portrait)
        const waits = new Map();
        const clothesEmpty = (hero, look) => {
            if (typeof d.imageRefs.outfitInfo !== 'function') return false;
            const o = d.imageRefs.outfitInfo(loadedBook, hero, look);
            return !o.episodic && !o.clothes;
        };
        for (const [k, p] of pairs()) {
            let st = null;
            // clothes_empty: A cannot be made — the hero is drawn by text, no portrait / A series either
            if (p.reason !== 'broken' && clothesEmpty(p.hero, p.look)) { steps.set(k, { state: 'text', reason: TEXT_REASONS.clothes }); continue; }
            // two looks with one portrait: the portrait is planned once
            const c = d.imageRefs.classify(loadedBook, p.hero, p.look);
            const stepKey = `${p.hero}.${c.look_id || p.look}`;
            if (c.kind === 'auto' && c.step === 'portrait' && auto.has(`portrait:${stepKey}`)) st = { state: 'plan', key: stepKey };
            else st = await d.imageRefs.autoStep(db, loadedBook, bookId, p.hero, p.look, { after: !!after, provider: d.provider });
            if (st.unit) auto.set(`${c.step}:${st.key}`, st.unit);
            if (st.state === 'wait') waits.set(st.key, { chapter_id: d.imageRefs.IMAGE_REFS_CHAPTER, scene_id: st.key });
            steps.set(k, st);
        }
        // Р4 изменено 18.12.2026: no 409 — a hero whose reference cannot be had is drawn by its text
        textOf = new Map();
        for (const [k, st] of steps) {
            const reason = st.state === 'text' ? st.reason
                : st.state === 'broken' ? TEXT_REASONS.broken
                    : st.state === 'failed' ? (st.exhausted ? TEXT_REASONS.exhausted : TEXT_REASONS.failed) : null;
            if (reason) textOf.set(k, reason);
        }
        if (textOf.size) units = pick();
        const parts = await acceptedParts(db, bookId, buildId);
        const out = { units: [], waits: [...waits.values()], skipped: [] };
        let waiting = 0;
        for (const u of units) {
            const at = `${u.chapter_id}\u0000${u.scene_id}`;
            if (!u.frame.needs.length) { out.units.push(queuedUnit(u, bookId, profile, (parts.get(at) || {})[u.unit_key], !!(ctx && ctx.force))); continue; }
            waiting += 1;                 // its reference is being made (plan / wait): the frame follows it
        }
        const frames = out.units.length;
        out.units.push(...auto.values());
        log(`[ORCH-V2] planUnits ${bookId} ${scopeText(scope)} reference/${profile.image_reference_mode}${after ? ` after ${after}` : ''}: ${frames} image unit(s)`
            + `${auto.size ? `, auto references ${[...auto.values()].map((u) => `${u.scene_id}/${u.unit_key}`).join(' ')}` : ''}`
            + `${out.waits.length ? `, joins ${out.waits.map((w) => w.scene_id).join(' ')}` : ''}${waiting ? `, ${waiting} wait for a reference` : ''}`
            + `${textOf.size ? `, by text: ${[...textOf].map(([k, r]) => `${k}=${r}`).join(' ')}` : ''}`);
        return out;
    }

    /**
     * Accepted frames whose part_hash is not the hash of the current plan (§2.3, §6.4) — computed on read.
     * @param {object} [o] { profile — another profile to compare with (what a switch would do),
     *                       hero, look — only frames with a reference of this hero (look) }
     */
    async function affected(db, bookId, o = {}) {
        const loadedBook = d.book.loadBook(bookId);
        if (!loadedBook) throw Object.assign(new Error(`book ${bookId} not found`), { status: 404, code: 'book_not_found' });
        const buildId = loadedBook.manifest?.build_id || 'default';
        const profile = o.profile || await d.imageProfile(bookId);
        const parts = await acceptedParts(db, bookId, buildId);
        const videos = new Set((await db.query(
            `SELECT chapter_id, scene_id FROM scene_assets WHERE book_id = $1 AND build_id = $2 AND asset_type = 'video' AND status = 'ready'`,
            [bookId, buildId])).rows.map((r) => `${r.chapter_id}\u0000${r.scene_id}`));
        const scenes = [];
        for (const s of genTargets.genEntries(d.book, loadedBook)) {
            const at = `${s.chapter_id}\u0000${s.scene_id}`;
            const have = parts.get(at);
            if (!have || !Object.keys(have).length) continue;
            const stale = sceneUnits(loadedBook, s, buildId, profile, textForParts(have)).filter((u) => {
                if (!have[u.unit_key] || have[u.unit_key].part_hash === u.input.part_hash) return false;
                if (noReferenceOf(have[u.unit_key])) return false;     // «без референса», not stale (§8.1)
                if (!o.hero) return true;
                return !!u.frame && [...u.frame.refs, ...u.frame.needs].some((x) => x.hero === o.hero && (!o.look || x.look === o.look));
            }).map((u) => u.unit_key);
            if (stale.length) scenes.push({ chapter_id: s.chapter_id, scene_id: s.scene_id, unit_ids: stale, video_ready: videos.has(at) });
        }
        const frames = scenes.reduce((n, s) => n + s.unit_ids.length, 0);
        const videoScenes = scenes.filter((s) => s.video_ready).length;
        return { book_id: bookId, image_profile: profile.image_profile, image_reference_mode: profile.image_reference_mode,
            affected_count: frames + videoScenes, frames, video_scenes: videoScenes, scenes };
    }

    /** core 2.3.0 (sweeper net): scenes of a whole-scene scope whose frames may wait for a reference. */
    async function scopeScenes(bookRef, scope) {
        if (scope.level === 'unit') return [];
        const profile = await d.imageProfile(bookRef.bookId);
        if (profile.image_profile !== 'reference') return [];
        const loadedBook = d.book.loadBook(bookRef.bookId);
        if (!loadedBook) return [];
        const buildId = loadedBook.manifest?.build_id || 'default';
        return genTargets.genEntries(d.book, loadedBook)
            .filter((s) => s.chapter_id && s.scene_id && inScope(scope, s)
                && sceneUnits(loadedBook, s, buildId, profile).some((u) => u.frame.refs.length || u.frame.needs.length))
            .map((s) => ({ chapter_id: s.chapter_id, scene_id: s.scene_id }));
    }

    /**
     * Is a reference of this scene being made (a live auto candidate of a hero its frames need)?
     * The video of the scene then waits with the images (video-ports).
     */
    async function referencesInWork(db, bookId, loadedBook, units) {
        const keys = [...new Set(units.filter((u) => u.frame && u.frame.needs.length).flatMap((u) => [...refKeys(loadedBook, u.frame)]))];
        if (!keys.length) return false;
        const r = await db.query(
            `SELECT 1 FROM gen_jobs WHERE book_id = $1 AND chapter_id = $2 AND kind = 'image_reference' AND unit_key LIKE 'auto-%'
               AND scene_id = ANY($3::text[]) AND status IN ('queued','running') LIMIT 1`, [bookId, d.imageRefs.IMAGE_REFS_CHAPTER, keys]);
        return r.rowCount > 0;
    }

    async function planUnits(bookRef, scope, layer, ctx) {
        if (layer !== 'image') return [];
        const loadedBook = d.book.loadBook(bookRef.bookId);
        if (!loadedBook) throw Object.assign(new Error(`book ${bookRef.bookId} not found`), { status: 404 });
        const buildId = loadedBook.manifest?.build_id || 'default';
        const profile = await d.imageProfile(bookRef.bookId);
        if (profile.image_profile === 'reference') return planByReferences(bookRef, loadedBook, buildId, scope, ctx, profile);
        if (ctx && ctx.afterRef) return [];      // the profile was switched back meanwhile
        const out = [];
        // §8.1 (owner 18.12.2026): the node for references is gone or revoked — a frame drawn by
        // references stays as it is, it is never redrawn by text (no GPU for it)
        const kept = profile.reason && ctx && ctx.db ? await acceptedParts(ctx.db, bookRef.bookId, buildId) : null;
        let keptCount = 0;
        // scenes AND pages, in playback order (VBook 5 §6.1)
        for (const s of genTargets.genEntries(d.book, loadedBook)) {
            if (!s.chapter_id || !s.scene_id || !inScope(scope, s)) continue;
            let units = sceneUnits(loadedBook, s, buildId);
            if (scope.level === 'unit') units = units.filter((u) => u.unit_key === scope.unit_id);
            if (kept) {
                const have = kept.get(`${s.chapter_id}\u0000${s.scene_id}`) || {};
                const n = units.length;
                units = units.filter((u) => !(have[u.unit_key] && have[u.unit_key].image_profile === 'reference'));
                keptCount += n - units.length;
            }
            // IMAGE_REFERENCES §8.1: by text because no node can draw by references — the frame
            // says so (the state «без референса» of readiness / image-states)
            if (profile.reason) units = units.map((u) => ({ ...u, input: { ...u.input, asset_meta: { image_profile: 'passport', image_path: 'text', reason: profile.reason } } }));
            out.push(...units.map(({ text_mode: _textMode, ...u }) => u)); // text_mode is not a job field
        }
        log(`[ORCH-V2] planUnits ${bookRef.bookId} ${scopeText(scope)}: ${out.length} image unit(s)${profile.reason ? ` by text (${profile.reason})` : ''}${keptCount ? `, ${keptCount} drawn by references kept` : ''}`);
        return out;
    }

    async function buildPayload(job) {
        if (!job.input || typeof job.input.workflow_json !== 'string') throw Object.assign(new Error('image job without workflow snapshot'), { error_class: 'deterministic' });
        return JSON.parse(job.input.workflow_json);
    }

    /** The references of a frame (reference profile): content-addressed names, sha256 checked by the core. */
    function inputFiles(job) {
        return Array.isArray(job.input && job.input.inputs) ? job.input.inputs : [];
    }

    function artifactPath(job) {
        if (job.kind !== 'iu_image') throw Object.assign(new Error(`image-ports: kind ${job.kind}`), { error_class: 'deterministic' });
        if (!SAFE_UNIT_ID.test(String(job.unit_key))) throw Object.assign(new Error(`unsafe unit_key ${job.unit_key}`), { error_class: 'deterministic' });
        return d.helpers.getOutputPath(job.build_id, d.artifactNaming.sceneImageName(job.book_id, job.chapter_id, job.scene_id, job.unit_key));
    }

    /** Inside the acceptance tx after the rename: the IU picture is new → its thumbnail is stale. */
    function onArtifactPlaced(job, finalPath) {
        if (job.kind !== 'iu_image') return;
        const preview = path.join(path.dirname(finalPath),
            d.artifactNaming.sceneImagePreviewName(job.book_id, job.chapter_id, job.scene_id, job.unit_key));
        try {
            fs.unlinkSync(preview);
            log(`[ORCH-V2] preview invalidated: ${path.basename(preview)}`);
        } catch (err) {
            if (err && err.code !== 'ENOENT') log(`[ORCH-V2] preview invalidation failed for ${path.basename(preview)}: ${err.message} (result kept)`);
        }
    }

    return {
        planUnits, buildPayload, artifactPath, inputFiles, onArtifactPlaced, affected, scopeScenes, referencesInWork,
        imageProfile: (bookId) => d.imageProfile(bookId), _sceneUnits: sceneUnits, _textForParts: textForParts, SAFE_UNIT_ID,
    };
}

module.exports = { createImagePorts, noReferenceOf, SAFE_UNIT_ID, SKIP_REFERENCE_FAILED, SKIP_REFERENCE_BROKEN, PASSPORT, REFERENCE_PROFILE, TEXT_REASONS };
