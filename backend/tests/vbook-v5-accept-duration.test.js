// VBook 5 step 4c §4: the acceptance writes the EXACT (ffprobe) length of a
// merged scene audio into scene_assets.duration_sec — the host wraps the core
// validator (orchestration-v2/index.js exactAudioDuration); only durationSec of
// audio_merge is replaced.
'use strict';

require('./vbook-test-bindings.cjs');
const { expect } = require('chai');
const { exactAudioDuration } = require('../src/orchestration-v2');

describe('VBook 5 step 4c — exact audio duration at acceptance', () => {
    const core = async (job) => ({ ok: true, durationSec: 25.2, kind: job.kind });
    const logs = [];
    const v = exactAudioDuration(core, async () => 25.176, (m) => logs.push(m));

    it('audio_merge: durationSec = ffprobe (frame count 25.2 → 25.176), difference logged', async () => {
        const r = await v({ kind: 'audio_merge', chapter_id: 'c', scene_id: 's' }, '/tmp/x.mp3');
        expect(r).to.deep.equal({ ok: true, durationSec: 25.176, kind: 'audio_merge' });
        expect(logs.join('\n')).to.match(/25\.176 s \(ffprobe; frame count 25\.200 s\)/);
    });

    it('other kinds and failed validations are untouched; ffprobe failure keeps the core value', async () => {
        expect(await v({ kind: 'audio_part' }, 'x')).to.include({ durationSec: 25.2 });
        const bad = exactAudioDuration(async () => ({ ok: false, reason: 'silence' }), async () => 9);
        expect(await bad({ kind: 'audio_merge' }, 'x')).to.deep.equal({ ok: false, reason: 'silence' });
        const noProbe = exactAudioDuration(core, async () => { throw new Error('no ffprobe'); });
        expect(await noProbe({ kind: 'audio_merge' }, 'x')).to.include({ durationSec: 25.2 });
        const zero = exactAudioDuration(core, async () => 0);
        expect(await zero({ kind: 'audio_merge' }, 'x')).to.include({ durationSec: 25.2 });
    });
});
