// ======================================================
// PATCH …/scene with unit_id refuses scene-level fields (0.14.0)
// ======================================================
// APK ≤ 0.7.3 sent the «Scene» and «Audio» tabs with a unit_id: the fields were
// stored in the unit and the edit was lost. Now 400, and the book is untouched.

'use strict';

const { expect } = require('chai');
const h = require('./hero-harness.cjs');

const B = 'unit_fields_book';
const SC = 'sc-00000001';
const U1 = 'iu-00000001';
const URL = `/api/v1/book/${B}/scene/${h.CH1}/${SC}`;

describe('scene fields in a unit patch', function () {
    this.timeout(20000);
    let t;
    const chapter = () => JSON.stringify(t.readChapter(B, h.CH1));
    before(async () => { t = await h.startHeroServer(); h.writeBook(t.booksDir, B); });
    after(async () => { await t.close(); });

    const SCENE_KEYS = {
        scene_title: 'Новая сцена', style: 'noir', participants: 'yura, sveta', location: { id: 'street' }, 'location.id': 'street',
        env: { time: 'night' }, 'env.time': 'night', voice: 'narrator', full_text: 'Текст.',
    };
    for (const [key, value] of Object.entries(SCENE_KEYS)) {
        it(`${key} → 400 scene_fields_in_unit, in both bodies`, async () => {
            const was = chapter();
            for (const body of [{ unit_id: U1, fields: { [key]: value } }, { unit_id: U1, [key]: value }]) {
                const r = await t.api('PATCH', URL, body);
                expect([r.status, r.body.code, r.body.fields]).to.deep.equal([400, 'scene_fields_in_unit', [key]]);
            }
            expect(chapter()).to.equal(was);
        });
    }

    it('a mixed body is refused as a whole: the unit field is not written either', async () => {
        const was = chapter();
        const r = await t.api('PATCH', URL, { unit_id: U1, fields: { text: 'Другой текст.', scene_title: 'x' } });
        expect([r.status, r.body.fields]).to.deep.equal([400, ['scene_title']]);
        expect(chapter()).to.equal(was);
    });

    it('unit fields with unit_id and scene fields without it are written as before', async () => {
        const unit = await t.api('PATCH', URL, { unit_id: U1, fields: { type: 'narration', 'audio.speaker': 'yura', 'image.shot': 'close' } });
        expect(unit.status).to.equal(200);
        const scene = await t.api('PATCH', URL, { fields: { scene_title: 'Утро', 'env.time': 'night', 'audio.voice': 'narrator' } });
        expect(scene.status).to.equal(200);
        const stored = t.readChapter(B, h.CH1).scenes[0];
        expect(stored.scene_title).to.equal('Утро');
        expect(stored.location.environment.time).to.equal('night');
        expect(stored.units[0].image.shot).to.equal('close');
    });
});
