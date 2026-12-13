// ======================================================
// audio.full_text: a manual edit is not overwritten (EDITOR_LAYOUT_V2 §6.6)
// ======================================================
// Real HTTP server over the real editor model and book files (hero-harness).

'use strict';

const { expect } = require('chai');
const fs = require('fs');
const path = require('path');
const h = require('./hero-harness.cjs');

const B = 'full_text_book';
const CH = h.CH1;
const SC = 'sc-00000001';
const U1 = 'iu-00000001';
const U2 = 'iu-0000000b';
const MANUAL = 'Совсем другой текст диктора.';
const USER = { 'x-test-user': '1' };

describe('audio.full_text — manual edits survive, the rest is rebuilt', function () {
    this.timeout(20000);
    let t;
    const chapterFile = () => path.join(t.bookDir(B), 'chapters', `${CH}.json`);
    const scene = () => t.readChapter(B, CH).scenes.find((s) => s.scene_id === SC);
    /** Put the scene into a known state on disk. */
    function given(patch) {
        const ch = t.readChapter(B, CH);
        const sc = ch.scenes.find((s) => s.scene_id === SC);
        Object.assign(sc, {
            type: 'narration',
            units: [{ id: U1, type: 'narration', text: 'Раз.' }, { id: U2, type: 'narration', text: 'Два.' }],
            audio: { voice: 'narrator', full_text: 'Раз. Два.' },
        }, patch);
        fs.writeFileSync(chapterFile(), JSON.stringify(ch, null, 2));
    }
    const audio = (full_text) => ({ audio: { voice: 'narrator', full_text } });
    const sceneUrl = `/api/v1/book/${B}/scene/${CH}/${SC}`;
    const unitsUrl = `/api/v1/book/${B}/chapters/${CH}/scenes/${SC}/units`;
    const rebuildUrl = (ch = CH, sc = SC, b = B) => `/api/v1/book/${b}/chapters/${ch}/scenes/${sc}/full-text/rebuild`;

    beforeEach(async () => {
        t = await h.startHeroServer();
        h.writeBook(t.booksDir, B);
        given({});
        t.resetCalls();
    });
    afterEach(async () => { await t.close(); });

    // every way a unit change reaches full_text: [name, call, text after the rebuild, rebuilt]
    const CHANGES = [
        ['PATCH text (fields)', () => t.api('PATCH', sceneUrl, { unit_id: U1, fields: { text: 'Один.' } }), 'Один. Два.', true],
        ['PATCH text (legacy body)', () => t.api('PATCH', sceneUrl, { unit_id: U1, text: 'Один.' }), 'Один. Два.', true],
        ['PATCH type', () => t.api('PATCH', sceneUrl, { unit_id: U1, fields: { type: 'action' } }), 'Раз. Два.', false],
        ['POST unit', () => t.api('POST', unitsUrl, { after_unit_id: U1 }), 'Раз. Два.', false],
        ['DELETE unit', () => t.api('DELETE', `${unitsUrl}/${U2}`), 'Раз.', true],
    ];

    for (const [name, change, expected, rebuilt] of CHANGES) {
        it(`${name}: a manual text survives`, async () => {
            given(audio(MANUAL));
            const r = await change();
            expect(r.status).to.equal(200);
            expect(scene().audio.full_text).to.equal(MANUAL);
            expect(r.body.full_text).to.deep.equal({ state: 'manual', rebuilt: false, in_sync: false });
        });

        it(`${name}: an untouched text follows the units`, async () => {
            const r = await change();
            expect(r.status).to.equal(200);
            expect(scene().audio.full_text).to.equal(expected);
            expect(r.body.full_text).to.deep.equal({ state: 'auto', rebuilt, in_sync: true });
        });

        it(`${name}: a difference in whitespace only is auto — rebuilt`, async () => {
            given(audio('Раз.\n\n  Два.\n'));
            const r = await change();
            expect(scene().audio.full_text).to.equal(expected);
            expect(r.body.full_text).to.deep.equal({ state: 'auto', rebuilt: true, in_sync: true });
        });

        it(`${name}: an empty text is auto — built from the units`, async () => {
            given({ audio: { voice: 'narrator' } });
            const r = await change();
            expect(scene().audio.full_text).to.equal(expected);
            expect(r.body.full_text.state).to.equal('auto');
        });

        it(`${name}: a dialogue scene is not touched, full_text: null`, async () => {
            given({ type: 'dialogue', ...audio(MANUAL) });
            const r = await change();
            expect(r.status).to.equal(200);
            expect(r.body.full_text).to.equal(null);
            expect(scene().audio.full_text).to.equal(MANUAL);
        });
    }

    it('a unit field that is not text or type rebuilds nothing', async () => {
        given(audio('Раз.\nДва.'));
        const r = await t.api('PATCH', sceneUrl, { unit_id: U1, fields: { 'image.prompt': 'a street' } });
        expect(r.body.full_text).to.deep.equal({ state: 'auto', rebuilt: false, in_sync: true });
        expect(scene().audio.full_text).to.equal('Раз.\nДва.');
    });

    it('an explicit audio.full_text is always written: manual, and back to the joined text', async () => {
        let r = await t.api('PATCH', sceneUrl, { fields: { 'audio.full_text': MANUAL } });
        expect(scene().audio.full_text).to.equal(MANUAL);
        expect(r.body.full_text).to.deep.equal({ state: 'auto', rebuilt: false, in_sync: false });
        r = await t.api('PATCH', sceneUrl, { fields: { 'audio.full_text': 'Раз. Два.' } });
        expect(r.body.full_text).to.deep.equal({ state: 'manual', rebuilt: false, in_sync: true });
        // the text is the units' again → the next unit edit rebuilds it
        await t.api('PATCH', sceneUrl, { unit_id: U1, fields: { text: 'Один.' } });
        expect(scene().audio.full_text).to.equal('Один. Два.');
    });

    describe('PATCH {scene} — the whole scene', () => {
        const body = (over) => ({ scene: { ...scene(), units: [{ id: U1, type: 'narration', text: 'Новый.' }], ...over } });

        it('a different full_text is an explicit edit', async () => {
            const r = await t.api('PATCH', sceneUrl, body(audio(MANUAL)));
            expect(scene().audio.full_text).to.equal(MANUAL);
            expect(r.body.full_text).to.deep.equal({ state: 'auto', rebuilt: false, in_sync: false });
        });

        it('the same or an absent full_text: auto → rebuilt', async () => {
            await t.api('PATCH', sceneUrl, body({}));
            expect(scene().audio.full_text).to.equal('Новый.');
            given({});
            await t.api('PATCH', sceneUrl, body({ audio: { voice: 'narrator' } }));
            expect(scene().audio.full_text).to.equal('Новый.');
        });

        it('the same or an absent full_text: manual → kept', async () => {
            given(audio(MANUAL));
            const r = await t.api('PATCH', sceneUrl, body({}));
            expect(scene().audio.full_text).to.equal(MANUAL);
            expect(r.body.full_text).to.deep.equal({ state: 'manual', rebuilt: false, in_sync: false });
            await t.api('PATCH', sceneUrl, body({ audio: { voice: 'narrator' } }));
            expect(scene().audio).to.deep.equal({ voice: 'narrator', full_text: MANUAL });
        });
    });

    describe('full_text_in_sync — computed, never stored', () => {
        const ofBook = (book) => book.chapters[0].scenes.find((s) => s.scene_id === SC).full_text_in_sync;
        const get = async () => (await t.api('GET', `/api/v1/book/${B}`)).body;

        it('GET /book: true / false / null for a dialogue scene', async () => {
            expect(ofBook(await get())).to.equal(true);
            given(audio('Раз.\n Два.'));
            expect(ofBook(await get())).to.equal(true);
            given(audio(MANUAL));
            expect(ofBook(await get())).to.equal(false);
            given({ type: 'dialogue', ...audio(MANUAL) });
            expect(ofBook(await get())).to.equal(null);
        });

        it('dropped from PUT /book, {scene} and fields', async () => {
            const book = await get();
            expect((await t.api('PUT', `/api/v1/book/${B}`, book)).status).to.equal(200);
            expect(fs.readFileSync(chapterFile(), 'utf8')).to.not.contain('full_text_in_sync');
            const sent = book.chapters[0].scenes.find((s) => s.scene_id === SC);
            await t.api('PATCH', sceneUrl, { scene: { ...sent, full_text_in_sync: false, display_label: 'Сцена 1' } });
            expect(fs.readFileSync(chapterFile(), 'utf8')).to.not.match(/full_text_in_sync|display_label/);
            await t.api('PATCH', sceneUrl, { fields: { full_text_in_sync: false, scene_title: 'Утро' } });
            expect(fs.readFileSync(chapterFile(), 'utf8')).to.not.contain('full_text_in_sync');
            expect(scene().scene_title).to.equal('Утро');
        });
    });

    describe('POST …/full-text/rebuild', () => {
        it('replaces a manual text and marks the scene dirty', async () => {
            given(audio(MANUAL));
            const r = await t.api('POST', rebuildUrl(), undefined, USER);
            expect(r.status).to.equal(200);
            expect(r.body).to.deep.equal({
                saved: true, chapter_id: CH, scene_id: SC,
                rev: 1, full_text: { state: 'manual', rebuilt: true, in_sync: true }, dirty_scenes: 1,
            });
            expect(scene().audio).to.deep.equal({ voice: 'narrator', full_text: 'Раз. Два.' });
        });

        it('already in step (whitespace aside) → 200, nothing written', async () => {
            given(audio('Раз.\nДва.'));
            const before = fs.readFileSync(chapterFile(), 'utf8');
            const r = await t.api('POST', rebuildUrl(), undefined, USER);
            expect(r.status).to.equal(200);
            expect(r.body.full_text).to.deep.equal({ state: 'auto', rebuilt: false, in_sync: true });
            expect(r.body.dirty_scenes).to.equal(0);
            expect(fs.readFileSync(chapterFile(), 'utf8')).to.equal(before);
        });

        it('409 not_narration', async () => {
            given({ type: 'dialogue', ...audio(MANUAL) });
            const r = await t.api('POST', rebuildUrl(), undefined, USER);
            expect([r.status, r.body.error]).to.deep.equal([409, 'not_narration']);
            expect(scene().audio.full_text).to.equal(MANUAL);
        });

        it('409 no_unit_text — the voice text is not erased', async () => {
            given({ units: [{ id: U1, type: 'narration', text: '  ' }, { id: U2, type: 'narration' }], ...audio(MANUAL) });
            const r = await t.api('POST', rebuildUrl(), undefined, USER);
            expect([r.status, r.body.error]).to.deep.equal([409, 'no_unit_text']);
            expect(scene().audio.full_text).to.equal(MANUAL);
        });

        it('404 for an unknown scene, chapter, book; a scene of another chapter', async () => {
            for (const url of [rebuildUrl(CH, 'sc-ffffffff'), rebuildUrl('ch-ffffffff'), rebuildUrl(h.CH2, SC)]) {
                const r = await t.api('POST', url, undefined, USER);
                expect([r.status, r.body.error], url).to.deep.equal([404, 'scene_not_found']);
            }
            expect((await t.api('POST', rebuildUrl(CH, SC, 'no_such_book'), undefined, USER)).status).to.equal(404);
        });

        it('400 for ids that are not safe segments', async () => {
            for (const url of [rebuildUrl('..%2F..%2Fetc'), rebuildUrl(CH, '..%2Fx'), rebuildUrl(CH, SC, '..%2Fbook')]) {
                expect((await t.api('POST', url, undefined, USER)).status, url).to.equal(400);
            }
        });

        it('401 without a signed-in user; closed when the host gives no guard', async () => {
            given(audio(MANUAL));
            expect((await t.api('POST', rebuildUrl())).status).to.equal(401);
            expect(scene().audio.full_text).to.equal(MANUAL);
            await t.close();
            t = await h.startHeroServer({ ports: { requireUser: undefined } });
            h.writeBook(t.booksDir, B);
            expect((await t.api('POST', rebuildUrl(), undefined, USER)).status).to.equal(401);
        });
    });
});
