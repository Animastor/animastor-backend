// ======================================================
// Layer Config Service
// ======================================================
// Persists per-book defaults for initial/bulk generation:
//   - audio_enabled:  base layer, always true (audio is the story narration)
//   - image_enabled:  storyboard / IU images
//   - video_enabled:  full video composition (requires image_enabled to be true)
//
// Storage (ORCHESTRATION_V2 §11.1, 2026-11-27) — PG ONLY:
//   table book_layer_config (book_id PK → books ON DELETE CASCADE,
//   config jsonb = the normalized object below, updated_at timestamptz).
//   Redis is not used: the former per-book Redis key (layer-config family) is
//   neither read nor written, a FLUSHDB does not touch the config.
//
//   VBook 5 step 4c (решение 22): PostgreSQL is the ONLY store. book.json does
//   not carry layer_config (runtime 0.10.3 neither writes nor reads it, a .vbook
//   export has none); an imported .vbook with layer_config seeds the PG row once
//   (seed(), after the book is registered). No row → DEFAULTS, nothing written.
//
// Signatures: get(bookId), set(bookId, partial), getChunkSize(bookId). The
// former (redis, bookId[, partial]) form is still accepted — the redis
// argument is ignored — so not-yet-migrated callers keep working.
//
// Used by:
//   - GET  /api/v1/book/:bookId/layer-config (read)
//   - PUT  /api/v1/book/:bookId/layer-config (write)
//   - orchestration-v2 isLayerEnabled / POST /book/:id/generate
//   - VBook agent (chunk_size, analysis_*, imagined_passports), player playback queue
//   - legacy runtime through the O-10 LayerConfigPort (storage/layer-config-adapter)


const SCOPES = Object.freeze({
    CURRENT_SCENE:      'current_scene',
    CURRENT_CHAPTER:    'current_chapter',
    FROM_CURRENT_SCENE: 'from_current_scene',
    WHOLE_BOOK:         'whole_book',
});

const ANALYSIS_MODES = Object.freeze({
    SEQUENTIAL: 'sequential',
    PARALLEL:   'parallel',
});

// Lazy: require.cache stubs of the repository keep working in tests.
const repo = () => require('../storage/postgres/repositories/layer-config-repo');

// (bookId) | (redis, bookId): the legacy redis argument is accepted, ignored.
function _bookIdArg(a, b) {
    return typeof a === 'string' && b === undefined ? a : b;
}

const DEFAULTS = Object.freeze({
    audio_enabled: true,
    image_enabled: true,
    video_enabled: true,

    // VBook AI agent: how many scenes to generate per pass (1-5, default 3)
    chunk_size: 3,

    // Parallel/Subagent AI Analysis (Reconnaissance plan, Milestone #1).
    // 'sequential' = legacy behavior (extract_characters → voices → locations, in order).
    // 'parallel'   = independent AI tasks (characters + locations) run concurrently,
    //                voices still runs sequentially after characters (it consumes them).
    // Default is sequential — existing users / configs must continue working unchanged.
    analysis_mode: ANALYSIS_MODES.SEQUENTIAL,

    // Max concurrent LLM requests in parallel analysis mode (1..8).
    // Caps the number of in-flight AI calls regardless of how many tasks are scheduled.
    // Sequential mode ignores this value (each step is awaited in turn).
    analysis_parallelism: 3,

    // Imagined passports (VBOOK_FORMAT_V4 §4b, owner's decision 27.11): a
    // significant hero whose appearance the text never describes gets a
    // passport looked up further in the book or, failing that, imagined from
    // the epoch / country / role. false = the pre-feature analysis (no such
    // hero, the narrator voices their lines). Read once per analysis window.
    imagined_passports: true,

    // IMAGE_REFERENCES.md §2 (Р1, Р2): how the frames of the book are drawn. passport — from the
    // text passports (Qwen-Image 2512); reference — by the look references of the heroes
    // (Qwen-Image-Edit 2511), image_reference_mode quality (20 steps) | draft (Lightning, 4 steps).
    image_profile: 'passport',
    image_reference_mode: 'quality',

    // Per-worker generation timeouts (minutes). Controls GPU_TIMEOUT_MS.
    // Used by dispatch-engine to set per-type timeout for gpu-hub tasks.
    audio_timeout_minutes: 30,
    image_timeout_minutes: 30,
    video_timeout_minutes: 60,
});

const IMAGE_PROFILES = Object.freeze(['passport', 'reference']);
const IMAGE_REFERENCE_MODES = Object.freeze(['quality', 'draft']);
const oneOf = (list, v, dflt) => (list.includes(v) ? v : dflt);

/** A value the host refuses (400): an unknown image profile / mode is an error, not a default. */
class InvalidImageProfileError extends Error {
    constructor(field, list) { super(`${field}: ${list.join(' | ')}`); this.code = 'invalid_image_profile'; this.status = 400; this.details = { field, allowed: list }; }
}
/** §2.3: the profile does not change under a running image command (it would draw the book with two models). */
class ImageProfileBusyError extends Error {
    constructor(commandId) { super('images of this book are being generated — wait for the end or stop the generation'); this.code = 'image_profile_busy'; this.status = 409; this.details = { command_id: commandId }; }
}

function normalize(raw) {
    if (!raw) return { ...DEFAULTS };
    let obj = raw;
    if (typeof raw === 'string') {
        try { obj = JSON.parse(raw); } catch { obj = {}; }
    }
    return {
        audio_enabled: obj.audio_enabled !== false,
        image_enabled: obj.image_enabled !== false,
        video_enabled: obj.video_enabled !== false,

        chunk_size: _clampInt(obj.chunk_size, 1, 5, DEFAULTS.chunk_size),

        analysis_mode: _clampAnalysisMode(obj.analysis_mode),
        analysis_parallelism: _clampInt(obj.analysis_parallelism, 1, 8, DEFAULTS.analysis_parallelism),
        imagined_passports: obj.imagined_passports !== false,

        image_profile: oneOf(IMAGE_PROFILES, obj.image_profile, DEFAULTS.image_profile),
        image_reference_mode: oneOf(IMAGE_REFERENCE_MODES, obj.image_reference_mode, DEFAULTS.image_reference_mode),

        audio_timeout_minutes: _clampInt(obj.audio_timeout_minutes, 5, 120, DEFAULTS.audio_timeout_minutes),
        image_timeout_minutes: _clampInt(obj.image_timeout_minutes, 5, 120, DEFAULTS.image_timeout_minutes),
        video_timeout_minutes: _clampInt(obj.video_timeout_minutes, 10, 180, DEFAULTS.video_timeout_minutes),
    };
}

function _clampAnalysisMode(value) {
    if (value === ANALYSIS_MODES.PARALLEL) return ANALYSIS_MODES.PARALLEL;
    return ANALYSIS_MODES.SEQUENTIAL;
}

function _clampInt(value, min, max, fallback) {
    const n = parseInt(value, 10);
    if (isNaN(n)) return fallback;
    return Math.max(min, Math.min(max, n));
}

/**
 * Per-book layer config: the PG row (normalized), else DEFAULTS (nothing
 * written). PG errors propagate (fail loud).
 */
async function get(a, b) {
    const bookId = _bookIdArg(a, b);
    if (!bookId) return { ...DEFAULTS };
    const stored = await repo().getConfig(bookId);
    return stored ? normalize(stored) : { ...DEFAULTS };
}

/**
 * Initial value of an imported .vbook (book.layer_config of the archive): the
 * PG row is created when the book has none (ON CONFLICT DO NOTHING — an
 * existing row wins). @returns {Promise<object|null>} the stored config, null
 * when the book is not registered in PG (no books row) or there is no value.
 */
async function seed(bookId, raw) {
    if (!bookId || !raw || typeof raw !== 'object') return null;
    try {
        const stored = await repo().insertIfMissing(bookId, normalize(raw));
        return stored ? normalize(stored) : normalize(await repo().getConfig(bookId));
    } catch (err) {
        if (err.code === repo().FOREIGN_KEY_VIOLATION) return null;
        throw err;
    }
}

/** A book without a books row cannot keep a layer config (PG only, решение 22). */
class BookNotRegisteredError extends Error {
    constructor(bookId) {
        super(`book ${bookId} is not registered — its layer config cannot be stored`);
        this.code = 'book_not_registered';
    }
}

function _merge(current, partial) {
    return {
        audio_enabled: partial.audio_enabled !== undefined ? !!partial.audio_enabled : current.audio_enabled,
        image_enabled: partial.image_enabled !== undefined ? !!partial.image_enabled : current.image_enabled,
        video_enabled: partial.video_enabled !== undefined ? !!partial.video_enabled : current.video_enabled,

        chunk_size: partial.chunk_size !== undefined
            ? _clampInt(partial.chunk_size, 1, 5, current.chunk_size)
            : current.chunk_size,

        analysis_mode: partial.analysis_mode !== undefined
            ? _clampAnalysisMode(partial.analysis_mode)
            : current.analysis_mode,
        analysis_parallelism: partial.analysis_parallelism !== undefined
            ? _clampInt(partial.analysis_parallelism, 1, 8, current.analysis_parallelism)
            : current.analysis_parallelism,
        // only a boolean changes the flag (a stray value keeps the current one)
        imagined_passports: typeof partial.imagined_passports === 'boolean'
            ? partial.imagined_passports
            : current.imagined_passports !== false,

        image_profile: partial.image_profile !== undefined ? partial.image_profile : current.image_profile,
        image_reference_mode: partial.image_reference_mode !== undefined ? partial.image_reference_mode : current.image_reference_mode,

        audio_timeout_minutes: partial.audio_timeout_minutes !== undefined
            ? _clampInt(partial.audio_timeout_minutes, 5, 120, current.audio_timeout_minutes)
            : current.audio_timeout_minutes,

        image_timeout_minutes: partial.image_timeout_minutes !== undefined
            ? _clampInt(partial.image_timeout_minutes, 5, 120, current.image_timeout_minutes)
            : current.image_timeout_minutes,

        video_timeout_minutes: partial.video_timeout_minutes !== undefined
            ? _clampInt(partial.video_timeout_minutes, 10, 180, current.video_timeout_minutes)
            : current.video_timeout_minutes,
    };
}

/**
 * Atomic partial update: one transaction, serialized per book by an advisory
 * lock (two concurrent set() on different fields both survive). Base for the
 * merge = the PG row, else DEFAULTS. A book without a books row → throws
 * BookNotRegisteredError (code book_not_registered): PG is the only store.
 */
async function set(a, b, c) {
    const [bookId, partial] = typeof a === 'string' ? [a, b] : [b, c];
    if (!bookId) return { ...DEFAULTS };
    const p = partial || {};
    if (p.image_profile !== undefined && !IMAGE_PROFILES.includes(p.image_profile)) throw new InvalidImageProfileError('image_profile', IMAGE_PROFILES);
    if (p.image_reference_mode !== undefined && !IMAGE_REFERENCE_MODES.includes(p.image_reference_mode)) throw new InvalidImageProfileError('image_reference_mode', IMAGE_REFERENCE_MODES);
    try {
        return await repo().update(
            bookId,
            (stored) => _merge(stored ? normalize(stored) : { ...DEFAULTS }, p),
            () => {},
            { guard: _profileGuard(bookId) });
    } catch (err) {
        if (err.code === repo().FOREIGN_KEY_VIOLATION) throw new BookNotRegisteredError(bookId);
        throw err;
    }
}

const _profileKey = (cfg) => (cfg.image_profile === 'reference' ? `reference/${cfg.image_reference_mode}` : 'passport');

/** 409 image_profile_busy when the effective profile / mode changes under an active image command. */
function _profileGuard(bookId) {
    return async (client, stored, next) => {
        if (_profileKey(normalize(stored)) === _profileKey(next)) return;
        // createCommand holds the books row FOR SHARE while it plans: after this lock no command is half-made
        await client.query('SELECT 1 FROM books WHERE book_id = $1 FOR UPDATE', [bookId]);
        const has = (await client.query(`SELECT to_regclass('gen_commands') AS t`)).rows[0];
        if (!has || !has.t) return;                       // orchestration v2 never started here
        const busy = (await client.query(
            `SELECT command_id FROM gen_commands
             WHERE book_id = $1 AND status = 'active' AND kind <> 'image_reference' AND 'image' = ANY(layers) LIMIT 1`, [bookId])).rows[0];
        if (busy) throw new ImageProfileBusyError(busy.command_id);
    };
}

/** {image_profile, image_reference_mode} of a book — what the image planner and the readiness use. */
async function getImageProfile(bookId) {
    const cfg = await get(bookId);
    return { image_profile: cfg.image_profile, image_reference_mode: cfg.image_reference_mode };
}

function isValidScope(value) {
    return Object.values(SCOPES).includes(value);
}

/**
 * Per-book VBook window size (scenes per pass) — the effective chunk size the
 * AI pipeline actually uses. Reads layer-config chunk_size (1..5) and falls
 * back to MAX_SCENES_PER_CHUNK when unset/unavailable. Single source of truth
 * shared by bootstrap._readChunkSize (what the pipeline processes) and the
 * /agent-status route (what the frontend progress counter displays) so the two
 * can never drift apart.
 */
async function getChunkSize(a, b) {
    const { MAX_SCENES_PER_CHUNK } = require('./agent-prompts');
    const bookId = _bookIdArg(a, b);
    try {
        if (bookId) {
            const cfg = await get(bookId);
            if (cfg && cfg.chunk_size >= 1 && cfg.chunk_size <= 5) {
                return cfg.chunk_size;
            }
        }
    } catch (_) { /* best-effort */ }
    return MAX_SCENES_PER_CHUNK;
}

module.exports = {
    SCOPES,
    ANALYSIS_MODES,
    DEFAULTS,
    get,
    set,
    normalize,
    isValidScope,
    getChunkSize,
    seed,
    BookNotRegisteredError,
    IMAGE_PROFILES,
    IMAGE_REFERENCE_MODES,
    getImageProfile,
    InvalidImageProfileError,
    ImageProfileBusyError,
};
