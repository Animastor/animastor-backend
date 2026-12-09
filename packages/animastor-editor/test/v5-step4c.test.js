// ======================================================
// @animastor/editor 0.9.0 — VBook 5 step 4c
// ======================================================
// - every commit ends with the host book-persist step (editorPorts.persist.sync):
//   PATCH scene, PATCH metadata, CRUD add / delete (deletes: purgeRemoved=false);
//   with the port the fallback fan-out is not used;
// - GET /book returns book.layer_config from the host (PG) — book.json has none.

'use strict';

const { expect } = require('chai');
const fs = require('fs');
const path = require('path');
const h = require('./hero-harness.cjs');

const B = 'v5_step4c_book';
const CH1 = h.CH1;

describe('@animastor/editor 0.9.0 — book-persist port, layer_config from PG', function () {
    this.timeout(20000);
    let t;
    let syncs;

    beforeEach(async () => {
        syncs = [];
        t = await h.startHeroServer({ ports: {
            persist: {
                sync: async (bookId, before, after, opts) => {
                    syncs.push({ bookId, before, after, opts });
                    return { dirty_scenes: [{ chapter_id: CH1, scene_id: 'sc-00000001', reason: 'changed' }], removed: [], purged: [] };
                },
            },
            layerConfig: async (bookId) => ({ book: bookId, image_enabled: false, from: 'pg' }),
        } });
        h.writeBook(t.booksDir, B);
    });
    afterEach(async () => { await t.close(); });

    it('GET /book: book.layer_config is the host value; book.json never has it', async () => {
        const r = await t.api('GET', `/api/v1/book/${B}`);
        expect(r.status).to.equal(200);
        expect(r.body.book.layer_config).to.deep.equal({ book: B, image_enabled: false, from: 'pg' });
        const onDisk = JSON.parse(fs.readFileSync(path.join(t.bookDir(B), 'book.json'), 'utf8'));
        expect(onDisk).to.not.have.property('layer_config');
    });

    it('PATCH scene → persist.sync(before, after) with the text change; the fallback fan-out is not used', async () => {
        const r = await t.api('PATCH', `/api/v1/book/${B}/scene/${CH1}/sc-00000001`, { unit_id: 'iu-00000001', fields: { text: 'Новый текст.' } });
        expect(r.status, JSON.stringify(r.body)).to.equal(200);
        expect(syncs).to.have.length(1);
        const s = syncs[0];
        expect(s.bookId).to.equal(B);
        expect(s.opts).to.include({ tag: 'PATCH BOOK' });
        const unitOf = (b) => b.chapters.find((c) => c.chapter_id === CH1).scenes[0].units[0].text;
        expect(unitOf(s.before)).to.equal('A.');
        expect(unitOf(s.after)).to.equal('Новый текст.');
        expect(t.calls.bump, 'no fallback fan-out with a host persist').to.deep.equal([]);
        expect(r.body.dirty_scenes).to.equal(1);
    });

    it('PATCH metadata goes through the same step (new in 0.9.0)', async () => {
        const r = await t.api('PATCH', `/api/v1/book/${B}/metadata`, { render_style: 'watercolor' });
        expect(r.status).to.equal(200);
        expect(syncs.map((x) => x.opts.tag)).to.deep.equal(['PATCH METADATA']);
    });

    it('CRUD: add location → sync; delete scene → sync with purgeRemoved=false (the route purges and reports)', async () => {
        expect((await t.api('POST', `/api/v1/book/${B}/locations`, { name: 'Park' })).status).to.equal(200);
        const del = await t.api('DELETE', `/api/v1/book/${B}/chapters/${CH1}/scenes/sc-00000002`);
        expect(del.status, JSON.stringify(del.body)).to.equal(200);
        expect(del.body.cleanup).to.include({ complete: true });
        expect(syncs).to.have.length(2);
        expect(syncs[0].opts.purgeRemoved).to.equal(undefined);
        expect(syncs[1].opts).to.include({ purgeRemoved: false });
        const ids = (b) => b.chapters.find((c) => c.chapter_id === CH1).scenes.map((s) => s.scene_id);
        expect(ids(syncs[1].before)).to.include('sc-00000002');
        expect(ids(syncs[1].after)).to.not.include('sc-00000002');
    });

    it('without a host persist: the fallback fan-out (reconcile + versions) as before 0.9.0', async () => {
        // the registrars capture the port at registration — a fresh server without it
        await t.close();
        t = await h.startHeroServer();
        h.writeBook(t.booksDir, B);
        const r = await t.api('PATCH', `/api/v1/book/${B}/scene/${CH1}/sc-00000001`, { unit_id: 'iu-00000001', fields: { text: 'Другой.' } });
        expect(r.status).to.equal(200);
        expect(t.calls.reconcile).to.have.length(1);
        expect(t.calls.bump).to.have.length(1);
    });
});
