const { expect } = require('chai');

// «За пределами алгоритмов» (18.12.2026): the visuals agent wrote its own
// image.style per unit («cinematic sci-fi» in the prologue, «cinematic» in
// chapter 1) and abstract words into image.negative (iu-5ccce5d0 «silence»).
// The style of every unit is the book's (bible.render_rules.style through
// resolveVisualStyle); the negative keeps only visible things.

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

const scene = () => ({ title: 'Prologue', type: 'narration', location: { id: 'city' }, participants: [] });

describe('stepCreateVisuals: one book style, visible negatives', () => {
    it('drops the style the model wrote and the abstract negative terms', async () => {
        let system = '';
        const mod = loadModule(async (messages) => {
            system = messages[0].content;
            return {
                units: [
                    { image: { shot: 'close', prompt: 'abstract network of glowing lines', style: 'cinematic sci-fi', negative: 'people, faces, bright colors, silence' }, video: { action: 'light pulses travel along lines' } },
                    { image: { shot: 'wide', prompt: 'busy city street', style: 'cinematic', negative: 'wonder, awe, empty streets, calm expressions' }, video: { action: 'pedestrians walk' } },
                    { image: { shot: 'wide', prompt: 'quiet lab', negative: 'silence' }, video: { action: 'slow drift' } },
                ],
            };
        });
        const units = [
            { text: 'Мысль, подключённая к сети, больше не знала тишины.', type: 'narration' },
            { text: 'Очень быстро чудеса перестали казаться чудесами.', type: 'narration' },
            { text: 'Там были тихие лаборатории.', type: 'description' },
        ];
        const out = await mod.stepCreateVisuals('sess', scene(), units, 0, [], [], 0, () => {}, null, {}, {});
        expect(out.map((u) => u.image.style)).to.deep.equal([undefined, undefined, undefined]);
        expect(out[0].image.negative).to.equal('people, faces, bright colors');
        expect(out[1].image.negative).to.equal('empty streets, calm expressions');
        expect(out[2].image.negative).to.equal(undefined);
        expect(JSON.parse(JSON.stringify(out[0])).image).to.not.have.property('style');

        // the rule tells the model why
        expect(system).to.not.include('"style": "visual style if different from scene default"');
        expect(system).to.include('read by the NARRATOR');
        expect(system).to.include('close-up of <id> speaking');
    });

    it('sanitizeNegative keeps unknown and multi-word terms', () => {
        const { sanitizeNegative } = loadModule(async () => ({ units: [] }));
        expect(sanitizeNegative('crowd, Silence , quiet atmosphere, awe')).to.equal('crowd, quiet atmosphere');
        expect(sanitizeNegative(undefined)).to.equal(undefined);
        expect(sanitizeNegative('silence, calm')).to.equal(undefined);
    });
});
