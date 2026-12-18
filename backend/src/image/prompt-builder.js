// ======================================================
// Image Prompt Builder
// ======================================================
// Builds image prompts from scene/unit/character data.
// Uses connectors for workflow node resolution.

const helpers = require('./helpers');
const charUtils = require('@animastor/generation').promptProfiles.characterUtils;
// VBook 4 (VBOOK_FORMAT_V4 §4a.5, §8.1): heroes are read through the runtime
// helpers, appearance ONLY through resolveHeroLook (scene look → chapter look →
// base passport, then scene.look_patch). This module keeps what is not look
// resolution: placeholder stripping and gluing the description.
const { passportHeroes } = require('@animastor/vbook-runtime/heroes.cjs');
const { resolveHeroLook } = require('@animastor/vbook-runtime/looks.cjs');
const pagesLib = require('@animastor/vbook-runtime/pages');
const assembly = require('@animastor/generation').promptProfiles.assemblyProfile;

function resolveRenderMode(scene, book) {
    if (scene?.visual?.render) {
        if (scene.visual.render === "none") return null;
        return scene.visual.render;
    }
    const globalRender = book?.manifest?.render?.mode;
    if (!globalRender || globalRender === "none") return null;
    return globalRender;
}

function resolveSceneLocation(scene) {
    if (!scene?.location) {
        return { id: null, environment: {} };
    }
    if (typeof scene.location === "string") {
        return { id: scene.location, environment: {} };
    }
    return {
        id: scene.location.id || null,
        environment: scene.location.environment || {},
    };
}

function buildCharacterPassport(p) {
    if (!p) return { appearance: "", clothing: "" };
    const appearance = p.appearance && !helpers.isPlaceholder(p.appearance) ? p.appearance : null;
    const clothing = p.clothes && !helpers.isPlaceholder(p.clothes) ? p.clothes : null;
    return { appearance: (appearance || "").trim(), clothing: (clothing || "").trim() };
}

/** unit.state as a { hero id: emotion } map, or null (absent / not a plain object). */
function unitStateMap(unit) {
    const st = unit && unit.state;
    return st && typeof st === 'object' && !Array.isArray(st) ? st : null;
}

// State of a hero in THIS frame: unit → scene → chapter (the most specific wins).
function resolveState(c, chapter, scene, unit) {
    const own = unitStateMap(unit)?.[c.id];
    return (
        (typeof own === 'string' && own.trim() ? own.trim() : "") ||
        scene?.state?.[c.id] ||
        chapter?.state?.[c.id] ||
        ""
    );
}

/**
 * The heroes of THIS frame (an image unit), not of the whole scene.
 *
 * VBook 5 has no unit.participants: the only structured per-unit hero list is
 * unit.state = { hero id: emotion }, which the visuals step writes for every
 * hero «actually present in the unit» (ai/rules/visuals.md «Character emotions
 * (unit.state)», animastor-docs architecture/VBOOK_BEHAVIOUR.md §3). So:
 *   - unit.state has keys → exactly those heroes (in scene.participants order,
 *     a key outside the scene list after them, in state order);
 *   - no / empty unit.state (books before behaviour, the fallback visuals, a
 *     unit nobody is in — indistinguishable on disk) → scene.participants, as before.
 * Never guessed from the prompt text.
 */
function resolveFrameParticipants(scenePayload, unit) {
    const sceneIds = Array.isArray(scenePayload?.participants) ? scenePayload.participants : [];
    const st = unitStateMap(unit);
    const unitIds = st ? Object.keys(st).filter((id) => typeof id === 'string' && id) : [];
    if (!unitIds.length) return sceneIds;
    const inUnit = new Set(unitIds);
    const inScene = new Set(sceneIds);
    return [
        ...sceneIds.filter((id) => inUnit.has(id)),
        ...unitIds.filter((id) => !inScene.has(id)),
    ];
}

function buildCharacters(scenePayload, unit, chapter, book, heroLine = null) {
    // The heroes of the frame (unit.state keys) or, without them, the scene
    // participants — see resolveFrameParticipants. A hero of the scene who is
    // not in this frame must not bring its passport into the frame's prompt.
    const participantIds = resolveFrameParticipants(scenePayload, unit);
    if (!participantIds.length) {
        return [];
    }

    // Heroes with a passport (the former book.characters). A participant is
    // taken ONLY by its exact hero id (owner's decision 18.11, VBook 4 step 4):
    // the fuzzy match by the first four letters of a name token is gone, the
    // same rule as video. An unknown id is a non-blocking warning of the book
    // (hero_issues `unknown_participant`), not a guess.
    const heroes = passportHeroes(book);
    const seen = new Set();
    const chars = participantIds
        .filter(id => (seen.has(id) ? false : (seen.add(id), true)))
        .map(id => heroes.find(c => c.id === id) || null)
        .filter(Boolean);

    if (!chars.length) return [];

    const result = [];
    for (const c of chars) {
        const look = resolveHeroLook(book, chapter, scenePayload, c.id);
        const { appearance, clothing } = buildCharacterPassport(look);
        const state = resolveState(c, chapter, scenePayload, unit);
        // the reference profile (image/reference-frame.js) writes the line of a hero with a picture itself
        const own = heroLine ? heroLine(c.id, { appearance, clothing, state }) : null;
        if (own) { result.push(own); continue; }
        let desc;
        if (appearance) {
            // appearance is a full description that may end with '.', so strip the
            // trailing punctuation before appending clothing to avoid "…expression., a suit".
            desc = clothing ? appearance.replace(/[\s.;:!?]+$/, '') : appearance;
            if (clothing) desc += ", " + clothing;
        } else {
            desc = c.name || c.id;
        }
        // The passport line is always followed by ", " in the final prompt (the
        // state, the next hero or the frame's own prompt): drop the trailing
        // punctuation of the description — "…leather shoes., thoughtful" → "…leather shoes, thoughtful".
        desc = desc.replace(/[\s.;:!?]+$/, '');
        const parts = [desc];
        if (state) parts.push(state);
        result.push(`${c.id}: ${helpers.cleanJoin(parts)}`);
    }
    return result;
}

function resolveImageField(unit, field) {
    return unit?.image?.[field];
}

function buildShotPrompt(unit) {
    const shot = resolveImageField(unit, 'shot');
    if (shot) {
        return `${shot.replace(/_/g, " ")} shot`;
    }
    // Safety net: the pipeline normally fills image.shot on every unit, but if
    // it is ever missing the wrapper must still emit a shot (and never silently
    // drop the section for a profile that assembles the full wrapper).
    return 'wide shot';
}

function resolveNegativePrompt(unit, scenePayload) {
    return resolveImageField(unit, 'negative')
        || scenePayload?.negative
        || scenePayload?.visual?.negative
        || scenePayload?.negative_prompt
        || scenePayload?.visual?.negative_prompt
        || '';
}

/**
 * Resolve visual style for a narrative IU.
 */
function resolveVisualStyle(iuPayload, scenePayload, bookPayload) {
    if (iuPayload?.image?.style) return iuPayload.image.style;
    if (scenePayload?.visual?.style) return scenePayload.visual.style;
    if (scenePayload?.style) return scenePayload.style;
    const renderStyle = bookPayload?.bible?.render_rules?.style;
    if (renderStyle) return renderStyle.replace(/_/g, ' ');
    return null;
}

/** VBook 5: the image unit of a page — the page object (page_id + kind + image.prompt). */
function isPagePayload(iuPayload) {
    return !!iuPayload && iuPayload.type === 'page'
        && typeof iuPayload.page_id === 'string' && typeof iuPayload.kind === 'string';
}

/**
 * The image prompt of a page (VBOOK_FORMAT_V5 §6.2, §6.5). `mode` — how the text
 * is drawn (image-ports: the page's text_rendering, else the image profile of the
 * book's language; the unit carries it as `text_mode`):
 *   overlay — the BACKGROUND (runtime pagePromptFor: no text block, the empty
 *             area of the text zone, «no text, no letters»), + quality when the
 *             prompt has none. The text never enters the prompt;
 *   model   — the model writes the text: the typography prompt with the current
 *             text (runtime pagePromptFor) + quality (when the prompt has no
 *             «image quality:») + «text on the page» (when the prompt does not
 *             mention the page text already) — the prompt of before 18.12.2026.
 */
function buildPagePrompt(page, mode = page && page.text_mode) {
    if (mode !== 'model') {
        let p = pagesLib.pagePromptFor(page, 'overlay');
        if (!/image quality\s*:/i.test(p)) p += `, image quality: ${(page.image && page.image.quality) || 'high detail, sharp focus'}`;
        return p;
    }
    // the prompt of before 18.12.2026: an auto prompt (the template of any zone / text) → the
    // template with the CURRENT text (a text edit no longer rebuilds the stored prompt); a
    // person's prompt as it is — only a text block of an older text is cut off
    const pageText0 = String(page.text || '').trim().replace(/"/g, "'");
    let stored = String((page.image && page.image.prompt) || '').trim();
    if (pagesLib.isAutoPagePrompt(page)) stored = pagesLib.pagePrompt(page.kind, page.text || '', page.style);
    else if (pageText0 && !promptMentionsPageText(stored, pageText0)) stored = pagesLib.stripPageTextBlock(stored);
    const directPrompt = stored.trim();
    const instructionParts = [];
    if (directPrompt) instructionParts.push(directPrompt);
    // Only a REAL quality spec ("image quality: …") suppresses the default —
    // the word alone (e.g. "no image quality degradation") must not.
    if (!/image quality\s*:/i.test(directPrompt)) {
        instructionParts.push(`image quality: ${(page.image && page.image.quality) || 'high detail, crisp lettering, sharp focus'}`);
    }
    let finalPrompt = helpers.cleanJoin(instructionParts);
    const pageText = pageText0;
    if (pageText && !promptMentionsPageText(directPrompt, pageText)) {
        finalPrompt += `. text on the page: "${pageText.slice(0, 300)}"`;
    }
    return finalPrompt || 'book page typography';
}

/**
 * Try to find matching location by scanning the direct prompt text.
 */
function resolveLocationFromPrompt(directPrompt, locations) {
    if (!directPrompt || !locations) return null;
    const prompt = directPrompt.toLowerCase();
    const normalizedPrompt = helpers.normalizeForMatch(directPrompt);
    const promptWords = normalizedPrompt.split(/\s+/).filter(Boolean);

    const entries = Object.entries(locations);
    let bestMatch = null;
    let bestScore = 0;

    for (const [locId, locData] of entries) {
        const namesToCheck = [
            locId.replace(/_/g, ' ').toLowerCase(),
            locId.toLowerCase(),
        ];
        for (const name of namesToCheck) {
            if (name && name.length >= 4 && prompt.includes(name)) {
                return { id: locId, data: locData, matchType: 'exact' };
            }
        }

        const candidates = [
            helpers.normalizeForMatch(locId),
            helpers.normalizeForMatch(locData.description),
        ];
        for (const candidate of candidates) {
            if (!candidate || candidate.length < 3) continue;
            const candidateWords = candidate.split(/\s+/).filter(Boolean);
            const score = helpers.wordOverlapScore(promptWords, candidateWords);
            if (score > bestScore) {
                bestScore = score;
                bestMatch = { id: locId, data: locData, matchType: 'word_overlap', score };
            }
        }
    }

    if (bestMatch && bestScore >= 0.25) {
        return bestMatch;
    }
    return null;
}

// Does a prompt already mention the page text? Token-based containment check
// (normalized, order/punctuation-tolerant) so the page text is never
// injected twice when the AI or a creation site already put it into image.prompt.
function promptMentionsPageText(promptText, pageText) {
    const p = helpers.normalizeForMatch(promptText);
    const t = helpers.normalizeForMatch(pageText);
    if (!p || !t) return false;
    // Skip 1-char tokens (digits/letters): a bare "1" or "a" matches inside
    // unrelated words and could wrongly suppress the injection. The header
    // number rides along with its keyword token ("Глава 1" → "glava").
    const tokens = t.split(/\s+/).filter(w => w.length >= 2);
    if (tokens.length === 0) return false;
    return tokens.every(w => p.includes(w));
}

// ======================================================
// Final image prompt assembly — driven by the selected ASSEMBLY PROFILE.
//
// The ORDER of sections, the SUPPRESSED sections, and the DEFAULTS (quality,
// negative base) come from ai/profiles/{type}/{profileName}.json, resolved by
// assembly-profile.resolveAssembly(). With no profile configured the built-in
// default applies — the pipeline's baseline "general → specific" order:
//
//   1. Global context:  render mode → visual style → country → epoch →
//                       location description → time/season/weather/mood →
//                       lighting → atmosphere
//   2. Shot:            before the objects — the frame is chosen first
//   3. Characters:      ONE semantic block per participant
//   4. Action / spatial:the AI-authored unit.image.prompt — the CORE written
//                       by the agent (inserted as a block)
//   5. Fine details:    image quality LAST
//
// Division of labor: the agent writes ONLY the core sentence (directPrompt);
// the wrapper assembles every other section from structured fields (image.shot,
// image.style) and the environment (time/season/weather/mood/lighting) plus
// character passports. suppressSections is an OPTIONAL per-profile mechanism —
// currently no image profile suppresses anything (qwen-image used to suppress
// style/lighting/mood/shot on the assumption the skill made the agent write
// them itself; that assumption was dropped because it silently lost data).
//
// NOTE: pages (VBook 5 §6.2) assemble via a separate, simpler branch
// (buildPagePrompt) and are NOT profile-driven.
// ======================================================

// One emitter per assembly section name. Each receives the build context (see
// buildSectionCtx) plus the resolved profile defaults, and returns a string,
// an array of strings, or null.
const IMAGE_SECTIONS = {
    renderMode: ({ renderMode }) => (renderMode ? `style ${renderMode.replace(/_/g, " ")}` : null),
    visualStyle: ({ visualStyle }) => visualStyle || null,
    country: ({ env, bookPayload }) => (env?.country || bookPayload?.bible?.country) || null,
    epoch: ({ env, bookPayload }) => (env?.epoch || bookPayload?.bible?.epoch) || null,
    location: ({ loc }) => loc?.description || null,
    time: ({ env }) => env?.time || null,
    season: ({ env }) => env?.season || null,
    weather: ({ env }) => env?.weather || null,
    mood: ({ env }) => env?.mood || null,
    lighting: ({ iuPayload, scenePayload, env }) =>
        resolveImageField(iuPayload, 'lighting')
        || scenePayload?.visual?.lighting
        || env?.lighting
        || null,
    atmosphere: ({ env }) => env?.atmosphere || null,
    shot: ({ iuPayload }) => buildShotPrompt(iuPayload),
    characters: ({ scenePayload, iuPayload, chapterPayload, bookPayload, heroLine }) =>
        buildCharacters(scenePayload, iuPayload, chapterPayload, bookPayload, heroLine),
    directPrompt: ({ directPrompt, bookPayload }) =>
        directPrompt ? charUtils.normalizeCharacterRefs(directPrompt, passportHeroes(bookPayload)) : null,
    quality: ({ iuPayload, scenePayload, defaults }) => {
        if (resolveImageField(iuPayload, 'quality')) return `image quality: ${resolveImageField(iuPayload, 'quality')}`;
        if (scenePayload?.visual?.quality) return `image quality: ${scenePayload.visual.quality}`;
        return defaults.quality || 'image quality: highly detailed, sharp focus';
    },
};

function buildSectionCtx(iuPayload, scenePayload, chapterPayload, bookPayload) {
    const directPrompt = resolveImageField(iuPayload, 'prompt');
    const renderMode = resolveRenderMode(scenePayload, bookPayload);
    const visualStyle = resolveVisualStyle(iuPayload, scenePayload, bookPayload);
    const resolvedLocation = resolveSceneLocation(scenePayload);
    // Location environment is a global template — the scene environment
    // overrides it per-field (same pattern as character passports).
    // buildImagePrompt only sees the merged result.
    const env = {
        ...(bookPayload?.locations?.[resolvedLocation.id]?.environment || {}),
        ...(resolvedLocation.environment || {}),
    };
    let loc = bookPayload?.locations?.[resolvedLocation.id];
    if (!loc && directPrompt && bookPayload?.locations) {
        const matched = resolveLocationFromPrompt(directPrompt, bookPayload.locations);
        if (matched) loc = matched.data;
    }
    return { iuPayload, scenePayload, chapterPayload, bookPayload, directPrompt, renderMode, visualStyle, env, loc };
}

/** What the frame itself says (its own prompt, the place, the atmosphere) — searched for people who are not references. */
function frameText(iuPayload, scenePayload, chapterPayload, bookPayload) {
    const ctx = buildSectionCtx(iuPayload, scenePayload, chapterPayload, bookPayload);
    return [ctx.directPrompt, ctx.loc?.description, ctx.env?.atmosphere, ctx.env?.mood].filter((x) => typeof x === 'string').join('\n');
}

function buildImagePrompt(iuPayload, scenePayload, chapterPayload, bookPayload, options = {}) {
    if (!bookPayload) {
        helpers.error("buildImagePrompt: bookPayload is undefined");
        return "cinematic illustration";
    }

    // VBook 5 §6.2: a page (cover, part title, epigraph, chapter title) — the
    // image unit is the page itself (orchestration-v2/image-ports: unit_key
    // 'page'). The stored page.image.prompt is SELF-CONTAINED (runtime
    // pages.cjs pagePrompt: page kind, style, layout + the delimited page
    // text), so this branch is a passthrough without profiles, passports or
    // environment. Two safety nets for an edited prompt: a missing quality
    // line and a missing page-text block are appended (same wording as the
    // runtime). No render mode — the page style already lives in the prompt.
    if (isPagePayload(iuPayload)) return buildPagePrompt(iuPayload);

    const assemblyCfg = assembly.resolveAssembly('image', options.profile);
    const ctx = {
        ...buildSectionCtx(iuPayload, scenePayload, chapterPayload, bookPayload),
        defaults: assemblyCfg.defaults,
        heroLine: options.heroLine || null,
    };

    const parts = [];
    for (const sectionName of assemblyCfg.sections) {
        if (assemblyCfg.suppress.has(sectionName)) continue;
        const emit = IMAGE_SECTIONS[sectionName];
        if (!emit) continue; // unknown section name → skip safely (forward compat)
        const value = emit(ctx);
        if (Array.isArray(value)) parts.push(...value.filter(Boolean));
        else if (value) parts.push(value);
    }

    const finalPrompt = helpers.cleanJoin(parts);
    return finalPrompt || 'cinematic illustration';
}

function buildIUImageWorkflow(iuPayload, scenePayload, chapterPayload, bookPayload) {
    const renderMode = iuPayload.render || scenePayload.render || bookPayload.render?.mode || 'standard';
    const baseNegative = assembly.resolveAssembly('image').defaults.negativeBase || 'blurry, low quality, artifacts';
    const customNegative = resolveNegativePrompt(iuPayload, scenePayload);

    return {
        workflow: 'img-qwen-image',
        render_mode: renderMode,
        prompt: buildImagePrompt(iuPayload, scenePayload, chapterPayload, bookPayload),
        negative_prompt: customNegative ? `${customNegative}, ${baseNegative}` : baseNegative,
        scene: scenePayload,
        iu: iuPayload,
        chapter: chapterPayload,
        book: bookPayload,
    };
}

function generateIUImageWorkflow(unit, scenePayload, chapterPayload, bookPayload) {
    const renderMode = unit.render || scenePayload.render || bookPayload.render?.mode;
    if (renderMode === 'none') return null;

    const baseNegative = assembly.resolveAssembly('image').defaults.negativeBase || 'blurry, low quality, artifacts';
    const customNegative = resolveNegativePrompt(unit, scenePayload);

    return {
        workflow: 'img-qwen-image',
        render_mode: renderMode,
        prompt: buildImagePrompt(unit, scenePayload, chapterPayload, bookPayload),
        negative_prompt: customNegative ? `${customNegative}, ${baseNegative}` : baseNegative,
        unit_id: unit.id,
        scene: scenePayload,
        iu: unit,
        chapter: chapterPayload,
        book: bookPayload,
    };
}

module.exports = {
    resolveRenderMode,
    resolveSceneLocation,
    buildCharacterPassport,
    resolveState,
    resolveFrameParticipants,
    buildCharacters,
    buildShotPrompt,
    resolveNegativePrompt,
    resolveVisualStyle,
    resolveLocationFromPrompt,
    buildImagePrompt,
    frameText,
    buildPagePrompt,
    isPagePayload,
    buildIUImageWorkflow,
    generateIUImageWorkflow,
};
