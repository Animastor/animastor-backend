// ======================================================
// rev / if_rev of a scene, a page and a location (EDITOR_LAYOUT_V2 §6.3)
// ======================================================
// Real HTTP server over the real editor model and book files (hero-harness).

'use strict';

const { expect } = require('chai');
const fs = require('fs');
const path = require('path');
const h = require('./hero-harness.cjs');
const { stampRevs } = require('../src/index.cjs');

const B = 'rev_book';
const CH = h.CH1;
const SC = 'sc-00000001';
const U1 = 'iu-00000001';
const USER = { 'x-test-user': '1' };

describe('rev of scenes, pages and locations', function () {
    this.timeout(20000);
    let t;
    let pageId;
    const file = (...p) => path.join(t.bookDir(B), ...p);
    const json = (...p) => JSON.parse(fs.readFileSync(file(...p), 'utf8'));
    const storedScene = (id = SC, ch = CH) => t.readChapter(B, ch).scenes.find((s) => s.scene_id === id);
    const storedPage = () => json('book.json').cover;
    const storedLocation = () => json('locations.json').street;
    const book = async () => (await t.api('GET', `/api/v1/book/${B}`)).body;
    const everything = () => JSON.stringify([t.readChapter(B, CH), json('book.json'), json('locations.json')]);

    const sceneUrl = `/api/v1/book/${B}/scene/${CH}/${SC}`;
    const unitsUrl = `/api/v1/book/${B}/chapters/${CH}/scenes/${SC}/units`;

    // [name, url, fields(n) — always another value, the stored object, the part of `current` that must be there]
    const TARGETS = [
        ['scene', () => sceneUrl, (n) => ({ fields: { scene_title: `Название ${n}` } }), storedScene, () => ({ scene_id: SC })],
        ['unit', () => sceneUrl, (n) => ({ unit_id: U1, fields: { 'image.prompt': `prompt ${n}` } }), storedScene, () => ({ id: U1, text: 'A.' })],
        ['page', () => `/api/v1/book/${B}/pages/${pageId}`, (n) => ({ fields: { text: `Обложка ${n}` } }), () => storedPage(), () => ({ page_id: pageId })],
        ['location', () => `/api/v1/book/${B}/locations/street`, (n) => ({ fields: { description: `street ${n}` } }), () => storedLocation(), () => ({ description: 'street' })],
    ];

    beforeEach(async () => {
        t = await h.startHeroServer();
        h.writeBook(t.booksDir, B);
        const r = await t.api('POST', `/api/v1/book/${B}/cover`, { title: 'Книга' });
        pageId = r.body.page.page_id;
        t.resetCalls();
    });
    afterEach(async () => { await t.close(); });

    it('an older book: GET gives rev 0 everywhere, the files have none', async () => {
        const b = await book();
        const scenes = b.chapters.flatMap((c) => c.scenes);
        expect(scenes).to.have.length(3);
        expect([...scenes, b.book.cover, b.locations.street].map((x) => x.rev)).to.deep.equal([0, 0, 0, 0, 0]);
        expect(everything()).to.not.contain('"rev"');
    });

    for (const [name, url, body, stored, current] of TARGETS) {
        describe(name, () => {
            it('the same if_rev: written, rev + 1 in the answer, in the file and in GET', async () => {
                for (const n of [1, 2]) {
                    const r = await t.api('PATCH', url(), { ...body(n), if_rev: n - 1 });
                    expect([r.status, r.body.saved, r.body.rev]).to.deep.equal([200, true, n]);
                    expect(stored().rev).to.equal(n);
                }
                const b = await book();
                const got = { scene: b.chapters[0].scenes[0], unit: b.chapters[0].scenes[0], page: b.book.cover, location: b.locations.street }[name];
                expect(got.rev).to.equal(2);
            });

            it('another if_rev: 409 with the rev and the fields, nothing written', async () => {
                const before = everything();
                const r = await t.api('PATCH', url(), { ...body(1), if_rev: 7 });
                expect(r.status).to.equal(409);
                expect(r.body).to.include({ code: 'rev_conflict', error: 'rev_conflict', rev: 0 });
                expect(r.body.current).to.include({ ...current(), rev: 0 });
                expect(everything()).to.equal(before);
                expect(t.calls.bump).to.deep.equal([]);
            });

            it('no if_rev (an older client): written, rev grows all the same', async () => {
                for (const [n, extra] of [[1, {}], [2, { if_rev: null }]]) {
                    const r = await t.api('PATCH', url(), { ...body(n), ...extra });
                    expect([r.status, r.body.rev]).to.deep.equal([200, n]);
                }
            });

            it('two requests with one if_rev: one is written, the other gets 409', async () => {
                const both = await Promise.all([1, 2].map((n) => t.api('PATCH', url(), { ...body(n), if_rev: 0 })));
                expect(both.map((r) => r.status).sort()).to.deep.equal([200, 409]);
                expect(both.find((r) => r.status === 409).body.rev).to.equal(1);
                expect(stored().rev).to.equal(1);
            });

            it('the same values again: not a change — rev stays, nothing becomes stale', async () => {
                await t.api('PATCH', url(), body(1));
                t.resetCalls();
                const r = await t.api('PATCH', url(), { ...body(1), if_rev: 1 });
                expect([r.status, r.body.rev, r.body.dirty_scenes]).to.deep.equal([200, 1, 0]);
                expect(t.calls.bump).to.deep.equal([]);
            });

            it('a bad if_rev is 400', async () => {
                for (const bad of ['0', 1.5, -1, {}]) {
                    const r = await t.api('PATCH', url(), { ...body(1), if_rev: bad });
                    expect([r.status, r.body.code]).to.deep.equal([400, 'bad_request']);
                }
                expect(stored().rev).to.equal(undefined);
            });
        });
    }

    it('a unit and its scene share one rev; the other scenes keep theirs', async () => {
        await t.api('PATCH', sceneUrl, { unit_id: U1, fields: { text: 'Новый.' } });
        expect((await t.api('PATCH', sceneUrl, { fields: { scene_title: 'Т' }, if_rev: 0 })).status).to.equal(409);
        expect((await t.api('PATCH', sceneUrl, { fields: { scene_title: 'Т' }, if_rev: 1 })).body.rev).to.equal(2);
        expect([storedScene('sc-00000002').rev, storedScene('sc-00000003', h.CH2).rev, storedPage().rev]).to.deep.equal([undefined, undefined, undefined]);
    });

    it('a unit that is gone is 404, not a conflict', async () => {
        const r = await t.api('PATCH', sceneUrl, { unit_id: 'iu-gone', fields: { text: 'x' }, if_rev: 9 });
        expect(r.status).to.equal(404);
    });

    it('the legacy unit body: if_rev is checked and is not written into the unit', async () => {
        const r = await t.api('PATCH', sceneUrl, { unit_id: U1, text: 'Старый клиент.', if_rev: 0 });
        expect([r.status, r.body.rev]).to.deep.equal([200, 1]);
        expect(storedScene().units[0]).to.not.have.property('if_rev');
    });

    it('a chapter title goes through a scene address and does not touch its rev', async () => {
        const r = await t.api('PATCH', sceneUrl, { fields: {}, title: 'Глава' });
        expect([r.status, r.body.rev, t.readChapter(B, CH).title]).to.deep.equal([200, 0, 'Глава']);
    });

    it('POST and DELETE of a unit and the rebuild of full_text raise the rev of the scene', async () => {
        const add = await t.api('POST', unitsUrl, {});
        expect([add.body.rev, storedScene().rev]).to.deep.equal([1, 1]);
        const del = await t.api('DELETE', `${unitsUrl}/${add.body.unit_id}`);
        expect([del.body.rev, storedScene().rev]).to.deep.equal([2, 2]);
        await t.api('PATCH', sceneUrl, { fields: { 'audio.full_text': 'Руками.' } });
        const url = `/api/v1/book/${B}/chapters/${CH}/scenes/${SC}/full-text/rebuild`;
        expect((await t.api('POST', url, {}, USER)).body.rev).to.equal(4);
        // already in step → nothing is written
        expect((await t.api('POST', url, {}, USER)).body.rev).to.equal(4);
        expect(storedScene().rev).to.equal(4);
    });

    it('a look assigned to a scene and PUT /book count too; a rev from the body is not believed', async () => {
        await t.api('POST', `/api/v1/book/${B}/looks/assign`, { hero_id: 'yura', look_id: 'coat', chapters: [], scenes: [{ chapter_id: CH, scene_id: SC }] });
        expect(storedScene().rev).to.equal(1);
        const b = await book();
        b.chapters[0].scenes[0].rev = 99;
        b.chapters[0].scenes[1].scene_title = 'Другое';
        b.locations.street.rev = 50;
        expect((await t.api('PUT', `/api/v1/book/${B}`, b)).status).to.equal(200);
        expect([storedScene().rev, storedScene('sc-00000002').rev, storedLocation().rev]).to.deep.equal([1, 1, undefined]);
        const whole = await t.api('PATCH', sceneUrl, { scene: { ...b.chapters[0].scenes[0], scene_title: 'Целиком' }, if_rev: 1 });
        expect([whole.status, whole.body.rev]).to.deep.equal([200, 2]);
    });

    it('stampRevs: a new book is left as it is; a rev that is not a counter is 0', () => {
        const next = { locations: { a: { name: 'A', rev: 5 } } };
        expect(stampRevs(null, next).locations.a.rev).to.equal(5);
        for (const bad of ['x', -3, 1.5, null]) {
            const out = stampRevs({ locations: { a: { name: 'A', rev: bad } } }, { locations: { a: { name: 'B' }, b: { name: 'new', rev: 8 } } });
            expect([out.locations.a.rev, out.locations.b.rev]).to.deep.equal([1, undefined]);
        }
    });
});
