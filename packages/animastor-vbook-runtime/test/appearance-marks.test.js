// ======================================================
// appearance marks: rule-based softening (IMAGE_REFERENCES §11)
// ======================================================
// Spike 2 §3.3: "a faint vertical crease between the brows" becomes a red
// vertical scar on the forehead (2512 and Edit-2511 + Lightning). The cleanup
// is deterministic rules over the analysis text, like the voice cleanup, and
// runs at the passport write barrier.
//
// v2 narrows the rules to what image models actually inflate. Wrinkles are a
// sign of age and are never touched; a scar loses only its intensifier, not
// its length or shape; a mole keeps its colour.

'use strict';

const { expect } = require('chai');
const marks = require('../src/appearance-marks.cjs');

const clean = (text, options) => marks.cleanAppearanceMarks(text, options);

describe('appearance marks cleanup', () => {
    it('the rules version is 2', () => {
        expect(marks.MARK_RULES_VERSION).to.equal(2);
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

        it('a line above the brows is the same formulation', () => {
            expect(clean('A line above the brows.').appearance).to.equal('Slight frown lines.');
        });
    });

    describe('age is preserved: wrinkles and lines are never softened', () => {
        const KEEP = [
            'An old man with deep wrinkles.',
            'A weathered face with heavy lines.',
            'Deep wrinkles across the forehead.',
            'Wrinkles around the eyes.',
            'A forehead deeply lined for his age.',
            'A face heavily wrinkled by the sun.',
            'Prominent folds around the mouth.',
        ];
        for (const text of KEEP) {
            it(text, () => {
                const r = clean(text);
                expect(r.appearance).to.equal(text);
                expect(r.changed).to.deep.equal([]);
            });
        }
    });

    describe('scars lose the intensifier, not the length or shape', () => {
        const CASES = [
            ['prominent', 'A prominent scar across the left cheek.', 'A scar across the left cheek.'],
            ['angry red', 'An angry red scar above the lip.', 'A scar above the lip.'],
            ['deep', 'A deep scar on his jaw.', 'A scar on his jaw.'],
            ['ugly', 'An ugly scar on the forehead.', 'A scar on the forehead.'],
            ['disfiguring', 'A disfiguring scar down the temple.', 'A scar down the temple.'],
            ['deep + long', 'A long deep scar across the cheek.', 'A long scar across the cheek.'],
            ['prominent + jagged', 'A jagged prominent scar on the chin.', 'A jagged scar on the chin.'],
        ];
        for (const [name, text, want] of CASES) {
            it(name, () => {
                expect(clean(text).appearance).to.equal(want);
            });
        }

        const KEEP = [
            'A long jagged scar across the left cheek.',
            'A thin pale scar on the chin.',
            'A small scar above the eyebrow.',
        ];
        for (const text of KEEP) {
            it(`keeps: ${text}`, () => {
                const r = clean(text);
                expect(r.appearance).to.equal(text);
                expect(r.changed).to.deep.equal([]);
            });
        }
    });

    describe('moles: size is softened, colour is kept', () => {
        it('a large dark mole → a small dark mole', () => {
            expect(clean('A large dark mole on her cheek.').appearance).to.equal('A small dark mole on her cheek.');
        });

        it('a prominent birthmark → a small birthmark', () => {
            expect(clean('A prominent birthmark on the temple.').appearance).to.equal('A small birthmark on the temple.');
        });

        it('a huge black mole → a small black mole', () => {
            expect(clean('A huge black mole above the lip.').appearance).to.equal('A small black mole above the lip.');
        });

        it('a dark mole is colour, not size — left alone', () => {
            const r = clean('A dark mole on the left cheek.');
            expect(r.appearance).to.equal('A dark mole on the left cheek.');
            expect(r.changed).to.deep.equal([]);
        });

        it('a small mole is already mild', () => {
            expect(clean('A small mole on the left cheek.').changed).to.deep.equal([]);
        });
    });

    describe('provenance: a user-edited field is never rewritten', () => {
        it('origin user keeps deep marks and the brow crease', () => {
            const text = 'A deep scar across the left cheek; a faint vertical crease between the brows.';
            const r = clean(text, { origin: 'user' });
            expect(r.appearance).to.equal(text);
            expect(r.changed).to.deep.equal([]);
        });

        it('origin text / imagined / web is cleaned', () => {
            for (const origin of ['text', 'imagined', 'web']) {
                expect(clean('A deep scar.', { origin }).appearance).to.equal('A scar.');
            }
        });

        it('no origin (pre-v4 analysis) is cleaned', () => {
            expect(clean('A deep scar.').appearance).to.equal('A scar.');
        });
    });

    describe('looks: the same rules, with a recorded version', () => {
        it('cleans the appearance of a look and records the rules version', () => {
            const { look, changed } = marks.cleanLook({
                id: 'coat',
                label: 'Coat',
                fields: { appearance: 'A faint vertical crease between the brows.', clothes: 'grey coat' },
            });
            expect(look.fields.appearance).to.equal('Slight frown lines.');
            expect(look.fields.clothes).to.equal('grey coat');
            expect(look.appearance_rules_version).to.equal(2);
            expect(changed).to.deep.equal(['A faint vertical crease between the brows']);
        });

        it('a user-origin look field is untouched, the version is still recorded', () => {
            const { look, changed } = marks.cleanLook({
                id: 'coat',
                label: 'Coat',
                provenance: { appearance: { origin: 'user' } },
                fields: { appearance: 'A deep scar.' },
            });
            expect(look.fields.appearance).to.equal('A deep scar.');
            expect(look.appearance_rules_version).to.equal(2);
            expect(changed).to.deep.equal([]);
        });

        it('a look without fields gets only the rules version', () => {
            expect(marks.cleanLook({ id: 'x', label: 'X' }).look).to.deep.equal({
                id: 'x', label: 'X', appearance_rules_version: 2,
            });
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
        const once = clean('A faint vertical crease between the brows; a deep scar; a large dark mole.').appearance;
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

describe('asymmetricMarks — «проверьте приметы» (0.13.0, IMAGE_REFERENCES Р25)', () => {
    const { asymmetricMarks } = require('../src/appearance-marks.cjs');
    const { expect } = require('chai');
    it('finds moles, scars and anything on one side; tells whether the side is the hero\'s own', () => {
        expect(asymmetricMarks('Young woman, oval face, small dark mole on the left cheek, grey eyes'))
            .to.deep.equal([{ text: 'small dark mole on the left cheek', side: 'left', side_clear: false }]);
        expect(asymmetricMarks('Man with a thin scar on his right temple and a short beard.'))
            .to.deep.equal([{ text: 'a thin scar on his right temple', side: 'right', side_clear: true }]);
        expect(asymmetricMarks('tattoo of an anchor; one-eyed').map((m) => m.side)).to.deep.equal([null, null]);
        expect(asymmetricMarks('hair parted on the left side')).to.have.length(1);
    });
    it('is silent about symmetric faces', () => {
        expect(asymmetricMarks('Slim adult man with a narrow face, high forehead, freckles, scarce hair, bright eyes')).to.deep.equal([]);
        expect(asymmetricMarks('')).to.deep.equal([]);
        expect(asymmetricMarks(null)).to.deep.equal([]);
    });
});
