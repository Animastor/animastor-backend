// IMAGE_REFERENCES.md §4 (Р20–Р25): a frame of a book with image_profile=reference —
// prompt, plan lines, footwear, negative prompt, workflow. Pure: no PG, no disk.
'use strict';

const { expect } = require('chai');
const fs = require('fs');
const path = require('path');
const rf = require('../src/image/reference-frame');
const { buildIUWorkflow } = require('../src/image/iu-workflow');

const provider = () => {
    const wf = require('animastor-comfyui-workflow-connector').workflowLoader;
    wf.configure({ workflowsDir: path.join(__dirname, '../ai/workflows'), connectorsDir: path.join(__dirname, '../ai/connectors') });
    wf.loadWorkflows();
};

const EPOCH = 'A coastal town at the end of summer.';
const book = () => ({
    manifest: { build_id: 'b' }, book: { language: 'en' }, bible: { epoch: EPOCH, render_rules: { style: 'cinematic_photorealism' } },
    heroes: [
        { id: 'yura', name: 'Юра', passport: { appearance: 'Athletic man, short light-blond hair', clothes: 'Dark olive crew-neck t-shirt, black trousers, olive loafers' },
            looks: [{ id: 'suit', name: 's', fields: { clothes: 'grey suit, brown oxfords' } }] },
        { id: 'svetlana', name: 'Светлана', aliases: ['Света'], passport: { appearance: 'Slender woman, a mole on her left cheek', clothes: 'Sage green knee-length dress, brown knitted cardigan, beige ballet flats' } },
        { id: 'anna', name: 'Анна', passport: { appearance: 'Tall woman', clothes: 'red coat' } },
        { id: 'porter', name: 'Porter', passport: { appearance: '', clothes: 'uniform' } },
    ],
    locations: { office: { description: 'modern office interior', environment: { time: 'daytime' } }, square: { description: 'a crowded market square' } },
});
const scene = (over = {}) => ({ chapter_id: 'c', scene_id: 's', chapter: {}, payload: { participants: ['yura', 'svetlana'], location: { id: 'office' }, ...over } });
const unit = (shot, state, prompt = 'yura at a desk', over = {}) => ({ id: 'iu-1', state, image: { shot, prompt, ...over } });
const sha = (c) => c.repeat(64);
const SHAS = { 'yura.full': sha('a'), 'yura.waist': sha('b'), 'svetlana.full': sha('c'), 'svetlana.waist': sha('d'), 'anna.waist': sha('e'), 'anna.full': sha('f') };
const refOf = (h, l, v) => ({ path: `/x/${h}.${l}.${v}.png`, sha256: SHAS[`${h}.${v}`], bytes: 10 });
const build = (u, o = {}) => rf.buildReferenceFrame(u, o.scene || scene(), o.book || book(), { mode: o.mode || 'quality', refOf: o.refOf || refOf, framesOf: o.framesOf });

before(() => provider());

describe('reference frame — prompt and references (§4.1, §4.2)', () => {
    it('close-up of one hero: the exact form of test 7 — plan, role, Scene without appearance and shoes, plan; A-waist', () => {
        const f = build(unit('close-up', { yura: 'thoughtful' }));
        expect(f.prompt).to.equal('Close-up shot: the face of yura fills half of the frame. '
            + 'Picture 1 — yura: identity and clothing of this person, ignore background, pose and lighting. '
            + `Scene: cinematic photorealism, ${EPOCH}, modern office interior, daytime, close-up shot, `
            + 'yura: Dark olive crew-neck t-shirt, black trousers, thoughtful, yura at a desk. '
            + 'Close-up shot, framed on the face and shoulders.');
        expect(f.refs).to.deep.equal([{ hero: 'yura', look: 'base', variant: 'waist', sha256: SHAS['yura.waist'] }]);
        expect(f.inputs).to.deep.equal([{ name: `iref_${'b'.repeat(32)}.png`, path: '/x/yura.base.waist.png', sha256: SHAS['yura.waist'], bytes: 10 }]);
        expect(f.negative).to.equal('other people, crowd');
    });

    it('a dialogue: both names in the plan lines, Picture 1 / 2 in the order of image1 / image2', () => {
        const f = build(unit('medium', { yura: 'calm', svetlana: 'sad' }, 'yura and svetlana in a corridor'));
        expect(f.prompt).to.match(/^Waist-up medium shot of two people, yura and svetlana\. Picture 1 — yura: .* Picture 2 — svetlana: /);
        expect(f.prompt).to.match(/Waist-up medium shot of both, the frame ends at the waist\.$/);
        expect(f.prompt).to.not.match(/loafers|flats|blond|mole/);
        expect(f.workflow['201'].inputs.image).to.equal(f.inputs[0].name);
        expect(f.workflow['202'].inputs.image).to.equal(f.inputs[1].name);
        expect(f.workflow['108'].inputs.image1).to.deep.equal(['201', 0]);
        expect(f.workflow['108'].inputs.image2).to.deep.equal(['202', 0]);
    });

    it('wide → A and the shoes; everything else → A-waist and no shoes', () => {
        const w = build(unit('wide', { yura: 'calm' }));
        expect(w.refs[0].variant).to.equal('full');
        expect(w.prompt).to.match(/^Full-length shot of yura\./);
        expect(w.prompt).to.include('olive loafers').and.to.match(/Full-length shot, the whole body from head to shoes\.$/);
        for (const s of ['medium', 'medium_close', 'close', 'close-up', 'reaction', 'detail', 'whatever']) {
            const f = build(unit(s, { yura: 'calm' }));
            expect(f.refs[0].variant, s).to.equal('waist');
            expect(f.prompt, s).to.not.include('loafers');
        }
        expect(build(unit(undefined, { yura: 'calm' })).refs[0].variant, 'no shot = wide shot').to.equal('full');
        expect(build(unit('detail', { yura: 'calm' })).prompt).to.match(/^Picture 1/);
    });

    it('a look of the scene: its A, its clothes; scene.look_patch is marked', () => {
        const seen = [];
        const f = build(unit('medium', { yura: 'calm' }), { scene: scene({ looks: { yura: 'suit' } }), refOf: (h, l, v) => { seen.push([h, l, v]); return refOf(h, l, v); } });
        expect(seen).to.deep.equal([['yura', 'suit', 'waist']]);
        expect(f.prompt).to.include('yura: grey suit, calm');
        const p = build(unit('medium', { yura: 'calm' }), { scene: scene({ look_patch: { yura: { clothes: 'wet black raincoat' } } }) });
        expect(p.look_patch).to.deep.equal(['yura']);
        expect(p.prompt).to.include('yura: wet black raincoat, calm');
    });

    it('3+ heroes (Р15): the two with the most frames get references, the third goes by its passport line', () => {
        const n = { yura: 5, svetlana: 1, anna: 9 };
        const u = unit('medium', { yura: 'calm', svetlana: 'sad', anna: 'angry' }, 'a talk');
        const f = build(u, { framesOf: (h) => n[h] });
        expect(f.refs.map((r) => r.hero)).to.deep.equal(['yura', 'anna']);
        expect(f.refs_truncated).to.deep.equal(['svetlana']);
        expect(f.prompt).to.include('svetlana: Slender woman, a mole on her left cheek, Sage green');
        expect(f.only_heroes).to.equal(false);
        expect(f.negative).to.equal('');
        expect(build(u, { framesOf: () => 1 }).refs.map((r) => r.hero), 'a tie → the order of the frame').to.deep.equal(['yura', 'svetlana']);
    });

    it('a hero without a usable reference → needs, no silent passport line', () => {
        const f = build(unit('medium', { yura: 'calm' }), { refOf: () => ({ reason: 'missing' }) });
        expect(f.needs).to.deep.equal([{ hero: 'yura', look: 'base', reason: 'missing' }]);
        expect(f.prompt).to.not.include('blond');
    });
});

// Р4 изменено 18.12.2026: a hero whose reference cannot be had is drawn by its text, the frame is not held
describe('reference frame — a hero by text (asText)', () => {
    const svetlanaByText = (h, l, v) => (h === 'svetlana' ? { reason: 'missing' } : refOf(h, l, v));
    it('the hero gets its passport line, no Picture role, no input; the other keeps its reference; not needs', () => {
        const asked = [];
        const f = rf.buildReferenceFrame(unit('medium', { yura: 'calm', svetlana: 'sad' }, 'a talk'), scene(), book(), {
            mode: 'quality', refOf: svetlanaByText, asText: (h, l, why) => { asked.push([h, l, why]); return 'auto_failed'; },
        });
        expect(asked).to.deep.equal([['svetlana', 'base', 'missing']]);
        expect(f.needs).to.deep.equal([]);
        expect(f.text_heroes).to.deep.equal([{ hero: 'svetlana', look: 'base', reason: 'auto_failed' }]);
        expect(f.refs.map((r) => r.hero)).to.deep.equal(['yura']);
        expect(f.inputs).to.have.length(1);
        expect(f.prompt).to.include('Picture 1');
        expect(f.prompt).to.not.include('Picture 2');
        expect(f.prompt).to.include('svetlana: Slender woman, a mole on her left cheek');
        expect(f.only_heroes, 'like an episodic one: no crowd line').to.equal(false);
    });
    it('asText → null: the old rule (needs)', () => {
        const f = rf.buildReferenceFrame(unit('medium', { yura: 'calm' }), scene(), book(), { mode: 'quality', refOf: () => ({ reason: 'broken' }), asText: () => null });
        expect(f.needs).to.deep.equal([{ hero: 'yura', look: 'base', reason: 'broken' }]);
        expect(f.text_heroes).to.deep.equal([]);
    });
    it('a hero WITH a reference is never by text, whatever asText says', () => {
        const f = rf.buildReferenceFrame(unit('medium', { yura: 'calm' }), scene(), book(), { mode: 'quality', refOf, asText: () => 'auto_failed' });
        expect(f.text_heroes).to.deep.equal([]);
        expect(f.refs.map((r) => r.hero)).to.deep.equal(['yura']);
    });
});

describe('reference frame — negative prompt (Р24)', () => {
    it('only heroes → the line, after the negative of the unit', () => {
        expect(build(unit('medium', { yura: 'x' }, 'yura reads', { negative: 'rain' })).negative).to.equal('rain, other people, crowd');
    });
    it('an episodic participant → without the line, and the hero is drawn from the text', () => {
        const f = build(unit('medium', { yura: 'x', porter: 'y' }, 'yura reads'));
        expect(f.refs.map((r) => r.hero)).to.deep.equal(['yura']);
        expect(f.only_heroes).to.equal(false);
        expect(f.workflow['109'].inputs.prompt).to.equal('');
    });
    it('people in the text of the frame, in the place, or another hero of the book → without the line', () => {
        for (const p of ['yura walks through a crowd', 'soldiers behind yura', 'yura and an old man', 'Юра среди прохожих', 'yura looks at anna', 'yura рядом со Света']) {
            expect(build(unit('medium', { yura: 'x' }, p)).only_heroes, p).to.equal(false);
        }
        expect(build(unit('medium', { yura: 'x' }), { scene: scene({ location: { id: 'square' } }) }).only_heroes).to.equal(false);
        expect(build(unit('medium', { yura: 'x' }, 'yura at a desk with glowing computer screens')).only_heroes).to.equal(true);
    });
    it('no heroes → no references, both LoadImage nodes are gone, no line', () => {
        const f = build({ id: 'iu-1', image: { shot: 'wide', prompt: 'an empty street' } }, { scene: scene({ participants: [] }) });
        expect(f.inputs).to.deep.equal([]);
        expect(f.prompt).to.match(/^Scene: /);
        expect(f.workflow).to.not.have.any.keys('201', '202');
        expect(f.workflow['108'].inputs).to.not.have.any.keys('image1', 'image2');
        expect(f.negative).to.equal('');
    });
    it('unit.state is empty → the scene participants get references, the line is not added (doubt)', () => {
        const f = build({ id: 'iu-1', image: { shot: 'medium', prompt: 'a talk' } });
        expect(f.refs.map((r) => r.hero)).to.deep.equal(['yura', 'svetlana']);
        expect(f.only_heroes).to.equal(false);
    });
    it('an empty negative of the unit: an empty string is written, never «blurry, low quality, artifacts»', () => {
        const f = build(unit('medium', { yura: 'x' }, 'yura in a crowd', { negative: '' }));
        expect(f.workflow['109'].inputs.prompt).to.equal('');
        expect(JSON.stringify(f.workflow)).to.not.include('blurry');
    });
});

describe('reference frame — footwear, shots, seed', () => {
    it('withoutFootwear', () => {
        const cases = {
            'linen shirt, trousers tucked into high brown boots with brass buckles and a wide belt': 'linen shirt, trousers and a wide belt',
            'black suit and white shirt, boot-cut jeans, polished oxfords': 'black suit and white shirt, boot-cut jeans',
            'leather boots': '',
            'белая рубашка, черные брюки и кожаные ботинки.': 'белая рубашка, черные брюки',
            'shirt with rolled sleeves and sandals': 'shirt with rolled sleeves',
        };
        for (const [a, b] of Object.entries(cases)) expect(rf.withoutFootwear(a), a).to.equal(b);
    });
    it('seed: uint53 of iu-seed/1:<book>:<unit>:<n>, stable, different per attempt', () => {
        const s = rf.frameSeed('b1', 'iu-1', 0);
        const h = require('crypto').createHash('sha256').update('iu-seed/1:b1:iu-1:0').digest('hex');
        expect(s).to.equal(Number(BigInt(`0x${h.slice(0, 16)}`) >> 11n));
        expect(Number.isSafeInteger(s)).to.equal(true);
        expect(rf.frameSeed('b1', 'iu-1', 1)).to.not.equal(s);
    });
});

describe('reference frame — workflows and profile', () => {
    const load = (n) => JSON.parse(fs.readFileSync(path.join(__dirname, `../ai/workflows/${n}.json`), 'utf8'));
    it('quality: 20 steps, cfg 2; draft: Lightning LoRA, 4 steps, cfg 1 — the rest is the same', () => {
        const q = load('img-qwen-edit-quality');
        const d = load('img-qwen-edit-draft');
        expect(q['120'].inputs).to.include({ steps: 20, cfg: 2 });
        expect(d['120'].inputs).to.include({ steps: 4, cfg: 1 });
        expect(d['1010'].inputs.lora_name).to.equal('Qwen-Image-Edit-2511-Lightning-4steps-V1.0-bf16.safetensors');
        expect(d['1011'].inputs.model).to.deep.equal(['1010', 0]);
        delete d['1010']; d['1011'].inputs.model = ['10', 0]; Object.assign(d['120'].inputs, { steps: 20, cfg: 2 });
        expect(d).to.deep.equal(q);
        expect(build(unit('medium', { yura: 'x' }), { mode: 'draft' }).workflow_name).to.equal('img-qwen-edit-draft');
    });
    it('outfit: 1024×1360, one picture, the node checks full_body against the portrait', () => {
        const o = load('img-qwen-edit-outfit');
        expect(o['110'].inputs).to.include({ width: 1024, height: 1360 });
        expect(o['202']).to.equal(undefined);
        expect(o['1013'].inputs).to.deep.include({ kind: 'full_body', portrait: ['201', 0], identity_model: 'face_recognition_sface_2021dec.onnx' });
    });
    it('passport is untouched: the 2512 workflow, its negative prompt and the whole passport line', () => {
        const w = buildIUWorkflow(unit('medium', { yura: 'calm' }), scene(), book());
        expect(w.workflow['109'].inputs.text).to.equal('blurry, low quality, artifacts');
        expect(w.workflow['108'].inputs.text).to.include('yura: Athletic man, short light-blond hair, Dark olive crew-neck t-shirt, black trousers, olive loafers, calm');
        expect(w.workflow['108'].inputs.text).to.not.include('Picture 1');
    });
});
