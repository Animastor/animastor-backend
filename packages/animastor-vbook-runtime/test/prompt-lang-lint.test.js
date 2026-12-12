// ======================================================
// prompt-lang-lint — the fields read by the models are English
// ======================================================

'use strict';

const { expect } = require('chai');
const {
    hasNonLatinLetter, collectPromptFields, notEnglish, lintPromptLanguage, writtenPromptFields,
} = require('../src/prompt-lang-lint.cjs');
const heroes = require('../src/heroes.cjs');
const { pagePrompt } = require('../src/pages.cjs');

const RU = 'Светло-русые волосы';
const CODE = 'prompt_field_not_english';
const clone = (v) => JSON.parse(JSON.stringify(v));

/** A book with every model field filled in English and every book-language field in Russian. */
function cleanBook() {
    return {
        book: {
            title: 'Мастер', language: 'ru',
            cover: { page_id: 'pg-00000001', kind: 'cover', text: 'Мастер', audio: { voice: 'narrator', text: 'Мастер.' }, image: { prompt: pagePrompt('cover', 'МАСТЕР "И" МАРГАРИТА', 'soviet_book_page') } },
            structure: { parts: [{ title: 'Часть', title_page: { page_id: 'pg-00000002', image: { prompt: pagePrompt('part_title', 'ЧАСТЬ ПЕРВАЯ\nДОРОГА', 'soviet_book_page') } } }] },
        },
        bible: { country: 'USSR', epoch: '1930s', render_rules: { style: 'oil painting' } },
        locations: { pond: { name: 'Пруд', description: 'A quiet pond', environment: { time: 'sunset' } } },
        behaviour: { rules: [{ id: 'g1', then: { action: 'looks away' } }] },
        heroes: [
            { id: 'narrator', name: 'Рассказчик', voice: { timbre: 'Low male voice', manner: 'Slow' } },
            {
                id: 'yura', name: 'Юра', aliases: ['Юрий'], notes: 'Заметка', role: 'герой',
                passport: { appearance: 'Slim man, café-au-lait skin, naïve look', clothes: 'Grey coat', video_tokens: ['grey coat'] },
                looks: [{ id: 'winter', title: 'Зима', fields: { clothes: 'Fur hat' } }],
                voice: { timbre: 'Young tenor', manner: 'Fast' },
                behaviour: { profile: { baseline: 'Спокоен', quirks: ['Щурится'] }, rules: [{ id: 'r1', then: { action: 'squints' } }] },
            },
        ],
        chapters: [{
            chapter_id: 'ch-1', title: 'Глава', title_page: { page_id: 'pg-00000003', image: { prompt: pagePrompt('chapter_title', 'Глава первая', 'soviet_book_page') } },
            scenes: [{
                scene_id: 'sc-1', scene_title: 'Сцена', participants: ['yura'],
                look_patch: { yura: { clothes: 'Wet coat' } },
                location: { id: 'pond', environment: { weather: 'rain' } },
                units: [{
                    id: 'iu-1', text: 'Юра молчал.', audio: { speaker: 'yura', text: 'Юра молчал.' },
                    image: { prompt: 'yura by the pond', shot: 'wide', style: 'oil', lighting: 'soft', quality: 'high', negative: 'blur' },
                    video: { action: 'yura turns' }, state: { yura: 'calm' }, behaviour: [{ rule_id: 'r1', action: 'squints' }],
                }],
            }],
        }],
    };
}

describe('prompt-lang-lint', () => {
    it('a letter that is not Latin: Cyrillic, Greek, CJK — yes; diacritics, digits, punctuation — no', () => {
        for (const t of ['Юра', 'grey coat и шапка', 'λ', '漢字']) expect(hasNonLatinLetter(t), t).to.equal(true);
        for (const t of ['café, naïve, Straße, Łódź', '20 °C — «ok» №5', '', null, 5]) expect(hasNonLatinLetter(t), String(t)).to.equal(false);
    });

    it('a book with English model fields is clean, whatever the book-language fields and the page inscriptions hold', () => {
        expect(lintPromptLanguage(cleanBook())).to.deep.equal([]);
        expect(lintPromptLanguage(null)).to.deep.equal([]);
        expect(lintPromptLanguage({ heroes: [null, 'x'], locations: { a: null }, chapters: [null, { scenes: [null, { units: [null] }] }] })).to.deep.equal([]);
    });

    const cases = {
        'passport.appearance': (b) => { b.heroes[1].passport.appearance = RU; },
        'passport.video_tokens': (b) => { b.heroes[1].passport.video_tokens = ['coat', 'шапка']; },
        'passport.clothes (look)': (b) => { b.heroes[1].looks[0].fields.clothes = RU; },
        'passport.clothes (look_patch)': (b) => { b.chapters[0].scenes[0].look_patch.yura.clothes = RU; },
        'voice.timbre': (b) => { b.heroes[1].voice.timbre = RU; },
        'voice.manner': (b) => { b.heroes[1].voice.manner = RU; },
        'behaviour.action (hero)': (b) => { b.heroes[1].behaviour.rules[0].then.action = RU; },
        'behaviour.action (book)': (b) => { b.behaviour.rules[0].then.action = RU; },
        'behaviour.action (unit)': (b) => { b.chapters[0].scenes[0].units[0].behaviour[0].action = RU; },
        'location.description': (b) => { b.locations.pond.description = RU; },
        'environment (location)': (b) => { b.locations.pond.environment.time = RU; },
        'environment (scene)': (b) => { b.chapters[0].scenes[0].location.environment.weather = RU; },
        'bible.style': (b) => { b.bible.render_rules.style = RU; },
        'bible.country': (b) => { b.bible.country = RU; },
        'bible.epoch': (b) => { b.bible.epoch = RU; },
        'video.action': (b) => { b.chapters[0].scenes[0].units[0].video.action = RU; },
        state: (b) => { b.chapters[0].scenes[0].units[0].state.yura = RU; },
        'page.prompt (outside the quotes)': (b) => { b.book.cover.image.prompt = 'обложка. text on the page: "Мастер"'; },
        'image.prompt (outside the quotes)': (b) => { b.chapters[0].scenes[0].units[0].image.prompt = 'витрина, a sign "Аптека"'; },
    };
    for (const key of ['prompt', 'shot', 'style', 'lighting', 'quality', 'negative']) {
        cases[`image.${key}`] = (b) => { b.chapters[0].scenes[0].units[0].image[key] = RU; };
    }
    for (const [name, spoil] of Object.entries(cases)) {
        it(`finds ${name}`, () => {
            const book = cleanBook();
            spoil(book);
            expect(lintPromptLanguage(book).map((f) => f.field)).to.deep.equal([name.split(' ')[0]]);
        });
    }

    it('quotes are the inscription of a page prompt and of a unit image.prompt', () => {
        const book = cleanBook();
        book.chapters[0].scenes[0].units[0].image.prompt = 'a sign "Аптека"';
        expect(lintPromptLanguage(book)).to.deep.equal([]);
        // Russian text outside the quotes is still checked
        book.chapters[0].scenes[0].units[0].image.prompt = 'вывеска "Аптека"';
        expect(lintPromptLanguage(book)).to.deep.equal([{ field: 'image.prompt', path: '/chapters/ch-1/scenes/sc-1/units/iu-1/image/prompt', fragment: 'вывеска ""' }]);
        // only image.prompt: the other unit image fields have no inscription
        book.chapters[0].scenes[0].units[0].image.prompt = 'a sign "Аптека"';
        book.chapters[0].scenes[0].units[0].image.negative = 'no "Аптека"';
        expect(lintPromptLanguage(book).map((f) => f.field)).to.deep.equal(['image.negative']);
    });

    it('writtenPromptFields: only what the edit changed, not moved neighbours and not a new inscription', () => {
        const before = cleanBook();
        before.heroes[1].passport.clothes = RU; // an old book
        const after = clone(before);
        after.heroes[1].voice.timbre = 'Deep bass';
        after.chapters[0].scenes.unshift({ scene_id: 'sc-0', units: [] });
        after.book.cover.image.prompt = pagePrompt('cover', 'НОВОЕ НАЗВАНИЕ', 'soviet_book_page');
        const written = writtenPromptFields(before, after);
        expect(written).to.deep.equal([{ field: 'voice.timbre', path: '/heroes/yura/voice/timbre', text: 'Deep bass', hero_id: 'yura' }]);
        expect(notEnglish(written)).to.deep.equal([]);
        // the same Russian text given to ANOTHER hero is a new write
        after.heroes[0].passport = { clothes: RU };
        expect(notEnglish(writtenPromptFields(before, after)).map((f) => f.hero_id)).to.deep.equal(['narrator']);
        expect(collectPromptFields(before)).to.have.length.greaterThan(20);
    });

    describe('hero_issues', () => {
        const issues = (book) => [...heroes.collectBookHeroIssues(book), ...heroes.collectSceneHeroIssues(book)].filter((i) => i.code === CODE);

        it('one non-blocking warning per hero, with the fields', () => {
            const book = cleanBook();
            Object.assign(book.heroes[1].passport, { appearance: RU, clothes: RU });
            book.heroes[1].voice.timbre = RU;
            const [issue, ...rest] = issues(book);
            expect(rest).to.deep.equal([]);
            expect(issue).to.include({ hero_id: 'yura', blocking: false, count: 3 });
            expect(issue.fields).to.deep.equal(['passport.appearance', 'passport.clothes', 'voice.timbre']);
            expect(issue.message).to.match(/^"yura": .*not in English.*passport\.appearance/);
            expect(issue.findings[0]).to.deep.equal({ field: 'passport.appearance', path: '/heroes/yura/passport/appearance', hero_id: 'yura', fragment: RU });
        });

        it('fields outside the heroes — one warning of the book without hero_id, findings capped', () => {
            const book = cleanBook();
            for (let i = 0; i < 80; i++) book.locations[`l${i}`] = { description: RU };
            const list = issues(book);
            expect(list).to.have.length(1);
            expect(list[0]).to.not.have.property('hero_id');
            expect(list[0].count).to.equal(80);
            expect(list[0].findings).to.have.length(50);
        });

        it('a clean book has none', () => expect(issues(cleanBook())).to.deep.equal([]));
    });
});
