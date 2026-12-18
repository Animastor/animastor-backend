// The default narrator voice is neutral (18.12.2026, «За пределами алгоритмов»:
// «slightly melancholic / slow literary / philosophical» came from this default,
// not from the analysis, and the text gives no ground for it).
'use strict';

const { expect } = require('chai');
const fs = require('fs');
const os = require('os');
const path = require('path');
const draft = require('../src/lazy-book/draft');

describe('default narrator voice: neutral, no invented emotion', () => {
    const EMOTION = /melanchol|philosoph|sad|gloom|dramatic|mysterious|reflective|slow literary/i;

    for (const language of ['ru', 'en', 'de']) {
        it(`${language}: calm and even, no emotion or genre tone`, () => {
            const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'narrator-'));
            try {
                expect(draft.ensureNarrator(dir, language)).to.equal(true);
                const n = JSON.parse(fs.readFileSync(path.join(dir, 'characters', 'narrator.json'), 'utf8'));
                expect(n.id).to.equal('narrator');
                expect(n.voice.timbre).to.not.match(EMOTION);
                expect(n.voice.manner).to.not.match(EMOTION);
                expect(n.voice.manner).to.match(/neutral/i);
                expect(n.voice.timbre).to.match(language === 'ru' ? /Native Russian pronunciation\.$/ : /Native English pronunciation\.$/);
            } finally {
                fs.rmSync(dir, { recursive: true, force: true });
            }
        });
    }
});
