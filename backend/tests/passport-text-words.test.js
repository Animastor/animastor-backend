// ======================================================
// Passport authors: exact hair colours, body devices, one outfit
// ======================================================
// «За пределами алгоритмов» (18.12.2026, round 2): «русые» became
// «light-blond» (Светлана), «светло-русые» too (Юра); Светлана's switched-off
// interface was missing from video_tokens; her clothes carried «later a
// light-grey station jumpsuit» from chapter 4. The three prompts that write a
// passport carry one shared block for this.

'use strict';

const fs = require('fs');
const path = require('path');
const { expect } = require('chai');

const RULES_DIR = path.join(__dirname, '..', 'ai', 'rules');
const rule = (name) => fs.readFileSync(path.join(RULES_DIR, `${name}.md`), 'utf8');
const HEAD = '## Text words, exact — hair colour, body devices, one outfit';
const blockOf = (text) => {
    const m = text.match(/## Text words, exact — hair colour, body devices, one outfit\n[\s\S]*?\n(?=\n|$)/);
    return m ? m[0] : null;
};
const AUTHORS = ['characters', 'appearance_search', 'imagined_passport'];

describe('passport authors: exact text words (prompts)', () => {
    it('each passport author carries the same block, once', () => {
        const blocks = AUTHORS.map((n) => blockOf(rule(n)));
        for (const [i, b] of blocks.entries()) {
            expect(b, AUTHORS[i]).to.be.a('string');
            expect(rule(AUTHORS[i]).split(HEAD).length - 1, AUTHORS[i]).to.equal(1);
        }
        expect(blocks[1]).to.equal(blocks[0]);
        expect(blocks[2]).to.equal(blocks[0]);
    });

    it('the hair dictionary: русые / светло-русые / тёмно-русые', () => {
        const b = blockOf(rule('characters'));
        expect(b).to.include('русые → "light brown" (or "ash brown")');
        expect(b).to.include('светло-русые → "dark blond"');
        expect(b).to.include('тёмно-русые → "medium brown"');
        expect(b).to.include('"Light blond" is never a translation of русые or светло-русые.');
    });

    it('a body device and its state go to video_tokens of every hero who has it', () => {
        const b = blockOf(rule('characters'));
        expect(b).to.include('EVERY hero who has it');
        expect(b).to.include('"switched-off interface strip behind ear"');
        expect(b).to.include('AND as one of the `video_tokens`');
    });

    it('clothes are the first outfit; a later change is not in the passport', () => {
        const b = blockOf(rule('characters'));
        expect(b).to.include('where the text first describes them');
        expect(b).to.include('no "later",');
    });
});
