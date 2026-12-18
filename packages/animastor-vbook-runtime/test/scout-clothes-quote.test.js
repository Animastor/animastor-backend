// The scout cache keeps the clothes quote (provenance.clothes of a big book).
'use strict';
const { expect } = require('chai');
const ip = require('../src/imagined-passports.cjs');

describe('scoutEntry: clothes_quote', () => {
    const src = 'Он носил простую тёмно-серую куртку. Юре было около тридцати лет.';
    it('kept when given, absent otherwise', () => {
        const a = ip.scoutEntry(src, { start: 0, end: src.length }, { found: true, appearance: 'About thirty.', clothes: 'Dark grey jacket.', quote: 'Юре было около тридцати лет.', source_offset: 37, clothes_quote: 'Он носил простую тёмно-серую куртку.' });
        expect(a.clothes_quote).to.equal('Он носил простую тёмно-серую куртку.');
        const b = ip.scoutEntry(src, { start: 0, end: src.length }, { found: true, appearance: 'About thirty.', quote: 'Юре было около тридцати лет.' });
        expect(b).to.not.have.property('clothes_quote');
    });
});
