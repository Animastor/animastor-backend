// ======================================================
// Passport placeholders — every book (imagined_passports true AND false)
// ======================================================
// «Not described in the text.», «Одежда не описана», «unknown» in a passport
// field is NOT information: the field is empty, it never becomes a video
// token and the fragmenter never glues it into one.
// Fixtures: the live run of 2026-11-29 (reports/2026-11-29/
// imagined-passports-live-check.md §4.6, book Б «флаг off», nemotron).

'use strict';

const { expect } = require('chai');
const fs = require('fs');
const os = require('os');
const path = require('path');

const lazyBook = require('../src/lazy-book');
const { isNoInformationText, cleanPassportField, hasRealAppearance } = require('../src/character-identity');
const { fragmentAppearanceForVideo, sanitizeVideoTokens, stripPlaceholderParts } = require('../src/lazy-book/appearance');
const { validateCharacterFile } = require('../src/bundle-validator.cjs');
const { configureBooksRoot, getBooksRoot, isBooksRootConfigured } = require('../src/books-root');

describe('passport placeholders are empty fields (every book)', () => {
    describe('isNoInformationText / cleanPassportField', () => {
        const STUBS = [
            'Not described in the text.', 'not described', 'No description.', 'Unknown', 'unknown.',
            'N/A', '—', '', '   ', 'Clothing not specified.', 'Not mentioned in the text',
            'Не описана в тексте.', 'Одежда не описана', 'Не указано', 'Нет данных', 'неизвестно',
            null, undefined, 42,
        ];
        const REAL = [
            'man', 'Tall man', 'grey coat', 'red hair', 'bald head', 'седой старик', 'в валенках',
            'Young adult woman with a soft, gentle smile and a hopeful expression.',
            'Tall man, age unknown', 'Not tall, thin, in a grey coat',
        ];
        it('stubs are no information', () => {
            for (const s of STUBS) expect(isNoInformationText(s), JSON.stringify(s)).to.equal(true);
        });
        it('one real visual word is information', () => {
            for (const s of REAL) expect(isNoInformationText(s), JSON.stringify(s)).to.equal(false);
        });
        it('cleanPassportField: stub → "", real → trimmed text', () => {
            expect(cleanPassportField('Not described in the text.')).to.equal('');
            expect(cleanPassportField('  grey coat ')).to.equal('grey coat');
        });
        it('hasRealAppearance (the character barrier) is unchanged: description still counts there', () => {
            expect(hasRealAppearance({ appearance: null, description: 'Инженер по искусственному интеллекту' })).to.equal(true);
        });
    });

    describe('video tokens and the fragmenter', () => {
        it('sanitizeVideoTokens drops stub tokens and keeps real ones', () => {
            expect(sanitizeVideoTokens(['red hat', 'not described', 'unknown', 'bald head'])).to.deep.equal(['red hat', 'bald head']);
            expect(sanitizeVideoTokens(['Not described in the text.'])).to.equal(null);
        });
        it('the fragmenter never glues a stub into a token (live run, book Б)', () => {
            const glued = 'Young adult woman with a soft, gentle smile and a hopeful expression., Not described in the text.';
            const frag = fragmentAppearanceForVideo(glued, 'Светлана');
            expect(frag).to.not.match(/not described/i);
            expect(frag).to.not.match(/\s{2}/);
            expect(frag).to.equal('young adult woman with a soft, gentle smile and a hopeful expression.');
        });
        it('text without a stub reaches the fragmenter unchanged', () => {
            const t = 'Small, plump, bald man with a clean-shaven face, wearing enormous black horn-rimmed spectacles.';
            expect(stripPlaceholderParts(t)).to.equal(t);
            expect(stripPlaceholderParts('Tall man, unknown age, grey coat. Clothing not described.')).to.equal('Tall man, grey coat.');
        });
    });

    describe('hero files (createFromAnalysis, flag false — the pre-feature path)', () => {
        let sandbox;
        let previousRoot = null;
        before(() => { previousRoot = isBooksRootConfigured() ? getBooksRoot() : null; });
        after(() => { if (previousRoot) configureBooksRoot(previousRoot); });
        beforeEach(() => {
            sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'vbook-stubs-'));
            fs.mkdirSync(path.join(sandbox, 'books'));
            configureBooksRoot(path.join(sandbox, 'books'));
        });
        afterEach(() => fs.rmSync(sandbox, { recursive: true, force: true }));

        const SOURCE = 'Глава 1\n\nЮра улыбнулся.\n— Ну что… поехали?\nСветлана посмотрела на рождающуюся станцию и с лёгкой улыбкой ответила:\n— Полетели.\n';
        // what nemotron returned for book Б (flag off), window «Первый полёт»
        const WINDOW = {
            characters: [
                { id: 'yura', name: 'Юра', role: 'protagonist', description: 'Инженер и пилот орбитального корабля.', appearance: 'Young adult man with a calm, confident expression and a gentle smile.', clothes: 'Not described in the text.' },
                { id: 'svetlana', name: 'Светлана', role: 'protagonist', description: 'Инженер и исследователь.', appearance: 'Young adult woman with a soft, gentle smile and a hopeful expression.', clothes: 'Not described in the text.', video_tokens: ['gentle smile', 'not described'] },
            ],
            locations: [], mentions: {},
            scenes: [{ title: 'S', text: 'Юра улыбнулся.', characters_present: ['yura', 'svetlana'], units: [{ type: 'perception', text: 'Юра улыбнулся.' }] }],
        };

        it('no provenance, no stub in clothes or video_tokens; the appearance stays', () => {
            const { bookId } = lazyBook.createDraftBook(SOURCE, lazyBook.SourceType.TXT, 'ba.txt');
            lazyBook.createFromAnalysis(bookId, JSON.parse(JSON.stringify(WINDOW)));
            const read = (id) => JSON.parse(fs.readFileSync(path.join(sandbox, 'books', bookId, 'characters', `${id}.json`), 'utf8'));
            const yura = read('yura');
            expect(yura.passport).to.deep.equal({
                appearance: 'Young adult man with a calm, confident expression and a gentle smile.',
                appearance_rules_version: 2,
                clothes: '',
                video_tokens: ['young adult man with a calm, confident expression and a gentle smile.'],
            });
            const svetlana = read('svetlana');
            expect(svetlana.passport.clothes).to.equal('');
            expect(svetlana.passport.video_tokens).to.deep.equal(['gentle smile']);
            expect(svetlana.passport).to.not.have.property('provenance');
            for (const h of [yura, svetlana]) {
                expect(JSON.stringify(h.passport)).to.not.match(/not described/i);
                expect(validateCharacterFile(h, { filename: `${h.id}.json` }).valid).to.equal(true);
            }
        });

        it('a stub appearance is an empty field: flag false keeps the old description fallback', () => {
            const { bookId } = lazyBook.createDraftBook(SOURCE, lazyBook.SourceType.TXT, 'ba.txt');
            const w = JSON.parse(JSON.stringify(WINDOW));
            w.characters = [{ id: 'yura', name: 'Юра', role: 'protagonist', description: 'Пилот орбитального корабля, высокий и худой.', appearance: 'Not described in the text.', clothes: 'unknown' }];
            lazyBook.createFromAnalysis(bookId, w);
            const yura = JSON.parse(fs.readFileSync(path.join(sandbox, 'books', bookId, 'characters', 'yura.json'), 'utf8'));
            expect(yura.passport.appearance).to.equal('Пилот орбитального корабля, высокий и худой.');
            expect(yura.passport.clothes).to.equal('');
            expect(JSON.stringify(yura.passport)).to.not.match(/not described|unknown/i);
        });
    });
});
