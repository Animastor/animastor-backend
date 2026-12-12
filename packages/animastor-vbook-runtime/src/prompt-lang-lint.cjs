// ======================================================
// prompt-lang-lint — fields read by the models are English
// ======================================================
// animastor-docs 07-agents-and-generators/LANGUAGE_ARCHITECTURE.md §1–2: every
// field that goes into a prompt of the image, video or voice model is stored in
// English, whoever wrote it (import, assistant, a person in the hero card).
// Nothing translates it on the way to the model.
//
// The check: a letter that is not Latin. Diacritics (é, ü) pass; so does German
// or French text — this is a script check, not a language detector.
//
// Exception: the prompt of a PAGE carries the inscription in quotes
// (`text on the page: "ГЛАВА ПЕРВАЯ"`), and the prompt of a UNIT carries the
// sign in the frame (`a sign "Аптека"`) — quoted text of these two prompts is
// not checked. Fields in the language of the book (name, aliases, notes, titles,
// unit.text, audio.text, page.text, behaviour.profile) are not collected.
//
// Pure: reads the book, reports, changes nothing.

'use strict';

const NOT_LATIN_LETTER = /(?!\p{Script=Latin})\p{L}/u;
const QUOTED = /"[^"]*"|«[^»]*»|“[^”]*”|„[^“”]*[“”]/g;
const EXCERPT = 80;

const PASSPORT_FIELDS = Object.freeze(['appearance', 'clothes', 'video_tokens']);
const UNIT_IMAGE_FIELDS = Object.freeze(['prompt', 'shot', 'style', 'lighting', 'quality', 'negative']);

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const list = (v) => (Array.isArray(v) ? v : []);

function hasNonLatinLetter(text) {
    return typeof text === 'string' && NOT_LATIN_LETTER.test(text);
}

/**
 * Every filled field of the book that a model reads.
 * @returns {{ field: string, path: string, text: string, hero_id?: string, location_id?: string }[]}
 *   field — the kind of the field, the same for a passport, a look and a scene
 *           override ('passport.appearance', 'voice.timbre', 'image.prompt' …);
 *   path  — where it is, by ids;
 *   text  — what is checked (a page or unit prompt — without the quoted inscription).
 */
function collectPromptFields(book) {
    const out = [];
    if (!isObj(book)) return out;
    const add = (field, path, value, owner) => {
        const text = Array.isArray(value) ? value.filter((v) => typeof v === 'string').join(', ') : value;
        if (typeof text === 'string' && text.trim()) out.push({ field, path, text, ...owner });
    };
    const addPassport = (fields, path, heroId) => {
        if (!isObj(fields)) return;
        for (const f of PASSPORT_FIELDS) add(`passport.${f}`, `${path}/${f}`, fields[f], { hero_id: heroId });
    };
    const addRules = (rules, path, owner) => list(rules).forEach((rule, i) => {
        if (isObj(rule) && isObj(rule.then)) add('behaviour.action', `${path}/${rule.id || i}/then/action`, rule.then.action, owner);
    });
    const addStates = (state, path) => {
        if (!isObj(state)) return;
        for (const [heroId, value] of Object.entries(state)) add('state', `${path}/${heroId}`, value, { hero_id: heroId });
    };
    const addEnvironment = (env, path, owner) => {
        if (!isObj(env)) return;
        for (const [key, value] of Object.entries(env)) add('environment', `${path}/${key}`, value, owner);
    };
    const addNegatives = (holder, path) => {
        for (const key of ['negative', 'negative_prompt']) add('image.negative', `${path}/${key}`, holder[key]);
    };
    const addPage = (page) => {
        if (!isObj(page) || !isObj(page.image)) return;
        const path = `/pages/${page.page_id || '?'}/image`;
        if (typeof page.image.prompt === 'string') add('page.prompt', `${path}/prompt`, page.image.prompt.replace(QUOTED, '""'));
        add('page.prompt', `${path}/quality`, page.image.quality);
    };

    // heroes
    for (const hero of list(book.heroes)) {
        if (!isObj(hero)) continue;
        const path = `/heroes/${hero.id}`;
        addPassport(hero.passport, `${path}/passport`, hero.id);
        for (const look of list(hero.looks)) if (isObj(look)) addPassport(look.fields, `${path}/looks/${look.id}/fields`, hero.id);
        if (isObj(hero.voice)) {
            add('voice.timbre', `${path}/voice/timbre`, hero.voice.timbre, { hero_id: hero.id });
            add('voice.manner', `${path}/voice/manner`, hero.voice.manner, { hero_id: hero.id });
        }
        if (isObj(hero.behaviour)) addRules(hero.behaviour.rules, `${path}/behaviour/rules`, { hero_id: hero.id });
    }
    if (isObj(book.behaviour)) addRules(book.behaviour.rules, '/behaviour/rules');

    // book
    if (isObj(book.bible)) {
        add('bible.country', '/bible/country', book.bible.country);
        add('bible.epoch', '/bible/epoch', book.bible.epoch);
        if (isObj(book.bible.render_rules)) add('bible.style', '/bible/render_rules/style', book.bible.render_rules.style);
    }
    if (isObj(book.locations)) {
        for (const [id, loc] of Object.entries(book.locations)) {
            if (!isObj(loc)) continue;
            add('location.description', `/locations/${id}/description`, loc.description, { location_id: id });
            addEnvironment(loc.environment, `/locations/${id}/environment`, { location_id: id });
        }
    }

    // pages
    if (isObj(book.book)) {
        addPage(book.book.cover);
        for (const part of list(isObj(book.book.structure) ? book.book.structure.parts : null)) {
            if (isObj(part)) { addPage(part.title_page); addPage(part.epigraph_page); }
        }
    }

    // chapters → scenes → units
    list(book.chapters).forEach((chapter, ci) => {
        if (!isObj(chapter)) return;
        addPage(chapter.title_page);
        const chapterPath = `/chapters/${chapter.chapter_id || ci}`;
        addStates(chapter.state, `${chapterPath}/state`);
        list(chapter.scenes).forEach((scene, si) => {
            if (!isObj(scene)) return;
            const path = `${chapterPath}/scenes/${scene.scene_id || si}`;
            if (isObj(scene.look_patch)) {
                for (const [heroId, fields] of Object.entries(scene.look_patch)) addPassport(fields, `${path}/look_patch/${heroId}`, heroId);
            }
            addStates(scene.state, `${path}/state`);
            if (isObj(scene.location)) addEnvironment(scene.location.environment, `${path}/location/environment`);
            add('image.style', `${path}/style`, scene.style);
            addNegatives(scene, path);
            if (isObj(scene.visual)) {
                for (const key of ['style', 'lighting', 'quality']) add(`image.${key}`, `${path}/visual/${key}`, scene.visual[key]);
                addNegatives(scene.visual, `${path}/visual`);
            }
            list(scene.units).forEach((unit, ui) => {
                if (!isObj(unit)) return;
                const unitPath = `${path}/units/${unit.id || ui}`;
                if (isObj(unit.image)) for (const key of UNIT_IMAGE_FIELDS) {
                    const value = unit.image[key];
                    // the sign in the frame is the inscription of the unit, as on a page
                    add(`image.${key}`, `${unitPath}/image/${key}`, key === 'prompt' && typeof value === 'string' ? value.replace(QUOTED, '""') : value);
                }
                addNegatives(unit, unitPath);
                if (isObj(unit.video)) add('video.action', `${unitPath}/video/action`, unit.video.action);
                addStates(unit.state, `${unitPath}/state`);
                // the matched rules copied into the unit (unit.behaviour) go into the video prompt
                list(unit.behaviour).forEach((b, i) => { if (isObj(b)) add('behaviour.action', `${unitPath}/behaviour/${i}/action`, b.action); });
            });
        });
    });
    return out;
}

/** The part of a text around its first non-Latin letter. */
function excerpt(text) {
    const at = Math.max(0, text.search(NOT_LATIN_LETTER) - 20);
    const piece = text.slice(at, at + EXCERPT).trim();
    return `${at > 0 ? '…' : ''}${piece}${at + EXCERPT < text.length ? '…' : ''}`;
}

/** The entries whose text is not English: { field, path, fragment, hero_id?, location_id? }. */
function notEnglish(entries) {
    return entries.filter((e) => hasNonLatinLetter(e.text)).map(({ text, ...e }) => ({ ...e, fragment: excerpt(text) }));
}

/** Every non-English model field of the book. */
function lintPromptLanguage(book) {
    return notEnglish(collectPromptFields(book));
}

/**
 * The model fields an edit wrote: filled fields of `after` whose text the same
 * owner did not have in `before`. Compared by text, not by index, so a moved or
 * inserted scene does not count as a rewrite of its neighbours.
 */
function writtenPromptFields(before, after) {
    const key = (e) => JSON.stringify([e.field, e.hero_id || null, e.location_id || null, e.text]);
    const known = new Set(collectPromptFields(before).map(key));
    return collectPromptFields(after).filter((e) => !known.has(key(e)));
}

module.exports = { hasNonLatinLetter, collectPromptFields, notEnglish, lintPromptLanguage, writtenPromptFields };
