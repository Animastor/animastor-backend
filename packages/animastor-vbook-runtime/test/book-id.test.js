'use strict';

// generateBookId must always produce an id the storage grammar accepts
// (safe-paths BOOK_ID_RE: first character is a letter or digit). The import
// of a TXT whose title has no usable character left (separators only, or a
// name mangled by the multipart latin1 decoding seen on 2026-11-29) used to
// yield `_<ms>` and was refused with 400 INVALID_BOOK_ID.

const { expect } = require('chai');

const { generateBookId } = require('../src/lazy-book/paths');
const { isValidBookId } = require('../src/safe-paths');

describe('generateBookId', () => {
    it('keeps a Cyrillic title as the slug and returns a valid id', () => {
        const id = generateBookId('За пределами алгоритмов');
        expect(id).to.match(/^за_пределами_алгоритмов_\d+$/);
        expect(isValidBookId(id)).to.equal(true);
    });

    it('never starts with "_", whatever the title', () => {
        const titles = [
            'За пределами алгоритмов',
            '  За пределами алгоритмов  ',
            '— ... !?',
            '!!!',
            '.txt',
            '🎬🎬',
            '',
            '   ',
            null,
            undefined,
        ];
        for (const title of titles) {
            const id = generateBookId(title);
            expect(id, `title=${JSON.stringify(title)}`)
                .to.match(/^[A-Za-z0-9Ѐ-ӿ][A-Za-z0-9Ѐ-ӿ_-]*_\d+$/);
            expect(isValidBookId(id), `title=${JSON.stringify(title)} → ${id}`).to.equal(true);
        }
    });

    it('falls back to "book" when the slug is empty', () => {
        expect(generateBookId('— ... !?')).to.match(/^book_\d+$/);
        expect(generateBookId()).to.match(/^imported_\d+$/);
    });

    it('strips a trailing separator left by the 48-character cut', () => {
        const id = generateBookId('a'.repeat(47) + ' bb');
        expect(id).to.match(/^a{47}_\d+$/);
        expect(isValidBookId(id)).to.equal(true);
    });
});
