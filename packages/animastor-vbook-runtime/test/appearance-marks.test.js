// ======================================================
// appearance marks: rule-based softening (IMAGE_REFERENCES §11)
// ======================================================
// Spike 2 §3.3: "a faint vertical crease between the brows" becomes a red
// vertical scar on the forehead (2512 and Edit-2511 + Lightning). The cleanup
// is deterministic rules over the analysis text, like the voice cleanup, and
// runs at the passport write barrier.

'use strict';

const { expect } = require('chai');
const marks = require('../src/appearance-marks.cjs');

const clean = (text) => marks.cleanAppearanceMarks(text);

describe('appearance marks cleanup', () => {
    it('the rules version is 1', () => {
        expect(marks.MARK_RULES_VERSION).to.equal(1);
    });

    describe('a crease / furrow / line between the brows → slight frown lines', () => {
        it('BA yura (the spike phrase): "a faint vertical crease between the brows"', () => {
            const r = clean('Slim adult man with a narrow face, straight dark brown hair cut short, dark brown eyes and fair skin; a faint vertical crease between the brows.');
            expect(r.appearance).to.equal('Slim adult man with a narrow face, straight dark brown hair cut short, dark brown eyes and fair skin; slight frown lines.');
            expect(r.changed).to.deep.equal(['a faint vertical crease between the brows']);
        });

        const CASES = [
            ['deep', 'A deep crease between the eyebrows.'],
            ['vertical only', 'A vertical furrow between the brows.'],
            ['no qualifier', 'A crease between her brows.'],
            ['his', 'A sharp line between his eyebrows.'],
        ];
        for (const [name, text] of CASES) {
            it(name, () => {
                expect(clean(text).appearance).to.not.match(/crease|furrow|between/i);
                expect(clean(text).appearance.toLowerCase()).to.include('slight frown lines');
            });
        }
    });

    describe('intensity is taken off wrinkles, lines, scars and moles', () => {
        it('deep wrinkles → faint wrinkles', () => {
            expect(clean('Deep wrinkles across the forehead.').appearance).to.equal('Faint wrinkles across the forehead.');
        });

        it('bare wrinkles → faint lines', () => {
            expect(clean('Wrinkles around the eyes.').appearance).to.equal('Faint lines around the eyes.');
        });

        it('deeply lined → lightly lined', () => {
            expect(clean('A forehead deeply lined for his age.').appearance).to.equal('A forehead lightly lined for his age.');
        });

        it('a prominent scar → a faint scar', () => {
            expect(clean('A prominent scar across the left cheek.').appearance).to.equal('A faint scar across the left cheek.');
        });

        it('an angry red scar → a faint scar', () => {
            expect(clean('An angry red scar above the lip.').appearance).to.equal('A faint scar above the lip.');
        });

        it('a large dark mole → a small mole', () => {
            expect(clean('A large dark mole on her cheek.').appearance).to.equal('A small mole on her cheek.');
        });

        it('a prominent birthmark → a small birthmark', () => {
            expect(clean('A prominent birthmark on the temple.').appearance).to.equal('A small birthmark on the temple.');
        });
    });

    describe('mild text is left alone', () => {
        const KEEP = [
            'Slim adult woman with an oval face, dark brown hair pulled back into a low bun, hazel eyes and fair skin; a small mole on the left cheek.',
            'A thin pale scar on the chin.',
            'Slight frown lines between the brows.',
            'Faint lines around the eyes.',
            'Laugh lines around the mouth.',
            'Pale blue deep-set eyes and a straight nose.',
            'A habitual frown.',
        ];
        for (const text of KEEP) {
            it(text, () => {
                const r = clean(text);
                expect(r.appearance).to.equal(text);
                expect(r.changed).to.deep.equal([]);
            });
        }
    });

    it('is idempotent', () => {
        const once = clean('A faint vertical crease between the brows; deep wrinkles.').appearance;
        const twice = clean(once);
        expect(twice.appearance).to.equal(once);
        expect(twice.changed).to.deep.equal([]);
    });

    it('an empty or non-string field stays empty', () => {
        expect(clean('').appearance).to.equal('');
        expect(clean(null).appearance).to.equal('');
        expect(clean(undefined).appearance).to.equal('');
    });
});
