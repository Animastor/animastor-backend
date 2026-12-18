// ======================================================
// Cached scenes and the scene save guard — no paragraph is saved twice
// ======================================================
// 2026-12-18, «За пределами алгоритмов»: the first window's AI returned four
// scenes for a window of three. The fourth went to cached_scenes WITHOUT source
// offsets; processing the cache saved it as is and left currentOffset where it
// was, so the next AI window analysed the same paragraph again — two scenes
// with the same text, the narrator read it twice.
//
// Fix: anchorCachedScenes gives cached scenes their offsets (and the next
// offset after them); the save guard drops a scene without offsets or one that
// overlaps a scene already in the book.

const { expect } = require('chai');
const { anchorCachedScenes, annotateUnitSpans } = require('../src/services/agent/pipeline-runner');
const { filterScenes } = require('../src/services/agent/scene-save-guard');

const P1 = 'First paragraph of the window tells how the city slept under a grey sky.';
const P2 = 'Second paragraph follows the night train across the river to the station.';
const P3 = 'Third paragraph: but the world did not become calmer, and the noise grew.';
const P4 = 'Fourth paragraph opens the next chapter with a new hero at the lab.';
const SOURCE = `Prologue\n\n${P1}\n\n${P2}\n\n${P3}\n\n${P4}\n`;
const at = (p) => SOURCE.indexOf(p);

describe('anchorCachedScenes — cached scenes get offsets', () => {
    it('anchors the cached scene right after the saved ones and returns the next offset', () => {
        const from = at(P2) + P2.length;            // where the window scenes ended
        const r = anchorCachedScenes(SOURCE, from, [{ type: 'narration', text: P3 }]);
        expect(r.ok).to.equal(true);
        expect(r.scenes[0].source_start).to.equal(at(P3));
        expect(r.scenes[0].source_end).to.equal(at(P3) + P3.length);
        expect(r.nextOffset).to.be.greaterThan(at(P3) + P3.length - 1);
        expect(SOURCE.slice(r.nextOffset).trim().startsWith('Fourth')).to.equal(true);
    });

    it('anchors several cached scenes in order', () => {
        const from = at(P2) + P2.length;
        const r = anchorCachedScenes(SOURCE, from, [{ text: P3 }, { text: P4 }]);
        expect(r.ok).to.equal(true);
        expect(r.scenes.map(s => s.source_start)).to.deep.equal([at(P3), at(P4)]);
    });

    it('refuses a cache that does not follow the text from the offset', () => {
        // the cache skips P3 — visible text between offset and the scene
        const from = at(P2) + P2.length;
        expect(anchorCachedScenes(SOURCE, from, [{ text: P4 }]).ok).to.equal(false);
        // the cache repeats text that is already behind the offset
        expect(anchorCachedScenes(SOURCE, from, [{ text: P2 }]).ok).to.equal(false);
    });

    it('gives the units of a cached scene their own offsets inside the scene span', () => {
        const scene = { text: P3 };
        const [a, b] = P3.split(', and ');
        const units = annotateUnitSpans(scene, [{ text: a + ',' }, { text: 'and ' + b }],
            { source_start: at(P3), source_end: at(P3) + P3.length }, 0);
        expect(units[0].source_start).to.equal(at(P3));
        expect(units[1].source_start).to.be.greaterThan(units[0].source_start);
        expect(units[1].source_end).to.equal(at(P3) + P3.length);
    });
});

describe('scene save guard — a scene is saved once and only with offsets', () => {
    const existing = [
        { scene_id: 'sc-a', source_start: at(P1), source_end: at(P2) + P2.length, opening: '' },
    ];

    it('the incident: a cached scene without offsets is not saved', () => {
        const r = filterScenes([{ text: P3, units: [{ text: P3 }] }], existing);
        expect(r.scenes).to.have.length(0);
        expect(r.dropped[0].reason).to.equal('no_source_offsets');
    });

    it('the incident: the AI scene of the next window with the same text is dropped when it overlaps', () => {
        const saved = { scene_id: 'sc-b', source_start: at(P3), source_end: at(P3) + P3.length, opening: '' };
        const repeat = { text: P3, source_start: at(P3) - 2, source_end: at(P3) + P3.length };
        const r = filterScenes([repeat], [...existing, saved]);
        expect(r.scenes).to.have.length(0);
        expect(r.dropped[0]).to.include({ reason: 'source_overlap', other: 'sc-b' });
    });

    it('drops a scene whose text opens like a saved scene even when its offsets do not overlap', () => {
        const { opening } = require('../src/services/agent/scene-save-guard');
        const saved = { scene_id: 'sc-b', source_start: 10, source_end: 20, opening: opening(P3) };
        const r = filterScenes([{ text: P3, source_start: at(P3), source_end: at(P3) + P3.length }], [saved]);
        expect(r.scenes).to.have.length(0);
        expect(r.dropped[0]).to.include({ reason: 'same_text', other: 'sc-b' });
    });

    it('drops the second of two overlapping scenes inside one batch', () => {
        const s1 = { text: P3, source_start: at(P3), source_end: at(P3) + P3.length };
        const s2 = { text: P3, source_start: at(P3), source_end: at(P3) + P3.length };
        const r = filterScenes([s1, s2], []);
        expect(r.scenes).to.deep.equal([s1]);
        expect(r.dropped[0].index).to.equal(1);
    });

    it('keeps an anchored scene that follows the saved ones', () => {
        const s = { text: P3, source_start: at(P3), source_end: at(P3) + P3.length };
        const r = filterScenes([s], existing);
        expect(r.scenes).to.deep.equal([s]);
        expect(r.dropped).to.have.length(0);
    });
});

describe('guardScenesForSave — against the chapters on disk', () => {
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    const { guardScenesForSave } = require('../src/services/agent/scene-save-guard');

    it('the incident replayed: saved prologue scenes, then a scene without offsets and a repeat of 856–1400', () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scene-guard-'));
        try {
            fs.writeFileSync(path.join(dir, 'ch-prolog.json'), JSON.stringify({
                scenes: [
                    { scene_id: 'sc-1', source_start: 55, source_end: 854, text: P1 },
                    { scene_id: 'sc-4', source_start: 856, source_end: 1400, text: P3 },
                ],
            }));
            const warns = [];
            const orig = console.warn;
            console.warn = (m) => warns.push(String(m));
            let r;
            try {
                r = guardScenesForSave('book-x', [
                    { text: P3 },                                              // cached, no offsets
                    { text: P3, source_start: 856, source_end: 1400 },          // the AI repeat
                    { text: P4, source_start: 1416, source_end: 2229 },         // the next chapter — kept
                ], { window: 2, chapterDir: dir });
            } finally {
                console.warn = orig;
            }
            expect(r.scenes.map(s => s.source_start)).to.deep.equal([1416]);
            expect(r.dropped.map(d => d.reason)).to.deep.equal(['no_source_offsets', 'source_overlap']);
            expect(r.warnings).to.have.length(2);
            expect(warns.filter(w => w.includes('scene_dropped_on_save'))).to.have.length(2);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
});
