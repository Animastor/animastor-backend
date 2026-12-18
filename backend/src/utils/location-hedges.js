// ======================================================
// Location hedges — guesses the location agent writes instead of facts
// ======================================================
// «Futuristic setting, likely present day or near future, …» (ai_research_center,
// «За пределами алгоритмов», 18.12.2026) and «season: unspecified season» are
// not in the text: a hedge goes into every image prompt of the location.
// The rule (ai/rules/locations.md) asks to omit what the text does not say;
// this drops the hedged clauses the model still writes. A clause = a part of a
// sentence between commas / semicolons.

const HEDGE_RE = /\b(likely|probably|possibly|perhaps|presumably|maybe|apparently|unspecified|unknown|not specified|undetermined|present day or near future|near future or present day)\b/i;

/** The description without its hedged clauses (a sentence left empty is dropped). */
function stripHedgedClauses(text) {
    if (typeof text !== 'string' || !HEDGE_RE.test(text)) return text;
    const sentences = text.match(/[^.!?]+[.!?]*/g) || [text];
    const kept = [];
    for (const sentence of sentences) {
        const end = (sentence.match(/[.!?]+\s*$/) || [''])[0].trim() || '.';
        const clauses = sentence.replace(/[.!?]+\s*$/, '').split(/[,;]/).map((c) => c.trim()).filter(Boolean);
        const clean = clauses.filter((c) => !HEDGE_RE.test(c));
        if (clean.length === 0) continue;
        let s = clean.join(', ');
        s = s.charAt(0).toUpperCase() + s.slice(1);
        kept.push(s + end);
    }
    return kept.join(' ').trim();
}

/** environment without the values that are hedges («unspecified season», «likely evening»). */
function dropHedgedEnvironment(env) {
    const out = {};
    for (const [k, v] of Object.entries(env || {})) {
        if (typeof v === 'string' && HEDGE_RE.test(v)) continue;
        out[k] = v;
    }
    return out;
}

module.exports = { stripHedgedClauses, dropHedgedEnvironment, HEDGE_RE };
