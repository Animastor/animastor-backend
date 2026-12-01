// ======================================================
// The passport is the permanent look (VBOOK_FORMAT_V4 §4, owner 01.12)
// ======================================================
// The three prompts that WRITE a passport (characters, appearance_search,
// imagined_passport) carry one shared block "Passport = permanent look"; the
// invitation to put posture and the emotion of a moment into the passport is
// gone.

'use strict';

const fs = require('fs');
const path = require('path');
const { expect } = require('chai');

const RULES_DIR = path.join(__dirname, '..', 'ai', 'rules');
const rule = (name) => fs.readFileSync(path.join(RULES_DIR, `${name}.md`), 'utf8');
const blockOf = (text) => {
    const m = text.match(/## Passport = permanent look\n[\s\S]*?\n(?=\n|$)/);
    return m ? m[0] : null;
};
const AUTHORS = ['characters', 'appearance_search', 'imagined_passport'];

describe('passport = permanent look (prompts)', () => {
    it('each passport author carries the same block, once', () => {
        const blocks = AUTHORS.map((n) => blockOf(rule(n)));
        for (const [i, b] of blocks.entries()) {
            expect(b, AUTHORS[i]).to.be.a('string');
            expect(rule(AUTHORS[i]).split('## Passport = permanent look').length - 1, AUTHORS[i]).to.equal(1);
        }
        expect(blocks[1]).to.equal(blocks[0]);
        expect(blocks[2]).to.equal(blocks[0]);
    });

    it('the block: neutral sheet, true in ANY scene, the frame owns the moment, why, self-check', () => {
        const b = blockOf(rule('characters'));
        expect(b).to.include('neutral full-length character sheet');
        expect(b).to.include('true in ANY scene of the book');
        expect(b).to.include('`image.prompt`');
        expect(b).to.include('`video.action`');
        expect(b).to.include("the sheet's\nown pose is not written");
        expect(b).to.include('injects the passport into EVERY frame of the\nbook');
        expect(b).to.include('runs, flies,');
        expect(b).to.include('a permanent feature of the face');
        expect(b).to.include('only when the text says the');
    });

    it('expression is gone from the description order; posture is no longer invited', () => {
        for (const n of AUTHORS) {
            expect(rule(n), n).to.not.match(/eyes → expression/);
            expect(rule(n), n).to.not.match(/hair, eyes, build, expression/);
            expect(rule(n), n).to.not.match(/^expression, distinctive marks/m);
        }
        expect(rule('imagined_passport')).to.not.include('posture and expression');
        expect(rule('imagined_passport')).to.include('permanent facial feature');
        expect(rule('characters')).to.include('eyes → permanent facial features');
    });

    it('appearance_search: a situation in the text is not carried into the fields; the quote stays verbatim', () => {
        const s = rule('appearance_search');
        expect(s).to.include('Take from it only what\nis permanent');
        expect(s).to.include('`quote` stays verbatim');
    });

    it('imagined_passport: one short good / bad example on an invented hero', () => {
        const s = rule('imagined_passport');
        expect(s).to.include('Example (an invented lighthouse keeper)');
        expect(s).to.include('not a passport:');
    });

    it('the block is outside the imagined_passports markers: both modes of characters.md carry it', () => {
        const { characterPrompt } = require('@animastor/ai-analysis/tasks/character-analyzer');
        expect(characterPrompt(rule('characters'), false)).to.include('## Passport = permanent look');
        expect(characterPrompt(rule('characters'), true)).to.include('## Passport = permanent look');
    });
});
