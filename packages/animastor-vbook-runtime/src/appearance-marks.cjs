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
// the text becomes hero.passport.appearance.
//
// What is softened (the list is RULES below):
//   • a crease / furrow / line between the brows → "slight frown lines" — the
//     formulation that produced the scar;
//   • intensity words on wrinkles / lines / creases / furrows / folds
//     (deep, prominent, pronounced, sharp, heavy, strong, harsh, dramatic,
//     striking) → "faint …";
//   • "deeply / heavily / sharply lined|wrinkled" → "lightly …";
//   • intensity on scars (jagged, raised, disfiguring, prominent, deep, large,
//     big, huge, long, dark, angry, raw, red, ugly) → "faint …";
//   • intensity on moles / birthmarks (large, big, huge, dark, black, raised,
//     bulging, prominent, noticeable, conspicuous) → "small …";
//   • bare "wrinkles" → "faint lines".
// A mark that is already mild ("a thin pale scar", "a small mole", "faint
// lines", "laugh lines") is left alone. Nothing is removed and no mark is
// invented: only the dangerous wording changes. Rule changes bump
// MARK_RULES_VERSION.

'use strict';

const MARK_RULES_VERSION = 1;

const INTENSITY_LINE = 'deep|prominent|pronounced|sharp|heavy|strong|harsh|dramatic|striking';
const INTENSITY_SCAR = 'jagged|raised|disfiguring|prominent|deep|large|big|huge|long|dark';
const SCAR_COLOUR = 'angry|raw|red|ugly';
const INTENSITY_MOLE = 'large|big|huge|dark|black|raised|bulging|prominent|noticeable|conspicuous';
const MOLE_EXTRA = 'large|big|huge|dark|black|raised|round|protruding';

const RULES = [
    {
        id: 'brow_crease',
        description: 'a crease / furrow / line between the brows → slight frown lines',
        re: new RegExp(
            `\\b(?:a\\s+|an\\s+|the\\s+)?`
            + `(?:(?:faint|slight|${INTENSITY_LINE}|vertical)\\s+){0,2}`
            // already "frown lines" — a mild formulation, leave it alone
            + `(?<!frown\\s)(?:crease|furrow|line)s?\\s+(?:between|above)\\s+`
            + `(?:the|his|her|their)\\s+(?:brows|eyebrows)\\b`,
            'giu',
        ),
        to: () => 'slight frown lines',
    },
    {
        id: 'intense_lines',
        description: 'deep / prominent / sharp … wrinkles, lines, creases, furrows, folds → faint …',
        re: new RegExp(`\\b(?:${INTENSITY_LINE})\\s+(wrinkles?|lines?|creases?|furrows?|folds?)\\b`, 'giu'),
        to: (_match, groups) => `faint ${groups[0]}`,
    },
    {
        id: 'deeply_lined',
        description: 'deeply / heavily / sharply lined or wrinkled → lightly …',
        re: /\b(?:deeply|heavily|sharply)\s+(lined|wrinkled)\b/giu,
        to: (_match, groups) => `lightly ${groups[0]}`,
    },
    {
        id: 'intense_scar',
        description: 'a prominent / jagged / angry red … scar → a faint scar',
        re: new RegExp(
            `\\b(?:(?:${SCAR_COLOUR}|${INTENSITY_SCAR})\\s+){1,2}(scars?)\\b`,
            'giu',
        ),
        to: (_match, groups) => `faint ${groups[0]}`,
    },
    {
        id: 'intense_mole',
        description: 'a large / dark / raised … mole or birthmark → a small one',
        re: new RegExp(
            `\\b(?:${INTENSITY_MOLE})(?:\\s+(?:${MOLE_EXTRA}))?\\s+(moles?|birthmarks?)\\b`,
            'giu',
        ),
        to: (_match, groups) => `small ${groups[0]}`,
    },
    {
        id: 'bare_wrinkles',
        description: 'bare "wrinkles" → "faint lines"',
        re: /\bwrinkles?\b/giu,
        to: (match, _groups, offset, text) => {
            const before = text.slice(Math.max(0, offset - 8), offset).toLowerCase();
            return /(?:faint|slight|fine|light|soft)\s$/.test(before) ? match : 'faint lines';
        },
    },
];

/**
 * Soften the mark formulations of an appearance text.
 *
 * @param {string} text
 * @returns {{appearance: string, changed: string[], rules_version: number}}
 *   `changed` — the fragments that were rewritten (in the order they changed).
 */
function cleanAppearanceMarks(text) {
    if (typeof text !== 'string' || !text.trim()) {
        return { appearance: typeof text === 'string' ? text : '', changed: [], rules_version: MARK_RULES_VERSION };
    }
    let out = text;
    const changed = [];
    for (const rule of RULES) {
        out = out.replace(rule.re, (match, ...rest) => {
            const groups = rest.slice(0, -2);
            const offset = rest[rest.length - 2];
            const source = rest[rest.length - 1];
            const next = rule.to(match, groups, offset, source);
            if (next !== match) changed.push(match);
            return next;
        });
    }
    if (changed.length > 0) {
        out = out
            .replace(/\s{2,}/g, ' ')
            .replace(/\s+([,.;:!?])/g, '$1')
            // "an angry red scar" → "an faint scar": the article follows the new word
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

module.exports = {
    MARK_RULES_VERSION,
    RULES,
    cleanAppearanceMarks,
};
