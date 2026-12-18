// Regression test — IU timings of a narration TTS chunk that reads several units
// (19.12.2026, «За пределами алгоритмов», Пролог, sc-42f603b3).
//
// The scene's full_text is packed into chunks of up to 250 chars by sentence:
// chunk 0001 = units 1 + 2 + 3, chunk 0002 = unit 4. The chunk carried only the
// unit at its start (unit_id), so the audio acceptance (computeUnitTimings) gave
// all 17.904 s of chunk 0001 to unit 1 and zero width to units 2 and 3. The
// player then showed unit 3 from the start of the scene.
const { expect } = require('chai');
const { buildSegments, assignNarrationUnitIds } = require('../src/audio/segments');
const { computeUnitTimings, realUnitDurations } = require('../src/orchestration-v2/iu-timings');
const helpers = require('../src/audio/helpers');

const UNITS = [
    { id: 'iu-6f268429', type: 'narration', text: 'Потом пришли нейроинтерфейсы.' },
    { id: 'iu-ab825212', type: 'description', text: 'Тонкая светящаяся полоска за ухом связывала мозг с глобальными сетями, и человек думал вместе с машиной: искал, считал, переводил, вспоминал.' },
    { id: 'iu-1921150a', type: 'description', text: 'По вечерам над огромными мегаполисами висело ровное голубоватое свечение.' },
    { id: 'iu-22a86878', type: 'description', text: 'Так светились миллионы интерфейсов, которые никто никогда не выключал.' },
];
const FULL_TEXT = UNITS.map((u) => u.text).join(' ');
const scene = () => ({ runtime_type: 'scene', scene_type: 'narration', payload: { audio: { voice: 'narrator', full_text: FULL_TEXT }, units: UNITS } });
// measured on prod (ffprobe of the chunks of command 6cc607a8): 0001 = 17.904 s; 0002 tail = 4.032 s
const SEC_1 = 17.904;
const SEC_2_TAIL = 4.032;
const SCENE_SEC = 21.936;

describe('IU timings: a narration chunk that reads several units (sc-42f603b3)', () => {
    let origLog;
    before(() => { origLog = helpers.log; helpers.log = () => {}; });
    after(() => { helpers.log = origLog; });

    it('buildSegments: chunk 0001 covers units 1–3 by their characters, chunk 0002 unit 4', () => {
        const segs = buildSegments(scene());
        expect(segs).to.have.length(2);
        expect(segs[0].unit_id).to.equal('iu-6f268429');           // unchanged: the unit at the chunk start
        expect(segs[0].unit_spans).to.deep.equal([
            { unit_id: 'iu-6f268429', chars: 29 },
            { unit_id: 'iu-ab825212', chars: 141 },
            { unit_id: 'iu-1921150a', chars: 73 },
        ]);
        expect(segs[1].unit_spans).to.deep.equal([{ unit_id: 'iu-22a86878', chars: 70 }]);
    });

    it('a unit split between two chunks is covered by both', () => {
        const long = { id: 'u-long', text: `${'Слово '.repeat(30).trim()}. ${'Другое '.repeat(30).trim()}.` }; // 2 sentences > 250
        const tail = { id: 'u-tail', text: 'Короткий конец.' };
        const full = `${long.text} ${tail.text}`;
        const segs = [{ text: 'Слово '.repeat(30).trim() + '.' }, { text: `${'Другое '.repeat(30).trim()}. ${tail.text}` }];
        assignNarrationUnitIds(segs, [long, tail], full);
        expect(segs[0].unit_spans).to.deep.equal([{ unit_id: 'u-long', chars: segs[0].text.length }]);
        expect(segs[1].unit_spans.map((s) => s.unit_id)).to.deep.equal(['u-long', 'u-tail']);
        expect(segs[1].unit_spans[1].chars).to.equal(tail.text.length);
    });

    it('computeUnitTimings: every unit gets its share; unit 4 starts at the real chunk boundary', () => {
        const segs = buildSegments(scene());
        const records = [
            { chunk_index: 1, unit_id: segs[0].unit_id, unit_spans: segs[0].unit_spans, raw_duration_sec: SEC_1, tail_duration_sec: SEC_1 },
            { chunk_index: 2, unit_id: segs[1].unit_id, unit_spans: segs[1].unit_spans, raw_duration_sec: 4.128, tail_duration_sec: SEC_2_TAIL },
        ];
        const units = UNITS.map((u) => ({ unit_id: u.id, text: u.text, text_length: u.text.length }));
        const rows = computeUnitTimings(units, SCENE_SEC, records);
        expect(rows.map((r) => r.mode)).to.deep.equal(['actual', 'actual', 'actual', 'actual']);
        expect(rows.map((r) => [r.unit_id, r.start_ms, r.end_ms])).to.deep.equal([
            ['iu-6f268429', 0, 2137],
            ['iu-ab825212', 2137, 12525],
            ['iu-1921150a', 12525, 17904],
            ['iu-22a86878', 17904, 21936],
        ]);
        for (let i = 1; i < rows.length; i++) expect(rows[i].start_ms).to.equal(rows[i - 1].end_ms); // gapless
        expect(rows.every((r) => r.end_ms > r.start_ms)).to.equal(true);
        // video reads the same rows: every unit has a real, non-zero duration
        const real = realUnitDurations(UNITS, rows);
        expect(real.ok).to.equal(true);
        expect(real.durations.every((d) => d.ms > 0)).to.equal(true);
    });

    it('records without unit_spans (chunks accepted before the fix) keep the old per-unit_id sum', () => {
        const records = [
            { chunk_index: 1, unit_id: 'iu-6f268429', raw_duration_sec: SEC_1, tail_duration_sec: SEC_1 },
            { chunk_index: 2, unit_id: 'iu-22a86878', raw_duration_sec: 4.128, tail_duration_sec: SEC_2_TAIL },
        ];
        const rows = computeUnitTimings(UNITS.map((u) => ({ unit_id: u.id, text: u.text })), SCENE_SEC, records);
        // what prod has in image_units: the read side (GET /timings, /storyboard) then
        // answers the text proportions for the whole scene (@animastor/player)
        expect(rows.map((r) => [r.start_ms, r.end_ms])).to.deep.equal([[0, 17904], [17904, 17904], [17904, 17904], [17904, 21936]]);
    });
});
