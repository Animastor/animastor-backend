// ======================================================
// passport-lint — the passport is the permanent look (VBOOK_FORMAT_V4 §4)
// ======================================================

'use strict';

const { expect } = require('chai');
const { lintPassport, passportLintLine, KINDS } = require('../src/passport-lint.cjs');
const heroes = require('../src/heroes.cjs');

const kinds = (findings) => findings.map((f) => f.kind);
const one = (text, field = 'appearance') => lintPassport({ [field]: text });

describe('passport-lint', () => {
    describe('the real passports of ba_1796101363443 (recon 01.12, §3)', () => {
        const yura = {
            appearance: 'Lean and slightly stooped from sitting at screens, with a square jaw and a broad forehead. His short dark hair is thick but casually cut, often falling across his forehead. Brown eyes hold a thoughtful, slightly weary expression.',
            clothes: 'He dresses in a charcoal hoodie over a white T-shirt, faded blue jeans, and worn canvas sneakers. A silver wristwatch rests on his left wrist.',
        };
        const svetlana = {
            appearance: 'Slender and average height, with a straight posture that suggests long hours at a desk. Her face is oval with soft, regular features and a calm, attentive expression. Dark brown hair is kept neat in a low bun, and her hazel eyes look direct and measured.',
            clothes: 'She wears a muted navy blazer over a pale grey blouse, paired with dark wool trousers and flat leather shoes. A simple fabric lanyard hangs at her waist.',
        };

        it('all five situational phrases are found', () => {
            const y = lintPassport(yura);
            const s = lintPassport(svetlana);
            const has = (list, piece, kind) => list.some((f) => f.fragment.includes(piece) && f.kind === kind);
            expect(has(y, 'stooped from sitting at screens', 'pose')).to.equal(true);
            expect(has(y, 'stooped from sitting at screens', 'place')).to.equal(true);
            expect(has(y, 'thoughtful, slightly weary expression', 'momentary_emotion')).to.equal(true);
            expect(has(s, 'long hours at a desk', 'place')).to.equal(true);
            expect(has(s, 'calm, attentive expression', 'momentary_emotion')).to.equal(true);
            expect(has(s, 'lanyard hangs at her waist', 'work_attribute')).to.equal(true);
        });

        it('the clean parts stay clean: hair, jaw, hoodie, wristwatch, blazer, shoes', () => {
            const all = [...lintPassport(yura), ...lintPassport(svetlana)];
            expect(all.filter((f) => f.field === 'clothes').map((f) => f.match)).to.deep.equal(['lanyard']);
            for (const f of all) {
                expect(f.fragment).to.not.match(/short dark hair|charcoal hoodie|navy blazer|low bun/);
            }
        });

        it('a finding is { field, fragment, match, kind } with a known kind; one per kind and sentence', () => {
            const y = lintPassport(yura);
            for (const f of y) {
                expect(Object.keys(f).sort()).to.deep.equal(['field', 'fragment', 'kind', 'match']);
                expect(KINDS).to.include(f.kind);
            }
            // "thoughtful" and "weary" are in one sentence: one emotion finding
            expect(y.filter((f) => f.kind === 'momentary_emotion')).to.have.length(1);
            expect(y).to.have.length(3);
        });
    });

    describe('each kind', () => {
        it('pose', () => {
            for (const t of ['She is seated by the window.', 'He stands with his hands in his pockets.', 'Leaning slightly forward.',
                'Arms crossed over his chest.', 'He is typing.', 'Kneeling on one knee.', 'Hunched over his work.']) {
                expect(kinds(one(t)), t).to.include('pose');
            }
        });
        it('place', () => {
            for (const t of ['Pale from long days in the office.', 'He leans on a table.', 'The glow of a monitor on his face.',
                'Always at work.', 'Next to her laptop.']) {
                expect(kinds(one(t)), t).to.include('place');
            }
        });
        it('object in the hands', () => {
            for (const t of ['Holding a cup of tea.', 'A phone in her right hand.', 'He clutches a newspaper.', 'Carrying a briefcase.']) {
                expect(kinds(one(t, 'clothes')), t).to.include('object_in_hands');
            }
        });
        it('momentary emotion (appearance)', () => {
            for (const t of ['A tired face.', 'She is smiling.', 'He frowns.', 'Surprised eyes.', 'A worried look.']) {
                expect(kinds(one(t)), t).to.include('momentary_emotion');
            }
        });
        it('work attribute', () => {
            for (const t of ['A badge on his chest.', 'An ID card on a lanyard.', 'A headset over one ear.', 'A police uniform.',
                'A stethoscope round her neck.', 'A name tag.']) {
                expect(kinds(one(t, 'clothes')), t).to.include('work_attribute');
            }
        });
    });

    describe('false positives that must NOT be found', () => {
        const clean = (text, field = 'appearance') => expect(one(text, field), text).to.deep.equal([]);

        it('stand-up collar, long-standing, stands out', () => {
            clean('A shirt with a stand-up collar.', 'clothes');
            clean('A long-standing scar on his chin.');
            clean('A birthmark that stands out on his cheek.');
        });
        it('laugh lines, smile lines, frown line, worry lines', () => {
            clean('Deep laugh lines around the eyes.');
            clean('Faint smile lines at the corners of her mouth.');
            clean('A frown line between his brows.');
            clean('Worry lines on his forehead.');
            clean('Smile-lines around the mouth.');
        });
        it('a habitual / permanent expression is a facial feature', () => {
            clean('A habitual slight frown.');
            clean('A permanent squint.');
        });
        it('table-flat, tabletop-free words, -sitting inside other words', () => {
            clean('A table-flat stomach.');
            clean('Babysitting has nothing to do with this.');
            clean('Unsitting words: requisite, exquisite.');
            clean('Deskless, chairless, a screen-printed shirt.', 'clothes');
        });
        it('reading glasses, walking cane, running shoes', () => {
            clean('Round reading glasses.', 'clothes');
            clean('A walking cane with a brass knob.', 'clothes');
            clean('White running shoes.', 'clothes');
        });
        it('a school uniform is the everyday outfit of a pupil', () => {
            clean('A navy school uniform and a red scarf.', 'clothes');
        });
        it('he carries himself upright; the expression carries a crease (live run 01.12)', () => {
            clean('He carries himself upright, broad-shouldered.');
            clean('His skin is fair and his expression carries a faint permanent crease between the brows.');
            clean('A face that holds old acne marks.');
        });
        it('calm colours in clothes are a palette, not an emotion', () => {
            clean('Calm grey tones, a cheerful yellow scarf.', 'clothes');
        });
        it('a neutral full description is clean', () => {
            clean('Tall and broad-shouldered, about forty, with a long face, a straight nose and deep-set grey eyes. Short sandy hair, a neat beard, a scar over the left eyebrow.');
            clean('A worn tweed jacket over a white shirt, dark trousers, brown boots and a wristwatch.', 'clothes');
        });
    });

    describe('edges', () => {
        it('empty or odd input → []', () => {
            expect(lintPassport(null)).to.deep.equal([]);
            expect(lintPassport({})).to.deep.equal([]);
            expect(lintPassport({ appearance: 42, clothes: ['desk'] })).to.deep.equal([]);
            expect(lintPassport({ appearance: '   ' })).to.deep.equal([]);
        });
        it('case does not matter; the input is not mutated', () => {
            const p = { appearance: 'SITTING AT A DESK.' };
            const copy = JSON.parse(JSON.stringify(p));
            expect(kinds(lintPassport(p)).sort()).to.deep.equal(['place', 'pose']);
            expect(p).to.deep.equal(copy);
        });
        it('passportLintLine: one line per hero, null when clean', () => {
            expect(passportLintLine('yura', [])).to.equal(null);
            const line = passportLintLine('yura', one('Sitting.'));
            expect(line).to.match(/^passport of yura describes a moment/);
            expect(line.split('\n')).to.have.length(1);
        });
    });

    describe('hero_issues: passport_situational (non-blocking, computed on read)', () => {
        const book = (passport) => ({
            heroes: [
                { id: 'narrator', name: 'N', role: 'narrator' },
                { id: 'yura', name: 'Юра', passport },
            ],
            behaviour: {},
            book: {},
        });

        it('a situational passport → one warning of the hero with the findings', () => {
            const issues = heroes.collectBookHeroIssues(book({ appearance: 'Sitting at a desk.', clothes: 'A lanyard.' }))
                .filter((i) => i.code === 'passport_situational');
            expect(issues).to.have.length(1);
            expect(issues[0]).to.include({ hero_id: 'yura', code: 'passport_situational', blocking: false });
            expect(issues[0].findings.map((f) => f.kind)).to.deep.equal(['pose', 'place', 'work_attribute']);
            expect(issues[0].message).to.match(/^the passport of "yura" describes a moment/);
        });

        it('a clean passport → no warning; the passport is never changed', () => {
            const b = book({ appearance: 'Tall, grey eyes.', clothes: 'A grey coat.' });
            const before = JSON.stringify(b);
            expect(heroes.collectBookHeroIssues(b).filter((i) => i.code === 'passport_situational')).to.deep.equal([]);
            expect(JSON.stringify(b)).to.equal(before);
        });
    });
});
