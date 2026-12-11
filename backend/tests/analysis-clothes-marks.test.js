// ======================================================
// Clothes name colour and cut; marks are written softly (IMAGE_REFERENCES §11)
// ======================================================
// Spike 2 §3.2–3.3: a generic garment ("a plain long-sleeve cotton shirt")
// changes colour and shape from frame to frame, and "a faint vertical crease
// between the brows" becomes a red scar on the forehead. The two prompts that
// WRITE a passport from the analysis (characters, imagined_passport) must ask
// for colour + cut in `clothes` and for mild, literal marks.
// appearance_search only restates the text and must not invent a colour.

'use strict';

const fs = require('fs');
const path = require('path');
const { expect } = require('chai');

const RULES_DIR = path.join(__dirname, '..', 'ai', 'rules');
const rule = (name) => fs.readFileSync(path.join(RULES_DIR, `${name}.md`), 'utf8');

// The block both passport authors carry (a snapshot: change it in the test
// together with both prompts).
const MARKS_BLOCK = [
    '## Distinctive marks — softly, and only when they matter',
    'Image models enlarge whatever a mark is called: "a faint vertical crease between the brows" becomes a red',
    'scar on the forehead. Name a mark (crease, wrinkle, scar, mole, birthmark) only when it is a real,',
    'permanent feature the hero needs, and keep it mild and literal:',
    '- Good: "slight frown lines between the brows", "a thin pale scar on the chin", "a small mole above the lip".',
    '- Bad: "a faint vertical crease between the brows", "deep wrinkles", "a prominent scar", "a large dark mole".',
    'Never add intensity to a mark (deep, prominent, pronounced, sharp, dramatic, heavy, angry, jagged) and do',
    'not invent marks the text does not give. In `video_tokens` prefer neutral anchors ("dark brown hair",',
    '"round glasses") over a mark: a short token such as "crease between brows" is enlarged just as much.',
].join('\n');

const blockOf = (text) => {
    const m = text.match(/## Distinctive marks — softly, and only when they matter\n[\s\S]*?(?=\n\n)/);
    return m ? m[0] : null;
};

describe('analysis prompts: clothes + marks (IMAGE_REFERENCES §11)', () => {
    describe('clothes name the colour and the cut of every garment', () => {
        const AUTHORS = ['characters', 'imagined_passport'];

        for (const name of AUTHORS) {
            it(`${name}: requires colour and cut, forbids a generic garment`, () => {
                const s = rule(name);
                const flat = s.replace(/\s+/g, ' ');
                expect(flat, name).to.include('Name the COLOUR and the CUT (style) of every garment');
                expect(flat, name).to.include('light grey button-up shirt, dark navy trousers, brown leather shoes');
                expect(s, name).to.include('"plain shirt"');
                expect(s, name).to.include('"simple clothes"');
            });
        }

        it('characters: the rule lives in the `clothes` field description', () => {
            const s = rule('characters');
            const field = s.split('\n').find((line) => line.startsWith('- clothes:'));
            expect(field).to.include('Name the COLOUR and the CUT (style) of every garment');
        });

        it('imagined_passport: the rule lives in the `clothes` output field', () => {
            const s = rule('imagined_passport');
            const i = s.indexOf('- `clothes`');
            expect(i).to.be.greaterThan(-1);
            expect(s.slice(i, i + 600)).to.include('Name the COLOUR and the CUT (style) of every garment');
        });

        it('appearance_search still only restates the text — it never demands an invented colour', () => {
            const s = rule('appearance_search');
            expect(s).to.not.include('Name the COLOUR and the CUT');
            expect(s).to.include('only restate what the text says');
        });
    });

    describe('marks are written softly', () => {
        it('both passport authors carry the same snapshot block, once', () => {
            const characters = rule('characters');
            const imagined = rule('imagined_passport');
            expect(blockOf(characters)).to.equal(MARKS_BLOCK);
            expect(blockOf(imagined)).to.equal(MARKS_BLOCK);
            for (const s of [characters, imagined]) {
                expect(s.split('## Distinctive marks').length - 1).to.equal(1);
            }
        });

        it('the bad example is marked as bad; the mild formulation is the good one', () => {
            const block = blockOf(rule('characters'));
            const good = block.split('\n').find((line) => line.startsWith('- Good:'));
            const bad = block.split('\n').find((line) => line.startsWith('- Bad:'));
            expect(good).to.include('slight frown lines between the brows');
            expect(bad).to.include('a faint vertical crease between the brows');
        });

        it('intensity words and invented marks are forbidden; video_tokens avoid marks too', () => {
            const block = blockOf(rule('characters'));
            expect(block).to.include('Never add intensity to a mark');
            expect(block).to.include('do\nnot invent marks');
            expect(block).to.include('In `video_tokens` prefer neutral anchors');
        });

        it('characters: the block is outside the imagined_passports markers (both modes carry it)', () => {
            const { characterPrompt } = require('@animastor/ai-analysis/tasks/character-analyzer');
            expect(characterPrompt(rule('characters'), false)).to.include('## Distinctive marks');
            expect(characterPrompt(rule('characters'), true)).to.include('## Distinctive marks');
        });
    });
});
