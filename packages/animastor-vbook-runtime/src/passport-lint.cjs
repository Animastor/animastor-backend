// ======================================================
// passport-lint — a passport is the hero's PERMANENT look (VBOOK_FORMAT_V4 §4)
// ======================================================
// The passport (appearance + clothes) is injected into EVERY frame of the book
// as "<id>: appearance, clothes". A phrase that belongs to one moment — a pose,
// a place, furniture or a screen, an object in the hands, the emotion of the
// moment, a work attribute — then pulls every frame towards that moment (a hero
// "stooped from sitting at screens" keeps sitting at screens while he flies).
//
// lintPassport({ appearance, clothes }) → [{ field, fragment, match, kind }]
//   kind: pose | place | object_in_hands | momentary_emotion | work_attribute
//   fragment: the sentence (between . ; ! ? and brackets) that holds the match
//
// Pure, deterministic, English only (the passport is English — §4). It ONLY
// reports: nothing is cut or rewritten (owner's decision 01.12); the loaders
// turn the findings into a non-blocking hero_issues warning
// `passport_situational`.
//
// The dictionaries match whole words and phrases. A hyphen is part of a word,
// so "stand-up collar", "table-flat", "long-standing" never match "stand",
// "table", "standing". Known permanent phrases are excluded explicitly
// ("laugh lines", "smile lines", "frown line", "reading glasses",
// "walking cane", "a habitual frown", "stands out" …).

'use strict';

const KINDS = Object.freeze(['pose', 'place', 'object_in_hands', 'momentary_emotion', 'work_attribute']);
const FIELDS = Object.freeze(['appearance', 'clothes']);

// A word character for the boundaries: letters, digits, apostrophe, hyphen.
const W = "[A-Za-z0-9'\\u2019-]";
const PRON = '(?:his|her|their|its|one|a|the)';

// Each rule: kind, a source regexp (whole phrase), the fields it applies to,
// and optional `unless` — a regexp tested on the text right AFTER the match
// (`after`) or right BEFORE it (`before`); a hit there drops the match.
const RULES = [
    // ── pose / action ──
    { kind: 'pose', re: 'sitting|seated|sits|sat|perched' },
    { kind: 'pose', re: 'standing|stands|stood', unless: { after: /^\s+(?:out|apart)\b/i } },
    { kind: 'pose', re: 'leaning|leans|leaned|lying|reclining|reclines|lounging|sprawled|sprawling' },
    { kind: 'pose', re: 'crouching|crouched|kneeling|kneels|knelt|squatting|slouching|slouched|slumped' },
    { kind: 'pose', re: 'hunched over|bent over|bending over|bowed over|head bowed|head tilted|chin in hands?' },
    { kind: 'pose', re: '(?:arms|hands) (?:crossed|folded|clasped)|(?:crossed|folded) (?:arms|hands)' },
    { kind: 'pose', re: `hands? (?:in|on) ${PRON} (?:pockets?|hips?|lap|knees?)` },
    { kind: 'pose', re: 'walking|running|typing|gesturing|waving|pointing|dancing|hurrying',
        unless: { after: /^\s+(?:shoes?|sneakers?|trainers?|boots?|stick|cane|staff|shorts|jacket|gear|suit)\b/i } },
    { kind: 'pose', re: 'reading|writing',
        unless: { after: /^\s+(?:glasses|spectacles)\b/i } },
    { kind: 'pose', re: '(?:staring|gazing|peering|glancing|looking) (?:at|into|down at|up at|out of|over)' },
    { kind: 'pose', re: 'from (?:long )?(?:hours|years) (?:of|at|over|in front of)' },

    // ── place, furniture, equipment ──
    { kind: 'place', re: 'desks?|tables?|chairs?|armchairs?|sofas?|couch(?:es)?|benches|bench|beds?|counters?' },
    { kind: 'place', re: 'computers?|laptops?|screens?|monitors?|keyboards?|terminals?|workstations?' },
    { kind: 'place', re: 'offices?|cubicles?|workplace|classroom|laboratory|lab|kitchen|cockpit',
        unless: { after: /^\s+(?:coat|shirt|clothes|attire|wear|suit)\b/i } },
    { kind: 'place', re: 'at work|on duty|behind the wheel|in front of (?:a|the) (?:\\w+ )?(?:mirror|camera|window)' },

    // ── an object in the hands ──
    { kind: 'object_in_hands', re: 'holding|holds|clutching|clutches|gripping|grips|grasping|cradling|carrying|carries|clasping',
        unless: {
            // "carries himself upright", "carries a faint scar", "carrying extra weight"
            after: /^\s+(?:himself|herself|themselves|oneself|(?:a|an|the)\s+(?:faint|slight|permanent|small|thin|deep|old)\b|traces?|marks?|scars?|weight|extra|years)\b/i,
            // "his expression carries", "a face that holds"
            before: /\b(?:expression|face|features|look|gaze|eyes|skin|voice|bearing|posture|frame|body)\s+(?:that\s+|which\s+|still\s+)?$/i,
        } },
    { kind: 'object_in_hands', re: `in ${PRON} (?:(?:left|right|free|other) )?hands?` },
    { kind: 'object_in_hands', re: '(?:cup|mug|glass|bottle|can) of|cigarette|cigar|smartphone|phone|tablet|clipboard|folder|newspaper' },

    // ── the emotion of a moment (appearance only: "calm colours" in clothes is a palette) ──
    { kind: 'momentary_emotion', fields: ['appearance'],
        re: 'weary|tired|exhausted|sleepy|drowsy|thoughtful|pensive|calm|attentive|focused|concentrated|absorbed|'
          + 'worried|anxious|nervous|tense|angry|furious|irritated|annoyed|sad|sorrowful|tearful|mournful|'
          + 'happy|cheerful|joyful|excited|amused|bored|surprised|startled|shocked|astonished|frightened|scared|'
          + 'afraid|puzzled|confused|curious|embarrassed|determined|distracted|dreamy|wistful|'
          + 'melancholy|melancholic|smiling|smiles|smile|grinning|grins|grin|laughing|laughs|frowning|frowns|frown|'
          + 'scowling|scowls|scowl|crying|weeping|blushing|squinting|sighing',
        unless: {
            // permanent facial features: "laugh lines", "a frown line", "smile wrinkles"
            after: /^[\s-]+(?:lines?|wrinkles?|creases?|furrows?|marks?)\b/i,
            // "a habitual frown", "a permanent squint", "resting stern face"
            before: /\b(?:habitual|permanent|perpetual|constant|resting|natural|faint permanent)\s+(?:\w+\s+){0,2}$/i,
        } },

    // ── work and plot attributes ──
    { kind: 'work_attribute',
        re: 'lanyards?|badges?|name ?tags?|id cards?|access cards?|key ?cards?|headsets?|earpieces?|'
          + 'uniforms?|scrubs|lab coats?|hard hats?|stethoscopes?|tool ?belts?|toolbox(?:es)?|tools?|walkie-talkies?|'
          + 'radio sets?|holsters?',
        // a pupil's school uniform is the everyday outfit
        unless: { before: /\bschool\s+$/i } },
];

const COMPILED = RULES.map((r) => ({
    kind: r.kind,
    fields: r.fields || FIELDS,
    re: new RegExp(`(?<!${W})(?:${r.re})(?!${W})`, 'gi'),
    unless: r.unless || null,
}));

// fragment = the sentence: the text between ; . ! ? ( ) and line breaks
const CLAUSE_SPLIT = /[;.!?()\n]/;
const MAX_FRAGMENT = 160;

function clauseAt(text, index, length) {
    let start = index;
    while (start > 0 && !CLAUSE_SPLIT.test(text[start - 1])) start--;
    let end = index + length;
    while (end < text.length && !CLAUSE_SPLIT.test(text[end])) end++;
    const clause = text.slice(start, end).trim();
    return clause.length > MAX_FRAGMENT ? `${clause.slice(0, MAX_FRAGMENT - 1)}…` : clause;
}

function lintText(field, text) {
    const out = [];
    const seen = new Set();
    for (const rule of COMPILED) {
        if (!rule.fields.includes(field)) continue;
        rule.re.lastIndex = 0;
        let m;
        while ((m = rule.re.exec(text)) !== null) {
            const after = text.slice(m.index + m[0].length, m.index + m[0].length + 40);
            const before = text.slice(Math.max(0, m.index - 40), m.index);
            if (rule.unless && rule.unless.after && rule.unless.after.test(after)) continue;
            if (rule.unless && rule.unless.before && rule.unless.before.test(before)) continue;
            const fragment = clauseAt(text, m.index, m[0].length);
            const key = `${rule.kind}\u0000${fragment}`;
            if (seen.has(key)) continue;
            seen.add(key);
            out.push({ field, fragment, match: m[0], kind: rule.kind, index: m.index });
        }
    }
    return out.sort((a, b) => a.index - b.index).map(({ index: _i, ...f }) => f);
}

/**
 * Situational phrases in a passport.
 * @param {{appearance?: string, clothes?: string}} passport
 * @returns {{field: string, fragment: string, match: string, kind: string}[]}
 */
function lintPassport(passport) {
    if (!passport || typeof passport !== 'object') return [];
    const out = [];
    for (const field of FIELDS) {
        const text = typeof passport[field] === 'string' ? passport[field] : '';
        if (text.trim()) out.push(...lintText(field, text));
    }
    return out;
}

/** One log line for a hero, or null when the passport is clean. */
function passportLintLine(heroId, findings) {
    if (!Array.isArray(findings) || findings.length === 0) return null;
    return `passport of ${heroId} describes a moment, not a permanent look: `
        + findings.map((f) => `${f.field} ${JSON.stringify(f.fragment)} (${f.kind})`).join('; ');
}

module.exports = { lintPassport, passportLintLine, KINDS };
