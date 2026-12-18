const { expect } = require('chai');

// «За пределами алгоритмов» (18.12.2026, round 2):
//  - sc-a1da2b94: 7 of 9 units got the same frame «yura and svetlana standing
//    together before screens showing volunteer graphs». Repeated neighbouring
//    frames are found deterministically and redrawn by ONE repeat request;
//    what still repeats is logged.
//  - the negative must not forbid the light the location is described with
//    («bright daylight» for «bright natural light»); «surprise» is abstract.

function loadModule(callAI) {
    const proxyquire = require('proxyquire');
    return proxyquire('../src/services/agent/pipeline-steps', {
        './ai-caller': { callAI, logConversation: async () => {} },
        '../agent-session': {
            createStep: async () => ({ step_id: 'step-test' }),
            completeStep: async () => {},
            failStep: async () => {},
            updateSession: async () => {},
        },
    });
}

const SAME = 'yura and svetlana standing together before screens showing volunteer graphs, soft natural light';
const frame = (shot, prompt) => ({ image: { shot, prompt, negative: 'crowd' }, video: { action: prompt } });
const lab = () => ({
    title: 'Lab', type: 'dialogue', participants: [],
    location: { id: 'lab', environment: { lighting: 'bright natural light' } },
});
const units = (n) => Array.from({ length: n }, (_, i) => ({ text: `Реплика номер ${i + 1}.`, type: i % 2 ? 'dialogue' : 'narration' }));

describe('repeated frames — detection', () => {
    const { findRepeatedFrames, isRepeatedFrame } = loadModule(async () => ({ units: [] }));

    it('the incident: the same prompt with the same shot is a repeat', () => {
        const list = [frame('environment', 'quiet laboratory with biotech equipment'), frame('medium', SAME), frame('medium', SAME), frame('medium', SAME)];
        expect(findRepeatedFrames(list)).to.deep.equal([2, 3]);
    });

    it('a different shot of a similar prompt is not a repeat; an identical prompt is, whatever the shot', () => {
        const similar = 'yura and svetlana standing before screens showing volunteer graphs, soft light';
        expect(isRepeatedFrame(frame('medium', SAME), frame('close', similar))).to.equal(false);
        expect(isRepeatedFrame(frame('medium', SAME), frame('medium', similar))).to.equal(true);
        expect(isRepeatedFrame(frame('medium', SAME), frame('close', SAME))).to.equal(true);
    });

    it('a different main subject is not a repeat', () => {
        expect(isRepeatedFrame(frame('medium', SAME), frame('medium', 'a crowded city street where people walk staring at glowing feeds'))).to.equal(false);
    });
});

describe('repeated frames — one repeat request in stepCreateVisuals', () => {
    it('redraws only the repeated units, once', async () => {
        const calls = [];
        const mod = loadModule(async (messages) => {
            calls.push(messages);
            if (calls.length === 1) {
                return { units: [frame('medium', SAME), frame('medium', SAME), frame('medium', SAME)] };
            }
            return {
                units: [
                    { unit: 2, image: { shot: 'detail', prompt: 'a graph of volunteer brain activity with a long flat line', negative: 'people' }, video: { action: 'the line slowly flickers' } },
                    { unit: 3, image: { shot: 'wide', prompt: 'a crowded street of people staring at glowing feeds', negative: 'empty street' }, video: { action: 'people walk' } },
                ],
            };
        });
        const out = await mod.stepCreateVisuals('sess', lab(), units(3), 0, [], [], 0, () => {}, null, {}, {});
        expect(calls).to.have.length(2);
        const ask = calls[1][calls[1].length - 1].content;
        expect(ask).to.include('Unit 2');
        expect(ask).to.include('Unit 3');
        expect(ask).to.not.include('Unit 1 (');
        expect(out[0].image.prompt).to.equal(SAME);
        expect(out[1].image).to.include({ shot: 'detail' });
        expect(out[2].image).to.include({ shot: 'wide' });
        expect(out[2].video.action).to.equal('people walk');
        expect(mod.findRepeatedFrames(out)).to.deep.equal([]);
    });

    it('does not ask again when the repeat answer still repeats — only a warning', async () => {
        let n = 0;
        const warns = [];
        const orig = console.warn;
        console.warn = (m) => warns.push(String(m));
        try {
            const mod = loadModule(async () => {
                n++;
                return n === 1
                    ? { units: [frame('medium', SAME), frame('medium', SAME)] }
                    : { units: [{ unit: 2, image: { shot: 'medium', prompt: SAME } }] };
            });
            const out = await mod.stepCreateVisuals('sess', lab(), units(2), 4, [], [], 0, () => {}, null, {}, {});
            expect(n).to.equal(2);
            expect(out).to.have.length(2);
        } finally {
            console.warn = orig;
        }
        expect(warns.some((w) => w.includes('visual_frames_repeated') && w.includes('"scene_index":4'))).to.equal(true);
    });

    it('makes no repeat request when the frames differ', async () => {
        let n = 0;
        const mod = loadModule(async () => {
            n++;
            return { units: [frame('wide', 'quiet laboratory with biotech equipment'), frame('medium', SAME)] };
        });
        await mod.stepCreateVisuals('sess', lab(), units(2), 0, [], [], 0, () => {}, null, {}, {});
        expect(n).to.equal(1);
    });

    it('the rule asks for different neighbours and for showing what a speech is about', () => {
        const rules = require('fs').readFileSync(require('path').join(__dirname, '../ai/rules/visuals.md'), 'utf8');
        expect(rules).to.include('Neighbouring units');
        expect(rules).to.include('or by the MAIN SUBJECT');
    });
});

describe('negative — no contradiction with the described light', () => {
    const { sanitizeNegative } = loadModule(async () => ({ units: [] }));

    it('the incident: «bright daylight» is dropped for a lab with «bright natural light»', () => {
        expect(sanitizeNegative('crowd, bright daylight, historical clothing', { lighting: 'bright natural light' }))
            .to.equal('crowd, historical clothing');
    });

    it('keeps it for a location with soft light, and drops a dark term when the prompt is at night', () => {
        expect(sanitizeNegative('crowd, bright daylight', { lighting: 'soft natural light' })).to.equal('crowd, bright daylight');
        expect(sanitizeNegative('dark shadows, crowd', { prompt: 'yura walking a dim corridor at night' })).to.equal('crowd');
    });

    it('«surprise» is an abstract word', () => {
        expect(sanitizeNegative('surprise, crowd')).to.equal('crowd');
    });

    it('stepCreateVisuals applies the location lighting', async () => {
        const mod = loadModule(async () => ({ units: [{ image: { shot: 'wide', prompt: 'yura in the lab', negative: 'crowd, bright daylight, surprise' }, video: { action: 'yura walks' } }] }));
        const out = await mod.stepCreateVisuals('sess', lab(), units(1), 0, [], [], 0, () => {}, null, {}, {});
        expect(out[0].image.negative).to.equal('crowd');
    });
});
