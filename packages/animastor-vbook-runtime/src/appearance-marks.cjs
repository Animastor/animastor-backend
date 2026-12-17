// ======================================================
// appearance-marks — soften the marks image models enlarge
// ======================================================
// The passport `appearance` is injected into EVERY image and video prompt.
// Spike 2 (reports/2026-12-10/image-refs-spike-2.md §3.3) showed that some
// formulations are taken literally and amplified: "a faint vertical crease
// between the brows" became a red vertical scar on the forehead (2512 and
// Edit-2511 with Lightning). The cause is data, not the model, so the analysis
// output is rewritten by RULES here — never by an LLM.
//
// This mirrors the voice cleanup (voice.js, CLEANUP_RULES_VERSION): a pure,
// deterministic, English-only function over the text the analysis returned.
// It is applied at the passport write barrier (lazy-book/create.js), before
// the text becomes hero.passport.appearance, and to the analysis-written look
// fields (scene.look_patch, hero.looks via the editor API).
//
// What is softened (the list is RULES below):
//   • ONLY a crease / furrow / line between or above the brows →
//     "slight frown lines" — the formulation that produced the scar.
//
// Wrinkles are deliberately NOT touched (v2): they are a sign of age, and
// softening them rejuvenates old heroes ("an old man with deep wrinkles" must
// stay old). Scars lose only the intensifier that inflates the picture (deep,
// angry, raw, red, ugly, disfiguring, prominent); length and shape (long,
// jagged, thin, across the cheek …) are kept, so a scar never becomes a
// generic "faint scar". Moles / birthmarks keep their colour: only size /
// prominence words (large, big, huge, prominent, noticeable, conspicuous,
// raised, bulging) become "small", so "a large dark mole" is "a small dark
// mole" and a plain "dark mole" is left exactly as the text gave it.
//
// Fields whose provenance origin is "user" are never rewritten (the user
// edited them on purpose; VBOOK_FORMAT_V4 §4). A mark that is already mild
// ("a small mole", "a thin pale scar", "slight frown lines") is left alone.
// Nothing is removed and no mark is invented: only the dangerous wording
// changes. Rule changes bump MARK_RULES_VERSION.

'use strict';

const MARK_RULES_VERSION = 2;

const BROW_INTENSITY = 'faint|slight|deep|prominent|pronounced|sharp|heavy|strong|harsh|dramatic|striking|vertical';
const SCAR_INTENSIFIER = 'deep|angry|raw|red|ugly|disfiguring|prominent';
const MOLE_SIZE = 'large|big|huge|prominent|noticeable|conspicuous|raised|bulging';
// Words between the size word and the noun that describe the mark itself and
// must survive the rewrite ("a large dark mole" → "a small dark mole").
const MOLE_KEEP = 'dark|black|brown|red|reddish|round|protruding|flat';

const RULES = [
    {
        id: 'brow_crease',
        description: 'a crease / furrow / line between or above the brows → slight frown lines',
        re: new RegExp(
            `\\b(?:a\\s+|an\\s+|the\\s+)?`
            + `(?:(?:${BROW_INTENSITY})\\s+){0,2}`
            // already "frown lines" — a mild formulation, leave it alone
            + `(?<!frown\\s)(?:crease|furrow|line)s?\\s+(?:between|above)\\s+`
            + `(?:the|his|her|their)\\s+(?:brows|eyebrows)\\b`,
            'giu',
        ),
        to: () => 'slight frown lines',
    },
    {
        id: 'scar_intensifier',
        description: 'a deep / angry / red / prominent scar → a scar (length and shape stay)',
        re: new RegExp(`\\b(?:(?:${SCAR_INTENSIFIER})\\s+){1,3}(scars?)\\b`, 'giu'),
        to: (_match, groups) => groups[0],
    },
    {
        id: 'mole_size',
        description: 'a large / prominent … mole or birthmark → a small one (colour stays)',
        re: new RegExp(
            `\\b(?:${MOLE_SIZE})\\s+(?:(?:(?:${MOLE_KEEP})\\s+){1,2})?(moles?|birthmarks?)\\b`,
            'giu',
        ),
        to: (match, groups) => {
            const noun = groups[0];
            const kept = match
                .slice(0, match.length - noun.length)
                .trim()
                .split(/\s+/)
                .filter((w) => !new RegExp(`^(?:${MOLE_SIZE})$`, 'i').test(w))
                .join(' ');
            return kept ? `small ${kept} ${noun}` : `small ${noun}`;
        },
    },
];

/**
 * Soften the mark formulations of an appearance text.
 *
 * @param {string} text
 * @param {{ origin?: string }} [options]  origin "user" → the text is returned as is
 * @returns {{appearance: string, changed: string[], rules_version: number}}
 *   `changed` — the fragments that were rewritten (in the order they changed).
 */
function cleanAppearanceMarks(text, options = {}) {
    const source = typeof text === 'string' ? text : '';
    if (!source.trim() || (options && options.origin === 'user')) {
        return { appearance: source, changed: [], rules_version: MARK_RULES_VERSION };
    }
    let out = source;
    const changed = [];
    for (const rule of RULES) {
        out = out.replace(rule.re, (match, ...rest) => {
            const groups = rest.slice(0, -2);
            const offset = rest[rest.length - 2];
            const whole = rest[rest.length - 1];
            const next = rule.to(match, groups, offset, whole);
            if (next !== match) changed.push(match);
            return next;
        });
    }
    if (changed.length > 0) {
        out = out
            .replace(/\s{2,}/g, ' ')
            .replace(/\s+([,.;:!?])/g, '$1')
            // "an angry red scar" → "an scar": the article follows the new word
            .replace(/(^|[^\p{L}])(a|an)(\s+)(\p{L})/giu, (m, lead, art, sp, next) => {
                const wantAn = /[aeiou]/i.test(next);
                const isAn = art.toLowerCase() === 'an';
                if (wantAn === isAn) return m;
                const fixed = wantAn ? 'an' : 'a';
                const cased = art[0] === art[0].toUpperCase() ? fixed[0].toUpperCase() + fixed.slice(1) : fixed;
                return lead + cased + sp + next;
            })
            // a rewrite may land at the start of a sentence: "…; a faint
            // crease … ." → "… . Slight frown lines …"
            .replace(/(^|[.!?]\s+)(\p{Ll})/gu, (m, lead, ch) => lead + ch.toUpperCase())
            .trim();
    }
    return { appearance: out, changed, rules_version: MARK_RULES_VERSION };
}

/**
 * Apply the rules to one look's fields (VBOOK_FORMAT_V4 §4a.2).
 *
 * A look written by the analysis carries no provenance and is cleaned like a
 * passport; a look field with origin "user" is left alone. The returned look
 * records which rule version produced its appearance.
 *
 * @param {{fields?: object, provenance?: object}} look
 * @returns {{look: object, changed: string[]}}
 */
function cleanLook(look) {
    if (!look || typeof look !== 'object' || Array.isArray(look)) return { look, changed: [] };
    const fields = look.fields && typeof look.fields === 'object' && !Array.isArray(look.fields)
        ? { ...look.fields }
        : null;
    let changed = [];
    if (fields && typeof fields.appearance === 'string') {
        const origin = look.provenance && look.provenance.appearance && look.provenance.appearance.origin;
        const result = cleanAppearanceMarks(fields.appearance, { origin });
        if (result.changed.length > 0) fields.appearance = result.appearance;
        changed = result.changed;
    }
    return {
        look: {
            ...look,
            ...(fields ? { fields } : {}),
            appearance_rules_version: MARK_RULES_VERSION,
        },
        changed,
    };
}

// ── asymmetric marks: «проверьте приметы» (IMAGE_REFERENCES.md Р25) ──────
const MARK_NOUN = /\b(?:moles?|birthmarks?|beauty\s+(?:mark|spot)s?|scars?|scarred|tattoos?|eye\s?patch(?:es)?|burn\s+marks?|port-wine\s+stains?|heterochromia|notch(?:ed)?|piercings?|limp)\b/iu;
const ONE_SIDED = /\b(?:left|right)\b(?!\s+(?:amount|age|size))|\b(?:one|missing)\s+(?:eye|eyebrow|ear|cheek|tooth|arm|hand)\b|\bone[-\s]eyed\b/iu;
const HERO_SIDE = /\b(?:his|her|their|its)\s+(left|right)\b/iu;

/**
 * The marks of an appearance a picture may put on the wrong side: a mole, a scar, a tattoo …, or
 * anything said to be on the left / right. The face check does not see them — a person compares
 * the portrait with the text.
 * @returns {{text:string, side:'left'|'right'|null, side_clear:boolean}[]} text — the fragment;
 *          side_clear — the side is told from the hero («her left cheek», not «the left cheek»)
 */
function asymmetricMarks(appearance) {
    return String(appearance == null ? '' : appearance)
        .split(/[,.;]+|\s+(?:and|with)\s+(?=(?:an?|the|one)\b)/iu)
        .map((s) => s.trim().replace(/^(?:and|with)\s+/iu, ''))
        .filter((s) => MARK_NOUN.test(s) || ONE_SIDED.test(s))
        .map((text) => {
            const own = HERO_SIDE.exec(text);
            const any = own || /\b(left|right)\b/iu.exec(text);
            return { text, side: any ? any[1].toLowerCase() : null, side_clear: !!own };
        });
}

module.exports = {
    asymmetricMarks,
    MARK_RULES_VERSION,
    RULES,
    cleanAppearanceMarks,
    cleanLook,
};
