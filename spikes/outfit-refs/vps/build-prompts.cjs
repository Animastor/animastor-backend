// Spike outfit-refs: frame prompts built by the PROD builder (iu-workflow.buildIUWorkflow)
// from a COPY of the book. Test scenes that the book lacks are added to the copy only.
//   node vps/build-prompts.cjs <booksRootCopy> <bookId> <out.json> [2]   (2 = frame set of spike 2, one hero; 3 = control run)
'use strict';
const fs = require('fs');
const path = require('path');
const BACKEND = path.resolve(__dirname, '../../../backend');
const [booksRoot, bookId, outFile, set] = process.argv.slice(2);
if (path.resolve(booksRoot).startsWith('/home/animastor/data')) throw new Error('refusing to run on prod data: copy the book first');
process.chdir(BACKEND);
const req = (m) => require(require.resolve(m, { paths: [BACKEND + '/src', BACKEND] }));
req('@animastor/vbook-runtime/books-root').configureBooksRoot(() => path.resolve(booksRoot));
const runtime = req('@animastor/vbook-runtime');
const { resolveHeroLook } = req('@animastor/vbook-runtime/looks.cjs');
const { passportHeroes } = req('@animastor/vbook-runtime/heroes.cjs');
req('@animastor/generation').ports.profileStore.setProfileStore({ getAssemblyProfile: require(BACKEND + '/src/services/ai-loader').getAssemblyProfile });
req('@animastor/generation').ports.bookData.setBookData({
    collectSceneUnits: require(BACKEND + '/src/book').collectSceneUnits,
    tokensToString: require(BACKEND + '/src/book/lazy-book/appearance').tokensToString,
    resolveHeroLook, passportHeroes,
});
const wfLoader = req('animastor-comfyui-workflow-connector').workflowLoader;
const iu = require(BACKEND + '/src/image/iu-workflow.js');
const imageRefs = require(BACKEND + '/src/image/image-references.js');
const pb = require(BACKEND + '/src/image/prompt-builder.js');

const STYLE = 'cinematic photorealism';
const NEG1 = 'other people, crowd';
const unit = (id, shot, prompt, state, negative) => ({ id, type: 'narration', text: id, image: { shot, prompt, style: STYLE, negative }, state });
const EXTRA = [
    unit('iu-test-s2', 'wide', 'yura walking along a wide city street, full-length view, the whole body visible from head to shoes, modern buildings behind him, clean pavement', { yura: 'thoughtful' }, NEG1),
    unit('iu-test-s3', 'wide', 'yura standing by a large window in a modern apartment, full-length view, the whole body visible from head to shoes, wooden floor', { yura: 'calm' }, NEG1),
    unit('iu-test-d2', 'wide', 'yura and svetlana walking side by side along a city park path and talking to each other, full-length view, both visible from head to shoes, autumn trees, soft daylight', { yura: 'calm', svetlana: 'calm' }, NEG1),
    unit('iu-test-d3', 'medium', 'yura and svetlana standing in an office corridor by a glass wall, facing each other in conversation, visible from the waist up', { yura: 'calm', svetlana: 'thoughtful' }, NEG1),
];
const FRAMES = [['S1', 'iu-04045338'], ['S2', 'iu-test-s2'], ['S3', 'iu-test-s3'], ['D1', 'iu-cc7536f2'], ['D2', 'iu-test-d2'], ['D3', 'iu-test-d3']];

if (set === '2') {                                       // one hero: medium shot per scene, one close-up, one full length
    EXTRA.push(
        unit('iu-test-s2m', 'medium', 'yura walking along a wide city street, visible from the waist up, modern buildings behind him, clean pavement', { yura: 'thoughtful' }, NEG1),
        unit('iu-test-s3m', 'medium', 'yura standing by a large window in a modern apartment, visible from the waist up, wooden floor', { yura: 'calm' }, NEG1),
        unit('iu-test-s1c', 'close-up', 'yura at a desk with glowing computer screens, his face fills half of the frame, thoughtful expression, soft blue light from monitors illuminating his face, modern office interior', { yura: 'thoughtful' }, NEG1));
    FRAMES.splice(0, FRAMES.length, ['S1m', 'iu-04045338'], ['S2m', 'iu-test-s2m'], ['S3m', 'iu-test-s3m'], ['S1c', 'iu-test-s1c'], ['S3f', 'iu-test-s3']);
}

if (set === '3') {                                       // control: close-up, medium at a desk, medium standing, full length, dialogue
    EXTRA.push(
        unit('iu-test-s3m', 'medium', 'yura standing by a large window in a modern apartment, visible from the waist up, wooden floor', { yura: 'calm' }, NEG1),
        unit('iu-test-s1c', 'close-up', 'yura at a desk with glowing computer screens, his face fills half of the frame, thoughtful expression, soft blue light from monitors illuminating his face, modern office interior', { yura: 'thoughtful' }, NEG1));
    FRAMES.splice(0, FRAMES.length, ['CU', 'iu-test-s1c'], ['MD', 'iu-04045338'], ['MS', 'iu-test-s3m'], ['FL', 'iu-test-s3'], ['DL', 'iu-test-d3']);
}

(async () => {
    wfLoader.configure({ workflowsDir: BACKEND + '/ai/workflows', connectorsDir: BACKEND + '/ai/connectors' });
    await wfLoader.loadWorkflows();
    const loaded = runtime.loadBook(bookId);
    if (!loaded) throw new Error('book not loaded');
    const sc = runtime.collectScenes(loaded).find((s) => s.scene_id === 'sc-dc9ca790');
    const units = [...sc.payload.units, ...EXTRA];
    const heroes = {};
    for (const id of ['yura', 'svetlana']) {
        const look = resolveHeroLook(loaded, sc.chapter, { ...sc.payload, participants: [id] }, id);
        heroes[id] = { appearance: look.appearance, clothes: look.clothes, portrait_prompt: imageRefs.portraitPrompt(look.appearance) };
    }
    const frames = FRAMES.map(([key, uid]) => {
        const u = units.find((x) => x.id === uid);
        if (!u) throw new Error('unit not found ' + uid);
        const r = iu.buildIUWorkflow(u, sc, loaded);
        const ids = Object.keys(u.state);
        let prompt = r.prompt;
        // ADR §4.2: a hero WITH a reference goes without `appearance` (clothes and state stay)
        for (const id of ids) {
            const a = heroes[id].appearance.trim().replace(/[\s.;:!?]+$/, '') + ', ';
            if (prompt.split(a).length !== 2) throw new Error(`${key}: appearance of ${id} expected exactly once`);
            prompt = prompt.replace(a, '');
            if (!prompt.includes(heroes[id].clothes.trim().replace(/[\s.;:!?]+$/, ''))) throw new Error(`${key}: no clothes of ${id}`);
        }
        const inFrame = pb.buildCharacters(sc.payload, u, sc.chapter, loaded).map((l) => l.split(':')[0]);
        if (inFrame.join() !== ids.join()) throw new Error(`${key}: heroes ${inFrame} != ${ids}`);
        return { key, unit: uid, from_book: !uid.startsWith('iu-test'), heroes: ids, shot: u.image.shot, prompt, negative: r.negative };
    });
    fs.writeFileSync(outFile, JSON.stringify({ book_id: bookId, heroes, frames }, null, 2));
    console.log(JSON.stringify({ heroes, frames }, null, 2));
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
