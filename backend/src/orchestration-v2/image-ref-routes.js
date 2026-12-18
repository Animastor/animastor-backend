// ======================================================
// orchestration-v2/image-ref-routes — image references of a hero look
// (IMAGE_REFERENCES.md §6.4, stages 1–2; VBOOK_FORMAT_V4 §5.3; HERO_CARD.md §6)
// ======================================================
// Prefix /api/v1/book/:bookId/heroes/:heroId. Three groups.
//
// Stage 2: the candidate routes take `kind` = portrait (default) | full_body — the look
// reference A (§3.5), the hero from head to toe in the clothes of the look. A has no upload.
//   GET    /looks/:lookId/image-refs           both references of a look at once: portrait, outfit (A),
//                                                 waist crop, check_marks + marks («проверьте приметы»)
//   GET    /looks/:lookId/outfit?variant=waist  the file of the pinned A (or of its waist crop)
//   GET    /image-refs/affected?look=           accepted frames of this hero that are out of date
// and for the book: GET /api/v1/book/:bookId/image-profile/affected?image_profile=&image_reference_mode=
//
// Candidates of a look (ADR §6.4):
//   GET    /image-refs/candidates?look=        → {candidates:[{name, candidate_id, status, source, file, sha256,
//                                                 verdict, problems, warnings, score, check, width, height, seed,
//                                                 pinned, origin, auto, …}], pending, reference, reference_state,
//                                                 reference_freshness, reference_warning,
//                                                 ref_look, episodic, series: {in_window, per_day}}
//   POST   /image-refs/candidates              {look, kind, client_action:{action_id}} — a manual series (command
//                                                 kind=image_reference): always two candidates, one after the
//                                                 other (core series stage); a person pins one
//   POST   /image-refs/candidates/upload       multipart: file (png|jpeg|webp ≤ 10 MiB), look — an own
//                                                 portrait: a ready candidate, source uploaded, NOT checked
//                                                 (verdict review: the backend has no face detector, a person looks)
//   DELETE /image-refs/candidates/:name        delete a candidate (pinned → 409 reference_locked)
//   POST   /image-refs/reference               {look, candidate_id, override?} pin (locked: true);
//                                                 retry_needed only with override: true
//   DELETE /image-refs/reference?look=         unpin (the candidate file stays)
//   POST   /image-refs/auto-reset              {look} «Создать заново»: an unusable pinned portrait
//                                                 (missing | mismatch) is unpinned, the series count starts over
//   GET    /image-refs/file/:name              a candidate / picture file of this hero
//
// The list image_refs[] of the hero (the calls web HeroCard / Android HeroApi already make):
//   POST   /image-refs                         multipart: file, kind (portrait|full_body|other) — kind
//                                                 portrait = the uploaded base portrait (pinned at once);
//                                                 otherwise a picture appended to image_refs[]
//   PATCH  /image-refs/:index                  {fields:{kind?, note?, locked?}} — kind portrait makes the
//                                                 entry THE base portrait (first; the former one → other)
//   DELETE /image-refs/:index                  remove the entry (a picture file ref-* is deleted, a
//                                                 candidate file stays among the candidates)
//   GET    /image-refs/:index/file             the file of the entry
//   GET    /looks/:lookId/image                the portrait the look uses (own, or the base one — Р10)
//
// Writes need a signed-in user (requireUser) on top of the book guard of
// backend.cjs; ids are checked by the param guards (heroId, lookId) and by the
// service (candidate grammar, joinInside); a stored link becomes a path only
// through the runtime port resolveImageRefFile (no "..", no other hero's folder).

'use strict';

const fs = require('fs');
const { isCanonicalHeroId, findHero } = require('@animastor/vbook-runtime/heroes.cjs');
const imageRefsPort = require('@animastor/vbook-runtime/image-refs.cjs');
const { asymmetricMarks } = require('@animastor/vbook-runtime/appearance-marks.cjs');
const {
    ImageReferenceError, CANDIDATE_ID_RE, CANDIDATE_NAME_RE, IMAGE_MIME, MAX_UPLOAD_BYTES, BROKEN_STATES, SERIES_PER_DAY,
    CANDIDATE_KINDS, KIND_PORTRAIT, KIND_OUTFIT, kindOfId,
} = require('../image/image-references');
const { IMAGE_PROFILES, IMAGE_REFERENCE_MODES } = require('../services/layer-config');
const { singleUpload, requireUser } = require('../middleware/input-guard');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LOOK_RE = /^[a-z0-9]+(?:_[a-z0-9]+)*$/;
const INDEX_RE = /^(0|[1-9][0-9]{0,3})$/;
const ORPHAN_PENDING_MS = 10 * 60 * 1000;
const STORE_STATUS = Object.freeze({ hero_file_broken: 409, invalid_character: 400, path_is_link: 409, invalid_hero_id: 400, look_not_found: 404, bad_reference: 409 });
const PATCH_KINDS = Object.freeze(['portrait', 'full_body', 'other']);

function sendError(res, err, ctx) {
    const status = Number(err && err.status) || STORE_STATUS[err && err.code] || 500;
    if (status >= 500) console.error(`[IMAGE-REF] ${ctx}: ${err && err.message}`);
    const details = err && err.details && typeof err.details === 'object' ? err.details : {};
    const code = (err && err.code) || 'internal';
    return res.status(status).json({ ...details, error: code, code, message: (err && err.message) || 'error' });
}

function actionIdOf(clientAction) {
    let ca = clientAction;
    if (typeof ca === 'string') {
        try { ca = JSON.parse(ca); } catch (_) { ca = null; }
    }
    return ca && typeof ca === 'object' && typeof ca.action_id === 'string' && ca.action_id ? ca.action_id.slice(0, 200) : null;
}

function lookOf(v) {
    const look = v === undefined || v === null || v === '' ? 'base' : v;
    if (typeof look !== 'string' || !LOOK_RE.test(look)) throw new ImageReferenceError('invalid_look_id', 400, `look: invalid id ${JSON.stringify(v)}`);
    return look;
}

function kindOf(v) {
    const kind = v === undefined || v === null || v === '' ? KIND_PORTRAIT : v;
    if (!CANDIDATE_KINDS.includes(kind)) throw new ImageReferenceError('bad_request', 400, `kind: ${CANDIDATE_KINDS.join('|')}`);
    return kind;
}

/** «Проверьте приметы» (Р25): marks of the appearance a picture may put on the wrong side — a person looks. */
function marksOf(info) {
    const marks = info && info.appearance ? asymmetricMarks(info.appearance) : [];
    return { check_marks: marks.length > 0, marks };
}

function mountImageRefRoutes(app, { host, editorModel, bookRepo, getPool, imagePath = null, log = console.log }) {
    // IMAGE_REFERENCES §2 (Р1 изменено 18.12.2026): the actual path of a book (reference | by text)
    const pathOf = (bookId) => (imagePath || require('../image/image-path').hostImagePath().imagePath)(bookId);
    const refs = () => {
        const r = host.imageRefs && host.imageRefs();
        if (!r) throw new ImageReferenceError('image_refs_unavailable', 503, 'image references are not configured (no output dir)');
        return r;
    };
    const prefix = '/api/v1/book/:bookId/heroes/:heroId';

    function userIdOf(req) {
        // the session user of @animastor/auth is {userId, username, role} (core.js resolveSession);
        // user_id / id are kept for older callers
        const u = req.user && (req.user.userId || req.user.user_id || req.user.id);
        return u && UUID_RE.test(String(u)) ? String(u) : null;
    }

    function requireV2() {
        if (!host.isEnabled()) throw new ImageReferenceError('orch_v2_disabled', 503, host.disabledReason() || 'orchestration v2 is disabled');
    }

    /** The book and the hero of the request; the hero must exist (a hero file). */
    function loadHero(req, { needHero = true } = {}) {
        const { bookId, heroId } = req.params;
        if (!isCanonicalHeroId(heroId)) throw new ImageReferenceError('invalid_hero_id', 400, `invalid hero id ${JSON.stringify(heroId)}`);
        const b = editorModel.read(bookId);
        if (!b) throw new ImageReferenceError('book_not_found', 404, `book ${bookId} not found`);
        const hero = findHero(b, heroId);
        if (!hero && needHero) throw new ImageReferenceError('hero_not_found', 404, `hero ${heroId} not found`);
        return { bookId, heroId, book: b, hero };
    }

    function candidateIdOf(name, look) {
        const m = typeof name === 'string' ? CANDIDATE_NAME_RE.exec(name) : null;
        if (!m) throw new ImageReferenceError('invalid_name', 400, 'name: a candidate file "<look>.<candidate>.<png|jpg|jpeg|webp>"');
        if (look && m[1] !== look) throw new ImageReferenceError('invalid_name', 400, 'name: candidate of another look');
        return { look: m[1], candidate_id: m[2] };
    }

    /** Write the hero through the editor model's hero store (validate + atomic write). */
    function updateHero(bookId, heroId, mutate) {
        const written = editorModel.heroes(bookId).update(heroId, mutate);
        if (!written) throw new ImageReferenceError('hero_not_found', 404, `hero ${heroId} not found`);
        return written;
    }

    function unpin(hero, look, kind) {
        if (kind === KIND_OUTFIT) imageRefsPort.setOutfitRef(hero, look, null);
        else imageRefsPort.setLookImageRef(hero, look, null);
    }

    /** The pinned A with the state of its waist crop: a lost crop is as broken as a lost picture. */
    function outfitState(book, heroId, look) {
        const cur = { ...refs().outfitReferenceOf(book, heroId, look), ref_look: look };
        if (cur.state === 'ok') {
            const w = refs().frameReference(book, heroId, look, 'waist');
            if (w.reason === 'broken') cur.state = BROKEN_STATES.includes(w.status) ? w.status : 'missing';
        }
        return cur;
    }

    async function commandOwner(req, bookId) {
        const workspaceId = await bookRepo.getWorkspaceId(bookId);
        if (!workspaceId) throw new ImageReferenceError('book_without_workspace', 409, 'book has no workspace');
        const userId = userIdOf(req);
        if (!userId) throw new ImageReferenceError('unauthorized', 401, 'no user for the command');
        return { workspaceId, userId };
    }

    /** pending candidates against gen_jobs (as the voice card): failed / cancelled job → failed; no job for long → job_missing. */
    async function reconcilePending(book, bookId, heroId, look, candidates, kind = KIND_PORTRAIT) {
        const pending = candidates.filter((c) => c.status === 'pending').map((c) => c.candidate_id);
        if (!pending.length || typeof getPool !== 'function') return candidates;
        const rows = (await getPool().query(
            `SELECT DISTINCT ON (unit_key) unit_key, status, error, error_class
             FROM gen_jobs
             WHERE book_id = $1 AND kind = 'image_reference' AND scene_id = $2 AND unit_key = ANY($3::text[])
             ORDER BY unit_key, created_at DESC`, [bookId, `${heroId}.${look}`, pending])).rows;
        const byUnit = new Map(rows.map((r) => [r.unit_key, r]));
        const buildId = refs().buildIdOf(book);
        let changed = false;
        for (const c of candidates) {
            if (c.status !== 'pending') continue;
            const r = byUnit.get(c.candidate_id);
            if (!r) {
                const age = Date.now() - Date.parse(c.created_at || '');
                if (Number.isFinite(age) && age > ORPHAN_PENDING_MS) {
                    refs().markCandidateFailed(buildId, heroId, look, c.candidate_id, 'job_missing: no generation job for this candidate', 'job_missing');
                    changed = true;
                }
            } else if (r.status === 'failed' || r.status === 'cancelled') {
                refs().markCandidateFailed(buildId, heroId, look, c.candidate_id, r.error || r.status, r.error_class || (r.status === 'cancelled' ? 'cancelled' : null));
                changed = true;
            }
        }
        return changed ? refs().listCandidates(book, heroId, look, kind) : candidates;
    }

    function candidateItem(c) {
        const ext = (/\.([a-z]+)$/.exec(c.file || '') || [])[1] || 'png';
        const item = {
            name: `${c.look_id}.${c.candidate_id}.${ext}`,
            candidate_id: c.candidate_id,
            look: c.look_id,
            kind: kindOfId(c.candidate_id),
            status: c.status,
            source: c.source || null,
            file: c.file || null,
            sha256: c.sha256 || null,
            width: Number.isInteger(c.width) ? c.width : null,
            height: Number.isInteger(c.height) ? c.height : null,
            model: c.model || null,
            seed: Number.isSafeInteger(c.seed) ? c.seed : null,
            verdict: ['approved', 'review', 'retry_needed'].includes(c.verdict) ? c.verdict : null,
            problems: Array.isArray(c.problems) ? c.problems : [],
            warnings: Array.isArray(c.warnings) ? c.warnings : [],
            // A (owner 18.12.2026): the soles reach the bottom edge — taken, the card asks «проверьте ступни»
            check_feet: Array.isArray(c.warnings) && c.warnings.includes('feet_near_edge'),
            score: typeof c.score === 'number' ? c.score : null,
            check: c.check && typeof c.check === 'object'
                ? {
                    face_count: c.check.face_count ?? null, face_share: c.check.face_share ?? null, policy_version: c.check.policy_version ?? null, error: c.check.error || null,
                    teeth: typeof c.check.teeth === 'number' ? c.check.teeth : null,
                    // A only: the feet are inside the frame; SFace likeness to the portrait (orders the candidates, not a verdict)
                    ...(kindOfId(c.candidate_id) === KIND_OUTFIT ? {
                        feet_in_frame: c.check.bottom ? c.check.bottom.clear === true : null,
                        similarity: c.check.identity && typeof c.check.identity.similarity === 'number' ? c.check.identity.similarity : null,
                    } : {}),
                }
                : null,
            waist_name: c.waist && typeof c.waist.file === 'string' ? c.waist.file.split('/').pop() : null,
            outfit_sha256: c.outfit_sha256 || null,
            portrait_sha256: c.portrait_sha256 || null,
            verdict_policy: Number.isInteger(c.verdict_policy) ? c.verdict_policy : null,
            // «Использовать всё равно» (POST /reference {override: true}): a code check, a person decides
            overridable: c.status === 'ready' && c.verdict === 'retry_needed',
            verification_override: c.verification_override === true,
            appearance_sha256: c.appearance_sha256 || null,
            created_at: c.created_at || null,
            pinned: !!c.pinned,
            origin: c.origin === 'auto' ? 'auto' : null,
            auto: c.origin === 'auto' && c.series ? { series: Number(c.series.series) || null, n: Number(c.series.n) || null } : null,
            series: c.series && c.origin !== 'auto' ? { series: Number(c.series.series) || null, n: Number(c.series.n) || null } : null,
        };
        if (c.error) item.error = c.error;
        if (c.error_class) item.error_class = c.error_class;
        return item;
    }

    function sendImage(res, p, ext, bytes) {
        res.setHeader('Content-Type', IMAGE_MIME[ext] || 'application/octet-stream');
        res.setHeader('Content-Length', String(bytes));
        res.setHeader('Cache-Control', 'private, max-age=300');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        return fs.createReadStream(p).pipe(res);
    }

    // ── candidates of a look (reads only) ──────────────────────────────
    app.get(`${prefix}/image-refs/candidates`, async (req, res) => {
        try {
            const look = lookOf(req.query.look);
            const kind = kindOf(req.query.kind);
            const { bookId, heroId, book } = loadHero(req, { needHero: false });
            return res.json(await lookReferences(bookId, heroId, book, look, kind));
        } catch (err) { return sendError(res, err, 'list'); }
    });

    /** The candidates, the pinned reference and the series of one (look, kind). */
    async function lookReferences(bookId, heroId, book, look, kind) {
        const info = refs().seriesInfo(book, heroId, look, kind);
        const isOutfit = kind === KIND_OUTFIT;
        const cur = isOutfit ? outfitState(book, heroId, look) : refs().referenceOf(book, heroId, look);
        const raw = await reconcilePending(book, bookId, heroId, look, refs().listCandidates(book, heroId, look, kind), kind);
        const candidates = raw.map(candidateItem);
        let inWindow = null;
        if (!info.episodic && typeof getPool === 'function') {
            try { inWindow = (await refs().seriesState(getPool(), book, bookId, heroId, look, info.source_sha256, kind)).series_in_window; } catch (_) { inWindow = null; }
        }
        return {
            book_id: bookId, hero_id: heroId, look, kind,
            candidates,
            pending: candidates.some((c) => c.status === 'pending'),
            // Р9: an episodic hero / an empty appearance gets no portrait (the reason for the card)
            episodic: info.episodic || null,
            // Р10: the look that holds the portrait this look uses ('base' when it keeps the base appearance)
            ref_look: (isOutfit ? null : info.ref_look) || cur.ref_look || null,
            ...marksOf(info),
            ...(isOutfit ? {
                // A is made from the pinned portrait and the clothes of the look (§3.5)
                clothes: info.clothes || '',
                clothes_empty: !info.episodic && !info.clothes,
                portrait_ready: !!info.portrait,
                stale_reasons: cur.reasons || [],           // outfit_changed | portrait_changed
                // the pinned A has the soles at the bottom edge (feet_near_edge): «проверьте ступни»
                check_feet: candidates.some((c) => c.pinned && c.check_feet),
            } : {}),
            reference: cur.reference,
            reference_state: cur.state,
            // §7.1: fresh | stale | user_uploaded; warning reference_passport_changed | null
            reference_freshness: cur.freshness,
            reference_warning: cur.warning,
            reference_origin: cur.reference && cur.reference.origin === 'auto' ? 'auto' : null,
            reference_auto_verdict: cur.reference && cur.reference.origin === 'auto' ? cur.reference.auto_verdict || null : null,
            reference_broken: BROKEN_STATES.includes(cur.state),
            series: { in_window: inWindow, per_day: SERIES_PER_DAY },
        };
    }

    // both references of a look at once — the hero card
    app.get(`${prefix}/looks/:lookId/image-refs`, async (req, res) => {
        try {
            const look = lookOf(req.params.lookId);
            const { bookId, heroId, book } = loadHero(req);
            const info = refs().lookInfo(book, heroId, look);
            // Р10: the portrait may be the one of the base look
            const portrait = await lookReferences(bookId, heroId, book, info.ref_look || look, KIND_PORTRAIT);
            const outfit = await lookReferences(bookId, heroId, book, look, KIND_OUTFIT);
            return res.json({ book_id: bookId, hero_id: heroId, look, episodic: info.episodic || null, ...marksOf(info), portrait, outfit });
        } catch (err) { return sendError(res, err, 'look image-refs'); }
    });

    app.get(`${prefix}/looks/:lookId/outfit`, (req, res) => {
        try {
            const look = lookOf(req.params.lookId);
            const variant = req.query.variant || 'full';
            if (!['full', 'waist'].includes(variant)) throw new ImageReferenceError('bad_request', 400, 'variant: full|waist');
            const { heroId, book, hero } = loadHero(req);
            const ref = imageRefsPort.getOutfitRef(hero, look);
            const link = ref && (variant === 'waist' ? ref.waist : ref);
            if (!link) throw new ImageReferenceError('not_found', 404, 'the look has no full-length reference');
            const f = refs().fileOfLink(book, heroId, link);
            return sendImage(res, f.path, f.ext, f.bytes);
        } catch (err) { return sendError(res, err, 'look-outfit'); }
    });

    // ── frames that are out of date (computed on read, nothing stored, nothing started) ──
    app.get(`${prefix}/image-refs/affected`, async (req, res) => {
        try {
            const look = req.query.look ? lookOf(req.query.look) : null;
            const { bookId, heroId } = loadHero(req);
            return res.json({ hero_id: heroId, look, ...(await host.affectedImages(bookId, { hero: heroId, look })) });
        } catch (err) { return sendError(res, err, 'affected'); }
    });

    app.get('/api/v1/book/:bookId/image-profile/affected', async (req, res) => {
        try {
            const { bookId } = req.params;
            const { image_profile: p, image_reference_mode: m } = req.query;
            if (p !== undefined && !IMAGE_PROFILES.includes(p)) throw new ImageReferenceError('invalid_image_profile', 400, `image_profile: ${IMAGE_PROFILES.join('|')}`);
            if (m !== undefined && !IMAGE_REFERENCE_MODES.includes(m)) throw new ImageReferenceError('invalid_image_profile', 400, `image_reference_mode: ${IMAGE_REFERENCE_MODES.join('|')}`);
            // without the query — frames out of date now; with it — what a switch would do. image_profile
            // is not a setting any more (accepted, ignored): only another mode changes frames.
            const now = await pathOf(bookId);
            if ((p !== undefined || m !== undefined) && (m === undefined || m === now.image_reference_mode)) {
                return res.json({ book_id: bookId, image_profile: now.image_profile, image_path_reason: now.reason, image_reference_mode: now.image_reference_mode,
                    affected_count: 0, frames: 0, video_scenes: 0, scenes: [] });
            }
            const r = await host.affectedImages(bookId, { profile: { ...now, image_reference_mode: m || now.image_reference_mode } });
            return res.json({ ...r, image_path_reason: now.reason });
        } catch (err) { return sendError(res, err, 'profile affected'); }
    });

    // ── manual series (explicit command) ───────────────────────────────
    app.post(`${prefix}/image-refs/candidates`, requireUser, async (req, res) => {
        try {
            const body = req.body || {};
            const actionId = actionIdOf(body.client_action);
            if (!actionId) return sendError(res, new ImageReferenceError('no_user_action', 400, 'portrait candidates are created only by an explicit user action (client_action.action_id)'), 'series');
            const look = lookOf(body.look);
            const kind = kindOf(body.kind);
            const { bookId, heroId, book } = loadHero(req, { needHero: false });
            requireV2();
            // a repeated click (same action_id: web + double tap) joins its command — no new checks
            const prev = (await getPool().query(
                `SELECT command_id FROM gen_commands WHERE book_id = $1 AND client_action_id = $2 AND kind = 'image_reference'`,
                [bookId, actionId])).rows[0];
            // §8.1: a candidate needs a node with Edit-2511 — without any, the job would wait for ever
            if (!prev) {
                const path = await pathOf(bookId);
                if (path.reason) throw new ImageReferenceError(path.reason, 409, 'no worker for image references (image/qwen-image-edit) is registered for this book');
            }
            // the reasons for a 409 before any GPU work (episodic, Р10, locked, busy, the daily limit)
            const pre = prev ? { new_series: null } : await refs().preflight(getPool(), book, bookId, heroId, look, kind);
            const owner = await commandOwner(req, bookId);
            const r = await host.orch().createCommand({
                ...owner, bookId, kind: 'image_reference', layers: ['image'], clientActionId: actionId,
                scope: { level: 'book', image: { character_id: heroId, look, ...(kind === KIND_PORTRAIT ? {} : { kind }), ...(pre.new_series ? { series: pre.new_series } : {}) } },
            });
            log(`[IMAGE-REF] ${bookId}/${heroId}.${look}: ${kind} series ${pre.new_series} command ${r.command_id} ${r.existing ? '(repeated click)' : 'created'} summary=${JSON.stringify(r.summary)}`);
            return res.json({ book_id: bookId, hero_id: heroId, look, kind, command_id: r.command_id, existing: r.existing, series: pre.new_series, summary: r.summary });
        } catch (err) { return sendError(res, err, 'series'); }
    });

    // ── upload an own portrait of a look (no GPU) ──────────────────────
    app.post(`${prefix}/image-refs/candidates/upload`, requireUser, singleUpload('file', { fileSize: MAX_UPLOAD_BYTES }), (req, res) => {
        try {
            if (!req.file || !Buffer.isBuffer(req.file.buffer)) throw new ImageReferenceError('bad_request', 400, 'multipart field "file" is required');
            const look = lookOf((req.body || {}).look);
            const { bookId, heroId, book, hero } = loadHero(req);
            if (look !== 'base' && !imageRefsPort.lookAppearance(hero, look)) throw new ImageReferenceError('look_not_found', 404, `look ${look} of hero ${heroId} not found`);
            const c = refs().storeUpload(book, heroId, look, req.file.buffer);
            log(`[IMAGE-REF] ${bookId}/${heroId}.${look}: upload ${c.candidate_id} (${c.bytes} B, not checked)`);
            return res.json({ book_id: bookId, hero_id: heroId, look, candidate: candidateItem(c) });
        } catch (err) { return sendError(res, err, 'upload'); }
    });

    // ── delete a candidate ─────────────────────────────────────────────
    app.delete(`${prefix}/image-refs/candidates/:name`, requireUser, (req, res) => {
        try {
            const n = candidateIdOf(req.params.name);
            const { bookId, heroId, book } = loadHero(req, { needHero: false });
            refs().deleteCandidate(book, heroId, n.look, n.candidate_id);
            log(`[IMAGE-REF] ${bookId}/${heroId}.${n.look}: candidate ${n.candidate_id} deleted`);
            return res.json({ deleted: true, book_id: bookId, hero_id: heroId, name: req.params.name });
        } catch (err) { return sendError(res, err, 'delete'); }
    });

    // ── pin / unpin ────────────────────────────────────────────────────
    app.post(`${prefix}/image-refs/reference`, requireUser, (req, res) => {
        try {
            const body = req.body || {};
            const look = lookOf(body.look);
            if (typeof body.candidate_id !== 'string' || !CANDIDATE_ID_RE.test(body.candidate_id)) {
                throw new ImageReferenceError('invalid_name', 400, 'candidate_id: a candidate id (m-<s>-<n>, auto-<s>-<n>, the same with a<s> for the full-length reference, or an upload id)');
            }
            if (body.override !== undefined && body.override !== null && typeof body.override !== 'boolean') {
                throw new ImageReferenceError('bad_request', 400, 'override must be a boolean');
            }
            const { bookId, heroId, book } = loadHero(req);
            let out = null;
            updateHero(bookId, heroId, (h) => {
                const one = { manifest: book.manifest, book: book.book, heroes: [h] };
                out = refs().pinCandidate(one, h, look, body.candidate_id, { override: body.override === true });
                return h;
            });
            log(`[IMAGE-REF] ${bookId}/${heroId}.${look}: pinned ${body.candidate_id} sha=${out.reference.sha256.slice(0, 12)}${out.override ? ' VERIFICATION OVERRIDE (person)' : ''}`);
            return res.json({ saved: true, book_id: bookId, hero_id: heroId, look, kind: out.kind, reference: out.reference, verification_override: out.override });
        } catch (err) { return sendError(res, err, 'pin'); }
    });

    app.delete(`${prefix}/image-refs/reference`, requireUser, (req, res) => {
        try {
            const look = lookOf(req.query.look);
            const kind = kindOf(req.query.kind);
            const { bookId, heroId } = loadHero(req);
            updateHero(bookId, heroId, (h) => { unpin(h, look, kind); return h; });
            log(`[IMAGE-REF] ${bookId}/${heroId}.${look}: ${kind} unpinned`);
            return res.json({ saved: true, book_id: bookId, hero_id: heroId, look, kind, reference: null });
        } catch (err) { return sendError(res, err, 'unpin'); }
    });

    // ── «Создать заново» ───────────────────────────────────────────────
    app.post(`${prefix}/image-refs/auto-reset`, requireUser, (req, res) => {
        try {
            const look = lookOf((req.body || {}).look);
            const kind = kindOf((req.body || {}).kind);
            const { bookId, heroId, book } = loadHero(req);
            const cur = kind === KIND_OUTFIT ? outfitState(book, heroId, look) : refs().referenceOf(book, heroId, look);
            const unpinned = !!cur.reference && cur.ref_look === look && BROKEN_STATES.includes(cur.state);
            if (unpinned) updateHero(bookId, heroId, (h) => { unpin(h, look, kind); return h; });
            const at = refs().resetSeries(book, heroId, look, kind);
            log(`[IMAGE-REF] ${bookId}/${heroId}.${look}: ${kind} series reset${unpinned ? ` — unusable reference (${cur.state}) unpinned` : ''}`);
            return res.json({ saved: true, book_id: bookId, hero_id: heroId, look, kind, unpinned, reset_at: at });
        } catch (err) { return sendError(res, err, 'auto-reset'); }
    });

    // ── files ──────────────────────────────────────────────────────────
    app.get(`${prefix}/image-refs/file/:name`, (req, res) => {
        try {
            const { heroId, book } = loadHero(req, { needHero: false });
            const p = refs().paths.servedFile(refs().buildIdOf(book), heroId, req.params.name);
            let st = null;
            try { st = fs.lstatSync(p); } catch (_) { st = null; }
            if (!st || !st.isFile()) throw new ImageReferenceError('not_found', 404, 'image not found');
            return sendImage(res, p, (/\.([a-z]+)$/.exec(p) || [])[1], st.size);
        } catch (err) { return sendError(res, err, 'file'); }
    });

    app.get(`${prefix}/looks/:lookId/image`, (req, res) => {
        try {
            const look = lookOf(req.params.lookId);
            const { heroId, book, hero } = loadHero(req);
            const r = imageRefsPort.resolveLookImageRef(hero, look);
            if (!r) throw new ImageReferenceError('not_found', 404, 'the look has no portrait');
            const f = refs().fileOfLink(book, heroId, r.ref);
            return sendImage(res, f.path, f.ext, f.bytes);
        } catch (err) { return sendError(res, err, 'look-image'); }
    });

    // ── the list image_refs[] (index routes of web HeroCard / Android HeroApi) ──
    function indexOf(req, hero) {
        if (!INDEX_RE.test(req.params.index)) throw new ImageReferenceError('bad_request', 400, 'index: a non-negative integer');
        const i = Number(req.params.index);
        const list = Array.isArray(hero.image_refs) ? hero.image_refs : [];
        if (i >= list.length) throw new ImageReferenceError('not_found', 404, `image_refs[${i}] not found`);
        return i;
    }

    app.post(`${prefix}/image-refs`, requireUser, singleUpload('file', { fileSize: MAX_UPLOAD_BYTES }), (req, res) => {
        try {
            if (!req.file || !Buffer.isBuffer(req.file.buffer)) throw new ImageReferenceError('bad_request', 400, 'multipart field "file" is required');
            const kind = (req.body || {}).kind || 'other';
            if (!PATCH_KINDS.includes(kind)) throw new ImageReferenceError('bad_request', 400, `kind: ${PATCH_KINDS.join('|')}`);
            const { bookId, heroId, book } = loadHero(req);
            let entry;
            if (kind === 'portrait') {
                // the base portrait: a ready upload candidate of `base`, pinned at once (an explicit choice)
                const c = refs().storeUpload(book, heroId, 'base', req.file.buffer);
                updateHero(bookId, heroId, (h) => {
                    const one = { manifest: book.manifest, book: book.book, heroes: [h] };
                    entry = refs().pinCandidate(one, h, 'base', c.candidate_id).reference;
                    return h;
                });
            } else {
                const f = refs().storeExtra(book, heroId, req.file.buffer);
                updateHero(bookId, heroId, (h) => {
                    entry = { file: f.file, sha256: f.sha256, kind, source: 'uploaded', locked: true };
                    h.image_refs = [...(Array.isArray(h.image_refs) ? h.image_refs : []), entry];
                    return h;
                });
            }
            const hero = findHero(editorModel.read(bookId), heroId);
            const index = (hero.image_refs || []).findIndex((r) => r && r.file === entry.file);
            log(`[IMAGE-REF] ${bookId}/${heroId}: image_refs[${index}] ${kind} uploaded sha=${entry.sha256.slice(0, 12)}`);
            return res.json({ saved: true, book_id: bookId, hero_id: heroId, index, image_ref: entry, image_refs: hero.image_refs || [] });
        } catch (err) { return sendError(res, err, 'image-refs upload'); }
    });

    app.patch(`${prefix}/image-refs/:index`, requireUser, (req, res) => {
        try {
            const fields = (req.body || {}).fields;
            if (!fields || typeof fields !== 'object' || Array.isArray(fields)) throw new ImageReferenceError('bad_request', 400, 'fields: an object');
            const extra = Object.keys(fields).filter((k) => !['kind', 'note', 'locked'].includes(k));
            if (extra.length) throw new ImageReferenceError('bad_request', 400, `fields: only kind, note, locked (${extra.join(', ')})`);
            if (fields.kind !== undefined && !PATCH_KINDS.includes(fields.kind)) throw new ImageReferenceError('bad_request', 400, `kind: ${PATCH_KINDS.join('|')}`);
            if (fields.note !== undefined && fields.note !== null && (typeof fields.note !== 'string' || fields.note.length > 500)) throw new ImageReferenceError('bad_request', 400, 'note: a string ≤ 500');
            if (fields.locked !== undefined && typeof fields.locked !== 'boolean') throw new ImageReferenceError('bad_request', 400, 'locked: a boolean');
            const { bookId, heroId, hero } = loadHero(req);
            const i = indexOf(req, hero);
            const written = updateHero(bookId, heroId, (h) => {
                const list = h.image_refs.map((r) => ({ ...r }));
                const e = list[i];
                if (fields.note !== undefined) { if (fields.note) e.note = fields.note; else delete e.note; }
                if (fields.locked !== undefined) e.locked = fields.locked;
                if (fields.kind !== undefined) {
                    e.kind = fields.kind;
                    if (fields.kind === 'portrait') {
                        // THE base portrait is the first portrait (runtime basePortraitIndex): move it first,
                        // the former base portrait becomes «other». An own picture becomes a
                        // portrait now: it remembers the appearance of this moment (§7.1).
                        for (const r of list) if (r !== e && r.kind === 'portrait') r.kind = 'other';
                        list.splice(i, 1);
                        list.unshift(e);
                        if (e.source === 'uploaded' && !e.appearance_sha256) {
                            const a = imageRefsPort.lookAppearance(h, 'base');
                            const sha = a && imageRefsPort.appearanceSha256(a.appearance);
                            if (sha) e.appearance_sha256 = sha;
                        }
                    }
                }
                h.image_refs = list;
                return h;
            });
            log(`[IMAGE-REF] ${bookId}/${heroId}: image_refs[${i}] patched ${Object.keys(fields).join(',')}`);
            return res.json({ saved: true, book_id: bookId, hero_id: heroId, image_refs: written.image_refs || [] });
        } catch (err) { return sendError(res, err, 'image-refs patch'); }
    });

    app.delete(`${prefix}/image-refs/:index`, requireUser, (req, res) => {
        try {
            const { bookId, heroId, book, hero } = loadHero(req);
            const i = indexOf(req, hero);
            const removed = hero.image_refs[i];
            const written = updateHero(bookId, heroId, (h) => {
                const list = h.image_refs.filter((_, k) => k !== i);
                if (list.length) h.image_refs = list; else delete h.image_refs;
                return h;
            });
            // a picture file of its own goes with the entry; a candidate file stays (it is listed)
            const fileRemoved = refs().removeExtraFile(book, heroId, removed && removed.file);
            log(`[IMAGE-REF] ${bookId}/${heroId}: image_refs[${i}] removed${fileRemoved ? ' (file deleted)' : ''}`);
            return res.json({ deleted: true, book_id: bookId, hero_id: heroId, image_refs: written.image_refs || [] });
        } catch (err) { return sendError(res, err, 'image-refs delete'); }
    });

    app.get(`${prefix}/image-refs/:index/file`, (req, res) => {
        try {
            const { heroId, book, hero } = loadHero(req);
            const i = indexOf(req, hero);
            const f = refs().fileOfLink(book, heroId, hero.image_refs[i]);
            return sendImage(res, f.path, f.ext, f.bytes);
        } catch (err) { return sendError(res, err, 'image-refs file'); }
    });
}

module.exports = { mountImageRefRoutes };
