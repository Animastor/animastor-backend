// ======================================================
// stemmer — word stems for counting how often a person is named
// ======================================================
// Russian: the Snowball Russian stemmer (algorithm by M. Porter,
// https://snowballstem.org/algorithms/russian/stemmer.html, BSD license),
// written here from the published algorithm — no dependency. Enough to make
// «Маргарита / Маргариты / Маргарите / Маргаритой» one stem.
// English (and other Latin script): a light possessive / plural strip — names
// barely inflect («Ivan's», «the Karamazovs»).
//
// Pure functions, no I/O. Used by imagined-passports.cjs (mention counting).

'use strict';

const RU_VOWELS = 'аеиоуыэюя';

// Endings, longest first inside each group (the algorithm takes the longest).
const byLength = (list) => [...list].sort((a, b) => b.length - a.length);
const PERFECTIVE_GERUND_1 = byLength(['в', 'вши', 'вшись']);            // after а / я
const PERFECTIVE_GERUND_2 = byLength(['ив', 'ивши', 'ившись', 'ыв', 'ывши', 'ывшись']);
const ADJECTIVE = byLength(['ее', 'ие', 'ые', 'ое', 'ими', 'ыми', 'ей', 'ий', 'ый', 'ой', 'ем', 'им', 'ым',
    'ом', 'его', 'ого', 'ему', 'ому', 'их', 'ых', 'ую', 'юю', 'ая', 'яя', 'ою', 'ею']);
const PARTICIPLE_1 = byLength(['ем', 'нн', 'вш', 'ющ', 'щ']);           // after а / я
const PARTICIPLE_2 = byLength(['ивш', 'ывш', 'ующ']);
const REFLEXIVE = byLength(['ся', 'сь']);
const VERB_1 = byLength(['ла', 'на', 'ете', 'йте', 'ли', 'й', 'л', 'ем', 'н', 'ло', 'но', 'ет', 'ют', 'ны',
    'ть', 'ешь', 'нно']);                                                 // after а / я
const VERB_2 = byLength(['ила', 'ыла', 'ена', 'ейте', 'уйте', 'ите', 'или', 'ыли', 'ей', 'уй', 'ил', 'ыл',
    'им', 'ым', 'ен', 'ило', 'ыло', 'ено', 'ят', 'ует', 'уют', 'ит', 'ыт', 'ены', 'ить', 'ыть', 'ишь', 'ую', 'ю']);
const NOUN = byLength(['а', 'ев', 'ов', 'ие', 'ье', 'е', 'иями', 'ями', 'ами', 'еи', 'ии', 'и', 'ией', 'ей',
    'ой', 'ий', 'й', 'иям', 'ям', 'ием', 'ем', 'ам', 'ом', 'о', 'у', 'ах', 'иях', 'ях', 'ы', 'ь', 'ию', 'ью',
    'ю', 'ия', 'ья', 'я']);
const SUPERLATIVE = byLength(['ейш', 'ейше']);
const DERIVATIONAL = byLength(['ост', 'ость']);

const isRuVowel = (ch) => RU_VOWELS.includes(ch);

/** RV, R1, R2 start indexes (Snowball definitions). */
function ruRegions(word) {
    let rv = word.length;
    for (let i = 0; i < word.length; i++) {
        if (isRuVowel(word[i])) { rv = i + 1; break; }
    }
    const after = (from) => {
        for (let i = from + 1; i < word.length; i++) {
            if (!isRuVowel(word[i]) && isRuVowel(word[i - 1])) return i + 1;
        }
        return word.length;
    };
    const r1 = after(0);
    const r2 = after(r1);
    return { rv, r1, r2 };
}

/** The longest ending of `list` that lies inside the region starting at `min`. */
function ending(word, list, min) {
    for (const e of list) {
        if (word.endsWith(e) && word.length - e.length >= min) return e;
    }
    return null;
}

/** Group 1 endings must follow а / я (inside RV); group 2 stand alone. */
function groupEnding(word, group1, group2, min) {
    const candidates = [];
    for (const e of group1) {
        const pos = word.length - e.length;
        if (word.endsWith(e) && pos - 1 >= min && (word[pos - 1] === 'а' || word[pos - 1] === 'я')) candidates.push(e);
    }
    const e2 = ending(word, group2, min);
    if (e2) candidates.push(e2);
    if (candidates.length === 0) return null;
    return candidates.sort((a, b) => b.length - a.length)[0];
}

const cut = (word, e) => word.slice(0, word.length - e.length);

/**
 * Snowball Russian stem of one lowercase word.
 * @param {string} input
 * @returns {string}
 */
function stemRussian(input) {
    let word = String(input || '').toLowerCase().replace(/ё/g, 'е');
    const { rv, r2 } = ruRegions(word);
    if (rv >= word.length) return word;

    // Step 1
    const gerund = groupEnding(word, PERFECTIVE_GERUND_1, PERFECTIVE_GERUND_2, rv);
    if (gerund) {
        word = cut(word, gerund);
    } else {
        const reflexive = ending(word, REFLEXIVE, rv);
        if (reflexive) word = cut(word, reflexive);
        const adjective = ending(word, ADJECTIVE, rv);
        if (adjective) {
            word = cut(word, adjective);
            const participle = groupEnding(word, PARTICIPLE_1, PARTICIPLE_2, rv);
            if (participle) word = cut(word, participle);
        } else {
            const verb = groupEnding(word, VERB_1, VERB_2, rv);
            if (verb) {
                word = cut(word, verb);
            } else {
                const noun = ending(word, NOUN, rv);
                if (noun) word = cut(word, noun);
            }
        }
    }

    // Step 2
    if (word.endsWith('и') && word.length - 1 >= rv) word = cut(word, 'и');

    // Step 3
    const derivational = ending(word, DERIVATIONAL, r2);
    if (derivational) word = cut(word, derivational);

    // Step 4
    if (word.endsWith('нн') && word.length - 2 >= rv) {
        word = word.slice(0, -1);
    } else {
        const superlative = ending(word, SUPERLATIVE, rv);
        if (superlative) {
            word = cut(word, superlative);
            if (word.endsWith('нн') && word.length - 2 >= rv) word = word.slice(0, -1);
        } else if (word.endsWith('ь') && word.length - 1 >= rv) {
            word = cut(word, 'ь');
        }
    }
    return word;
}

/** Light English stem: possessive and plural -s only (names barely inflect). */
function stemLatin(input) {
    let word = String(input || '').toLowerCase().replace(/[’']s$/, '').replace(/[’']$/, '');
    if (word.length > 4 && word.endsWith('s') && !word.endsWith('ss')) word = word.slice(0, -1);
    return word;
}

const CYRILLIC_RE = /[Ѐ-ӿ]/;

/**
 * Stem of one word in whatever script it is written.
 * @param {string} word
 * @returns {string}
 */
function stem(word) {
    const w = String(word || '');
    if (!w) return '';
    return CYRILLIC_RE.test(w) ? stemRussian(w) : stemLatin(w);
}

// A word: letters / digits, with inner apostrophes and hyphens («д'Артаньян»,
// «Римский-Корсаков»).
const WORD_RE = /[\p{L}\p{N}]+(?:[’'-][\p{L}\p{N}]+)*/gu;

/**
 * The words of a text with their positions and stems.
 * @param {string} text
 * @returns {{ word: string, stem: string, start: number, end: number, capitalized: boolean }[]}
 */
function tokenize(text) {
    const out = [];
    const src = String(text || '');
    for (const m of src.matchAll(WORD_RE)) {
        const word = m[0];
        out.push({
            word,
            stem: stem(word),
            start: m.index,
            end: m.index + word.length,
            capitalized: word[0] !== word[0].toLowerCase(),
        });
    }
    return out;
}

module.exports = { stem, stemRussian, stemLatin, tokenize };
