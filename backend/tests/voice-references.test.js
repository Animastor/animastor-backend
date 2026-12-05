'use strict';

// VOICE_REFERENCES.md — voice reference service (no PG / no GPU)

const { expect } = require('chai');
const fs = require('fs');
const os = require('os');
const path = require('path');

const vr = require('../src/audio/voice-references');
const { clearBuildDirKeepingVoices } = require('../src/utils/build-dir');
const generation = require('../src/audio/generation');
const { lockReference, toneWav } = require('./helpers/voice-reference-fixture');
const PHRASES = require('../ai/voice-reference-phrases.json');

function withInfo(buf, meta) {
    const text = Buffer.concat([Buffer.from(JSON.stringify(meta), 'utf8'), Buffer.from([0])]);
    const t2 = text.length % 2 ? Buffer.concat([text, Buffer.from([0])]) : text;
    const icmt = Buffer.concat([Buffer.from('ICMT'), Buffer.from(Uint32Array.of(t2.length).buffer), t2]);
    const body = Buffer.concat([Buffer.from('INFO'), icmt]);
    const out = Buffer.concat([buf, Buffer.from('LIST'), Buffer.from(Uint32Array.of(body.length).buffer), body]);
    out.writeUInt32LE(out.length - 8, 4);
    return out;
}

// VBook 4 storage (VBOOK_FORMAT_V4 §5.2): a voice is the `voice` block of a hero
// file — book.heroes[].voice. The port and every assertion below are the ones of
// the voice-reference task; only where the fixture keeps the voice has changed.
function v4Book(base, voices) {
    return {
        ...base,
        heroes: Object.entries(voices).map(([id, voice]) => ({
            schema: 'animastor.character/1', id, ...(id === 'narrator' ? { role: 'narrator' } : {}), voice,
        })),
    };
}
const voiceOf = (book, id) => book.heroes.find((h) => h.id === id).voice;

// The two narrator candidates of 2026-12-05 (book ba_1796217350210, Whisper
// small CPU int8) that policy 1 rejected and the owner heard as exact.
const REAL_NARRATIVE = PHRASES.ru.narrative.text;
const REAL_ASR = Object.freeze({
    cmxad53h68818c01: 'Вечер опускался на город, медленно и тихо, в окнах зажигался тёплый свет, по мостовой шли редкие прохожие, а где-то вдали звучала не громкая музыка.',
    cmxad53h70c08a02: 'В вечер опускался на город медленно и тихо, в окнах зажигался теплый свет, по мостовой шли редкие прохожие, а где-то вдали звучала не громкая музыка.',
});

describe('voice references — transcript comparison (policy 2: CER after normalisation)', () => {
    it('normalises NFC, case, ё→е, punctuation, whitespace', () => {
        expect(vr.normaliseTranscript('  Ёлка, «зелёная»!\n Да…  ')).to.equal('елка зеленая да');
        expect(vr.normaliseTranscript('STRASSE straße')).to.equal('strasse strasse');
        expect(vr.normaliseTranscript('é')).to.equal(vr.normaliseTranscript('é'));   // NFD vs NFC
    });
    it('policy 2, threshold 0.05; the result carries cer, max_cer, policy_version', () => {
        expect(vr.COMPARISON_POLICY_VERSION).to.equal(2);
        expect(vr.TRANSCRIPT_CER_MAX).to.equal(0.05);
        const p = PHRASES.ru.conversational.text;
        expect(vr.compareTranscript(p, p.toUpperCase())).to.include({ passed: true, cer: 0, max_cer: 0.05, policy_version: 2 });
    });
    it('the two real candidates of 05.12 pass (CER 0.007 and 0.0211); policy 1 rejected both', () => {
        const a = vr.compareTranscript(REAL_NARRATIVE, REAL_ASR.cmxad53h68818c01);
        const b = vr.compareTranscript(REAL_NARRATIVE, REAL_ASR.cmxad53h70c08a02);
        expect(a).to.include({ passed: true, cer: 0.007 });
        expect(b).to.include({ passed: true, cer: 0.0211 });
        expect(a.expected_normalised).to.not.equal(a.actual_normalised);
        expect(b.expected_normalised).to.not.equal(b.actual_normalised);
    });
    it('a lost word / clause, an empty or absent transcript fail', () => {
        const p = REAL_NARRATIVE;
        expect(vr.compareTranscript(p, p.replace('негромкая ', ''))).to.include({ passed: false, cer: 0.0704 });
        expect(vr.compareTranscript(p, p.replace(', а где-то вдали звучала негромкая музыка', '')).passed).to.equal(false);
        const q = PHRASES.ru.conversational.text;
        expect(vr.compareTranscript(q, q.replace('спокойно ', '')).passed).to.equal(false);
        expect(vr.compareTranscript(q, `${q} ${q}`).passed).to.equal(false);
        expect(vr.compareTranscript(q, '').passed).to.equal(false);
        expect(vr.compareTranscript(q, null)).to.include({ passed: false, cer: 1 });
        expect(vr.compareTranscript('', '')).to.include({ passed: false, cer: null });
    });
    it('the threshold is a parameter of the one core (future auto-reference): maxCer 0 = policy 1 equality', () => {
        expect(vr.compareTranscript(REAL_NARRATIVE, REAL_ASR.cmxad53h68818c01, { maxCer: 0 }).passed).to.equal(false);
        expect(vr.compareTranscript(REAL_NARRATIVE, REAL_NARRATIVE.toLowerCase(), { maxCer: 0 }).passed).to.equal(true);
    });
    it('transcriptDiff: word diff after normalisation, original spelling kept', () => {
        expect(vr.transcriptDiff(REAL_NARRATIVE, REAL_ASR.cmxad53h70c08a02).filter((d) => d.op !== 'equal')).to.deep.equal([
            { op: 'insert', text: 'В' }, { op: 'insert', text: 'не громкая' }, { op: 'delete', text: 'негромкая' },
        ]);
        const d = vr.transcriptDiff(REAL_NARRATIVE, REAL_ASR.cmxad53h68818c01);
        // ё/е, case, commas are not differences; equal runs are merged
        expect(d.map((x) => x.op)).to.deep.equal(['equal', 'insert', 'delete', 'equal']);
        expect(d[0].text.startsWith('Вечер опускался на город, медленно')).to.equal(true);
        expect(d[3]).to.deep.equal({ op: 'equal', text: 'музыка.' });
        expect(vr.transcriptDiff('где-то там', 'Где-то, там')).to.deep.equal([{ op: 'equal', text: 'Где-то, там' }]);
        // a split word is shown as it was heard (the CER of a split is one space)
        expect(vr.transcriptDiff('где-то там', 'где то там').map((x) => x.op)).to.deep.equal(['insert', 'delete', 'equal']);
        expect(vr.transcriptDiff('a b', '')).to.deep.equal([{ op: 'delete', text: 'a b' }]);
    });
    it('isOverridable: ready designed, failed only on the transcript', () => {
        const base = { status: 'ready', source: 'designed', verification: 'failed' };
        expect(vr.isOverridable({ ...base, verification_problems: ['transcript_mismatch'] })).to.equal(true);
        expect(vr.isOverridable({ ...base, verification_problems: ['no_transcript', 'transcript_mismatch'] })).to.equal(true);
        expect(vr.isOverridable({ ...base, verification_problems: ['transcript_mismatch', 'too_short'] })).to.equal(false);
        expect(vr.isOverridable({ ...base, verification_problems: ['format'] })).to.equal(false);
        expect(vr.isOverridable({ ...base, verification_problems: [] })).to.equal(false);
        expect(vr.isOverridable({ ...base, verification: 'passed', verification_problems: [] })).to.equal(false);
        expect(vr.isOverridable({ ...base, status: 'pending', verification_problems: ['transcript_mismatch'] })).to.equal(false);
        expect(vr.isOverridable({ ...base, source: 'uploaded', verification_problems: ['transcript_mismatch'] })).to.equal(false);
    });
    it('template phrases: ru / en / de, both styles, no digits', () => {
        for (const lang of ['ru', 'en', 'de']) {
            for (const style of ['narrative', 'conversational']) {
                const ph = PHRASES[lang][style];
                expect(ph.text, `${lang}/${style}`).to.match(/\S/);
                expect(ph.text, `${lang}/${style} digits`).to.not.match(/\d/);
                expect(ph.id).to.be.a('string');
                expect(ph.version).to.be.a('number');
            }
        }
    });
    it('narrator → narrative phrase, character → conversational; unsupported language → 409', () => {
        const book = { book: { language: 'de' } };
        expect(vr.phraseForVoice(book, 'narrator')).to.include({ style: 'narrative', language: 'German', id: 'de-narrative-1' });
        expect(vr.phraseForVoice(book, 'anna')).to.include({ style: 'conversational', language: 'German' });
        expect(() => vr.phraseForVoice({ book: { language: 'xx' } }, 'anna')).to.throw().with.property('code', 'voice_reference_language_unsupported');
    });
});

describe('voice references — WAV, paths, sha256, status', () => {
    let out;
    beforeEach(() => { out = fs.mkdtempSync(path.join(os.tmpdir(), 'vref-')); });
    afterEach(() => { fs.rmSync(out, { recursive: true, force: true }); });

    it('canonicalWav keeps fmt + data only; parseWavMeta reads the RIFF JSON', () => {
        const raw = withInfo(toneWav(1), { asr_transcript: 'привет', words: [] });
        expect(vr.parseWavMeta(raw).asr_transcript).to.equal('привет');
        const c = vr.canonicalWav(raw);
        expect(vr.parseWavMeta(c.buffer)).to.equal(null);
        expect(c.buffer.equals(toneWav(1))).to.equal(true);
        expect(c.fmt).to.deep.equal({ format: 1, channels: 1, sampleRate: 24000, bitsPerSample: 16 });
    });

    it('storage paths live under build_<id>/voices/<id>/; links outside voices/ are rejected', () => {
        const p = vr.createPaths(out);
        expect(p.candidateWav('build_b', 'anna', 'c1')).to.equal(path.join(out, 'build_b', 'voices', 'anna', 'c1.wav'));
        expect(p.relativeFile('anna', 'c1')).to.equal('voices/anna/c1.wav');
        expect(() => p.resolveLink('build_b', '../secret.wav')).to.throw().with.property('code', 'bad_reference');
        expect(() => p.candidateWav('build_b', '../x', 'c1')).to.throw().with.property('code', 'bad_request');
    });

    it('referenceStatus: missing / unlocked / file_missing / sha_mismatch / ok; requireReferences lists all', () => {
        const svc = vr.createVoiceReferences({ outputDir: out });
        const book = v4Book({ manifest: { build_id: 'build_b' } }, { narrator: { timbre: 't' }, anna: { timbre: 'a' } });
        expect(svc.referenceStatus(book, 'narrator').status).to.equal('missing');
        const ref = lockReference(book, out, 'narrator');
        expect(svc.referenceStatus(book, 'narrator').status).to.equal('ok');
        expect(svc.referenceInput(book, 'narrator')).to.include({ name: ref.name, sha256: ref.sha256, path: ref.path });
        voiceOf(book, 'narrator').reference.locked = false;
        expect(svc.referenceStatus(book, 'narrator').status).to.equal('unlocked');
        voiceOf(book, 'narrator').reference.locked = true;
        fs.appendFileSync(ref.path, 'x');
        expect(svc.referenceStatus(book, 'narrator').status).to.equal('sha_mismatch');
        fs.unlinkSync(ref.path);
        expect(svc.referenceStatus(book, 'narrator').status).to.equal('file_missing');
        expect(() => svc.requireReferences(book, ['narrator', 'anna', 'anna'])).to.throw().that.satisfies((e) =>
            e.status === 409 && e.code === 'voice_reference_required'
            && JSON.stringify(e.details) === JSON.stringify({ character_ids: ['narrator', 'anna'], reasons: { narrator: 'file_missing', anna: 'missing' } }));
    });

    it('designed candidate: duration bounds and transcript decide verification; select needs passed', () => {
        const svc = vr.createVoiceReferences({ outputDir: out });
        const book = v4Book({ manifest: { build_id: 'build_b' }, book: { language: 'ru' } }, { anna: { timbre: 'Warm.' } });
        const provider = require('@animastor/generation').comfyuiProvider;
        const units = svc.planCandidates(book, 'b', { mode: 'design', character_ids: ['anna'], count: 2 }, { ...provider, assembleVoiceReferenceWorkflow: (spec) => ({ spec }) });
        expect(units).to.have.length(2);
        const phrase = PHRASES.ru.conversational.text;
        const place = (u, buf) => {
            const p = svc.paths.candidateWav('build_b', 'anna', u.unit_key);
            fs.writeFileSync(p, buf);
            return svc.onCandidatePlaced({ book_id: 'b', build_id: 'build_b', scene_id: 'anna', unit_key: u.unit_key, job_id: 'j' }, p);
        };
        const short = place(units[0], withInfo(toneWav(2), { asr_transcript: phrase }));
        expect(short.verification).to.equal('failed');
        expect(short.verification_problems).to.deep.equal(['too_short']);
        const good = place(units[1], withInfo(toneWav(8), { asr_transcript: phrase, words: [{ w: 'a', start: 0, end: 1, p: 1 }] }));
        expect(good).to.include({ verification: 'passed', transcript_match: true, seed: good.seed, phrase_version: 1 });
        expect(good.words).to.have.length(1);
        expect(() => svc.selectCandidate(book, 'anna', units[0].unit_key)).to.throw().with.property('code', 'candidate_not_verified');
        const { reference: ref, override } = svc.selectCandidate(book, 'anna', units[1].unit_key);
        expect(override).to.equal(false);
        expect(ref).to.include({ ref_text: phrase, locked: true, verification: 'passed', source: 'designed', sha256: good.sha256 });
    });

    // policy 1 metadata exactly as the node 1.1.0 + backend wrote it on 05.12
    function writeV1Candidate(svc, voiceId, candId, extra = {}) {
        const wav = toneWav(15);
        const p = svc.paths.candidateWav('build_b', voiceId, candId);
        fs.mkdirSync(path.dirname(p), { recursive: true });
        fs.writeFileSync(p, wav);
        const meta = {
            candidate_id: candId, character_id: voiceId, book_id: 'b', source: 'designed', status: 'ready',
            created_at: '2026-12-05T12:02:41.755Z', model: 'Qwen/Qwen3-TTS-12Hz-1.7B-VoiceDesign', seed: 142604444477409,
            language: 'Russian', phrase_id: 'ru-narrative-1', phrase_version: 1, ref_text: REAL_NARRATIVE,
            comparison_policy_version: 1, file: `voices/${voiceId}/${candId}.wav`, sha256: vr.sha256(wav), bytes: wav.length,
            duration_sec: 15, asr_transcript: REAL_ASR[candId] || REAL_ASR.cmxad53h68818c01,
            verification_model: 'faster-whisper-small', transcript_match: false,
            verification: 'failed', verification_problems: ['transcript_mismatch'], ...extra,
        };
        fs.writeFileSync(svc.paths.candidateJson('build_b', voiceId, candId), JSON.stringify(meta));
        return meta;
    }

    it('recheck: candidates checked by policy 1 are compared again (no synthesis) and become usable', () => {
        const logs = [];
        const svc = vr.createVoiceReferences({ outputDir: out, log: (l) => logs.push(l) });
        const book = v4Book({ manifest: { build_id: 'build_b' }, book: { language: 'ru' } }, { narrator: { timbre: 'Deep.' } });
        writeV1Candidate(svc, 'narrator', 'cmxad53h68818c01');
        writeV1Candidate(svc, 'narrator', 'cmxad53h70c08a02', { created_at: '2026-12-05T12:02:41.756Z' });
        // a policy-1 candidate that also is too short stays failed (only the transcript part is rechecked)
        writeV1Candidate(svc, 'narrator', 'cshort', { created_at: '2026-12-05T12:02:41.757Z', duration_sec: 2, verification_problems: ['too_short', 'transcript_mismatch'] });
        const list = svc.listCandidates(book, 'narrator');
        const by = Object.fromEntries(list.map((c) => [c.candidate_id, c]));
        expect(by.cmxad53h68818c01).to.include({ verification: 'passed', transcript_match: true, transcript_cer: 0.007, transcript_cer_max: 0.05, comparison_policy_version: 2, rechecked_from_policy_version: 1 });
        expect(by.cmxad53h70c08a02).to.include({ verification: 'passed', transcript_cer: 0.0211, comparison_policy_version: 2 });
        expect(by.cmxad53h70c08a02.verification_problems).to.deep.equal([]);
        expect(by.cshort.verification).to.equal('failed');
        expect(by.cshort.verification_problems).to.deep.equal(['too_short']);
        // written to disk once: the next read does not recheck again
        const disk = JSON.parse(fs.readFileSync(svc.paths.candidateJson('build_b', 'narrator', 'cmxad53h68818c01'), 'utf8'));
        expect(disk).to.include({ comparison_policy_version: 2, verification: 'passed', rechecked_from_policy_version: 1 });
        expect(disk.rechecked_at).to.be.a('string');
        const n = logs.filter((l) => l.includes('recheck')).length;
        expect(n).to.equal(3);
        svc.listCandidates(book, 'narrator');
        expect(logs.filter((l) => l.includes('recheck')).length).to.equal(n);
        // pinning now works without any override
        const { reference, override } = svc.selectCandidate(book, 'narrator', 'cmxad53h68818c01');
        expect(override).to.equal(false);
        expect(reference).to.include({ verification: 'passed', candidate_id: 'cmxad53h68818c01', ref_text: REAL_NARRATIVE });
        // the pin path rechecks too (a candidate never listed since the upgrade)
        delete voiceOf(book, 'narrator').reference;
        writeV1Candidate(svc, 'narrator', 'cfresh');
        expect(svc.selectCandidate(book, 'narrator', 'cfresh').override).to.equal(false);
    });

    it('override: 409 without the flag, explicit override pins a transcript-only failure; format / duration never', () => {
        const svc = vr.createVoiceReferences({ outputDir: out });
        const book = v4Book({ manifest: { build_id: 'build_b' }, book: { language: 'ru' } }, { narrator: { timbre: 'Deep.' } });
        const lost = REAL_NARRATIVE.replace(', а где-то вдали звучала негромкая музыка', '');
        writeV1Candidate(svc, 'narrator', 'cbad', { comparison_policy_version: 2, asr_transcript: lost });
        writeV1Candidate(svc, 'narrator', 'clong', { comparison_policy_version: 2, verification_problems: ['too_long', 'transcript_mismatch'] });
        expect(() => svc.selectCandidate(book, 'narrator', 'cbad')).to.throw().that.satisfies((e) =>
            e.status === 409 && e.code === 'candidate_not_verified' && e.details.overridable === true);
        expect(() => svc.selectCandidate(book, 'narrator', 'cbad', { override: 'true' })).to.throw().with.property('code', 'candidate_not_verified');
        expect(voiceOf(book, 'narrator')).to.not.have.property('reference');
        expect(() => svc.selectCandidate(book, 'narrator', 'clong', { override: true })).to.throw().that.satisfies((e) =>
            e.status === 409 && e.code === 'candidate_not_overridable' && e.details.overridable === false);
        const { reference, override } = svc.selectCandidate(book, 'narrator', 'cbad', { override: true });
        expect(override).to.equal(true);
        expect(reference).to.include({ verification: 'passed', locked: true, candidate_id: 'cbad', ref_text: REAL_NARRATIVE });
        expect(svc.referenceStatus(book, 'narrator').status).to.equal('ok');
        const meta = JSON.parse(fs.readFileSync(svc.paths.candidateJson('build_b', 'narrator', 'cbad'), 'utf8'));
        expect(meta).to.include({ verification: 'failed', verification_override: true });
        expect(meta.verification_override_problems).to.deep.equal(['transcript_mismatch']);
        expect(meta.verification_override_at).to.be.a('string');
        // the hero file keeps the flag only with a runtime that knows it (≥ 0.8.1);
        // never an unknown key in any version
        const port = require('@animastor/vbook-runtime/voice');
        const probe = v4Book({}, { narrator: {} });
        port.setCharacterVoiceReference(probe, 'narrator', { ...voiceOf(book, 'narrator').reference, verification_override: true });
        const portKeepsFlag = voiceOf(probe, 'narrator').reference.verification_override === true;
        const raw = voiceOf(book, 'narrator').reference;
        if (portKeepsFlag) expect(raw.verification_override).to.equal(true);
        else expect(raw).to.not.have.property('verification_override');
        expect(port.isReferenceVerified(raw)).to.equal(true);
    });

    it('uploaded sample: stored under uploads/, transcribe job with input file, ref_text = ASR proposal or the user text', () => {
        const svc = vr.createVoiceReferences({ outputDir: out });
        const book = v4Book({ manifest: { build_id: 'build_b' }, book: { language: 'ru' } }, { anna: { timbre: 'Warm.' } });
        expect(() => svc.storeUpload(book, 'anna', Buffer.from('x'), 'text/plain')).to.throw().with.property('status', 415);
        const scope = svc.storeUpload(book, 'anna', toneWav(6), 'audio/wav');
        expect(scope.upload.file).to.match(/^voices\/anna\/uploads\/c[0-9a-z]+\.wav$/);
        const provider = require('@animastor/generation').comfyuiProvider;
        const units = svc.planCandidates(book, 'b', scope, { ...provider, assembleVoiceTranscribeWorkflow: (spec) => ({ spec }) });
        expect(units).to.have.length(1);
        const files = svc.jobInputFiles({ build_id: 'build_b', input: units[0].input });
        expect(files[0].name).to.equal(`vupl_${scope.upload.sha256.slice(0, 32)}.wav`);
        expect(fs.existsSync(files[0].path)).to.equal(true);
        const p = svc.paths.candidateWav('build_b', 'anna', scope.candidate_id);
        fs.writeFileSync(p, withInfo(toneWav(6), { asr_transcript: 'Слова из образца.' }));
        const c = svc.onCandidatePlaced({ book_id: 'b', build_id: 'build_b', scene_id: 'anna', unit_key: scope.candidate_id, job_id: 'j' }, p);
        expect(c).to.include({ source: 'uploaded', ref_text: 'Слова из образца.', ref_text_source: 'asr', verification: 'passed' });
        const { reference: ref } = svc.selectCandidate(book, 'anna', scope.candidate_id, { refText: 'Слова из образца, исправленные.' });
        expect(ref).to.include({ source: 'uploaded', ref_text: 'Слова из образца, исправленные.', seed: null, model: null });
    });

    it('(В8) synthesis without a narrator is refused: 409 voice_reference_required, reason missing_voice', () => {
        const svc = vr.createVoiceReferences({ outputDir: out });
        // a book whose narrator.json is missing or broken has no narrator hero in memory
        const book = v4Book({ manifest: { build_id: 'build_b' } }, { anna: { timbre: 'a' } });
        lockReference(book, out, 'anna');
        expect(svc.referenceStatus(book, 'narrator').status).to.equal('missing_voice');
        const segs = [{ segment_type: 'narration', text: 'Текст.' }, { segment_type: 'dialogue', text: 'anna: Привет.' }];
        const ids = generation.requiredVoiceIds(segs, { payload: {} }, { ...book, book: { defaults: {} } });
        expect(ids.sort()).to.deep.equal(['anna', 'narrator']);
        expect(() => svc.requireReferences(book, ids)).to.throw().that.satisfies((e) =>
            e.status === 409 && e.code === 'voice_reference_required'
            && JSON.stringify(e.details) === JSON.stringify({ character_ids: ['narrator'], reasons: { narrator: 'missing_voice' } }));
    });

    it('(В1) an uploaded reference confirmed by a person (verification "user") is usable; a designed one must have passed', () => {
        const svc = vr.createVoiceReferences({ outputDir: out });
        const book = v4Book({ manifest: { build_id: 'build_b' } }, { narrator: { timbre: 't' } });
        lockReference(book, out, 'narrator');
        const ref = voiceOf(book, 'narrator').reference;
        expect(svc.referenceStatus(book, 'narrator').status).to.equal('ok');
        Object.assign(ref, { source: 'uploaded', verification: 'user' });
        expect(svc.referenceStatus(book, 'narrator').status).to.equal('ok');
        delete ref.verification;
        expect(svc.referenceStatus(book, 'narrator').status).to.equal('not_verified');
        Object.assign(ref, { source: 'designed', verification: 'user' });
        expect(svc.referenceStatus(book, 'narrator').status).to.equal('malformed');
        Object.assign(ref, { source: 'designed', verification: 'failed' });
        expect(svc.referenceStatus(book, 'narrator').status).to.equal('not_verified');
    });

    // ── paths of uploads: every value that reaches the disk is re-checked ──
    describe('upload paths cannot leave build_<id>/voices/<voice>/uploads/', () => {
        const provider = () => ({ ...require('@animastor/generation').comfyuiProvider, assembleVoiceTranscribeWorkflow: (spec) => ({ spec }) });
        const snapshot = (root) => {
            const list = [];
            (function walk(d, rel) {
                for (const e of fs.readdirSync(d, { withFileTypes: true })) {
                    const r = rel ? `${rel}/${e.name}` : e.name;
                    if (e.isDirectory()) walk(path.join(d, e.name), r); else list.push(`${r}=${fs.readFileSync(path.join(d, e.name)).length}`);
                }
            })(root, '');
            return list.sort().join('\n');
        };
        let svc, book, scope, secret;
        beforeEach(() => {
            svc = vr.createVoiceReferences({ outputDir: out });
            book = v4Book({ manifest: { build_id: 'build_b' }, book: { language: 'ru' } }, { anna: { timbre: 'Warm.' }, boris: { timbre: 'Low.' } });
            scope = svc.storeUpload(book, 'anna', toneWav(6), 'audio/wav');
            secret = path.join(out, 'secret.wav');
            fs.writeFileSync(secret, 'secret');
        });

        const BAD_BUILD_IDS = ['..', '../x', 'a/b', 'a\\b', '/abs', '', 'build b', null, undefined, 42];
        for (const buildId of BAD_BUILD_IDS) {
            it(`build_id ${JSON.stringify(buildId)} is refused by every path builder`, () => {
                const before = snapshot(out);
                const bad = (fn) => { try { fn(); } catch (err) { return err.code || err.message; } return null; };
                expect(bad(() => svc.paths.voiceDir(buildId, 'anna'))).to.equal('bad_request');
                expect(bad(() => svc.paths.candidateWav(buildId, 'anna', 'c1'))).to.equal('bad_request');
                expect(bad(() => svc.paths.uploadFile(buildId, 'anna', 'c1', 'wav'))).to.equal('bad_request');
                expect(bad(() => svc.paths.resolveUpload(buildId, scope.upload.file))).to.equal('bad_request');
                expect(bad(() => svc.paths.resolveLink(buildId, 'voices/anna/c1.wav'))).to.not.equal(null);
                expect(bad(() => svc.jobInputFiles({ build_id: buildId, scene_id: 'anna', unit_key: scope.candidate_id, input: { input_files: [{ name: 'n', rel: scope.upload.file }] } }))).to.equal('bad_request');
                if (buildId) {
                    const evilBook = v4Book({ manifest: { build_id: buildId }, book: { language: 'ru' } }, { anna: { timbre: 'Warm.' } });
                    expect(bad(() => svc.storeUpload(evilBook, 'anna', toneWav(6), 'audio/wav'))).to.equal('bad_request');
                    expect(bad(() => svc.planCandidates(evilBook, 'b', scope, provider()))).to.not.equal(null);
                }
                expect(snapshot(out)).to.equal(before);
            });
        }

        const BAD_LINKS = [
            '../secret.wav', 'voices/anna/uploads/../../../../secret.wav', 'voices/anna/uploads/../c1.wav',
            '/etc/passwd', 'voices\\anna\\uploads\\c1.wav', 'voices/anna/uploads/c1.wav/../x.wav',
            'voices/anna/uploads/sub/c1.wav', 'voices/anna/c1.wav', 'voices/../uploads/c1.wav', 'voices/anna/uploads/c1',
            'voices/anna/uploads/c1.exe', 'voices/anna/uploads/c1.sh', 'voices/anna/uploads/c1.WAV', 'voices/anna/uploads/.wav',
            'voices/anna/uploads/c.1.wav', 'voices/anna/uploads/c1.wav\u0000', '', null, undefined, 7, { file: 'x' },
        ];
        for (const link of BAD_LINKS) {
            it(`upload link ${JSON.stringify(link)} is refused where it is planned and where it is used`, () => {
                const before = snapshot(out);
                expect(() => svc.paths.resolveUpload('build_b', link)).to.throw().with.property('code', 'bad_upload_link');
                // a job row that came back from storage with a tampered link
                expect(() => svc.jobInputFiles({ build_id: 'build_b', scene_id: 'anna', unit_key: scope.candidate_id, input: { input_files: [{ name: 'n', rel: link }] } }))
                    .to.throw().with.property('code', 'bad_upload_link');
                // a command whose scope.voice carries a tampered link: nothing is planned or written
                expect(() => svc.planCandidates(book, 'b', { ...scope, upload: { ...scope.upload, file: link } }, provider())).to.throw();
                expect(snapshot(out)).to.equal(before);
                expect(fs.readFileSync(secret, 'utf8')).to.equal('secret');
            });
        }

        it('an extension outside wav|mp3|ogg|flac is refused at upload, at planning and in the path builder', () => {
            const before = snapshot(out);
            for (const type of ['text/plain', 'application/x-sh', 'audio/aac', 'video/mp4', '', undefined]) {
                expect(() => svc.storeUpload(book, 'anna', toneWav(6), type), String(type)).to.throw().with.property('status', 415);
            }
            for (const ext of ['exe', 'sh', 'WAV', 'wav/../x', '../wav', '', null, undefined]) {
                expect(() => svc.paths.uploadFile('build_b', 'anna', 'c1', ext), String(ext)).to.throw().with.property('code', 'bad_request');
                expect(() => svc.paths.relativeUpload('anna', 'c1', ext), String(ext)).to.throw().with.property('code', 'bad_request');
                expect(() => svc.planCandidates(book, 'b', { ...scope, upload: { ...scope.upload, ext } }, provider()), String(ext)).to.throw();
            }
            expect(snapshot(out)).to.equal(before);
        });

        it('a link of another voice or another candidate is not this job\'s file', () => {
            const other = svc.storeUpload(book, 'boris', toneWav(6), 'audio/wav');
            const job = (rel) => ({ build_id: 'build_b', scene_id: 'anna', unit_key: scope.candidate_id, input: { input_files: [{ name: 'n', rel }] } });
            expect(svc.jobInputFiles(job(scope.upload.file))[0].path).to.equal(path.join(out, 'build_b', 'voices', 'anna', 'uploads', `${scope.candidate_id}.wav`));
            expect(() => svc.jobInputFiles(job(other.upload.file))).to.throw().with.property('code', 'bad_upload_link');
            expect(() => svc.jobInputFiles(job('voices/anna/uploads/cother.wav'))).to.throw().with.property('code', 'bad_upload_link');
            expect(() => svc.planCandidates(book, 'b', { ...scope, upload: other.upload }, provider())).to.throw().with.property('code', 'bad_upload_link');
            expect(() => svc.planCandidates(book, 'b', { ...scope, upload: { ...scope.upload, sha256: 'xyz' } }, provider())).to.throw().with.property('code', 'bad_request');
        });

        it('deleting a candidate never unlinks a file its metadata points at outside its own uploads folder', () => {
            svc.planCandidates(book, 'b', scope, provider());
            const metaPath = svc.paths.candidateJson('build_b', 'anna', scope.candidate_id);
            const upload = path.join(out, 'build_b', scope.upload.file);
            const boris = svc.storeUpload(book, 'boris', toneWav(6), 'audio/wav');
            const borisFile = path.join(out, 'build_b', boris.upload.file);
            for (const file of ['../../../secret.wav', '../secret.wav', boris.upload.file, secret]) {
                const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
                fs.writeFileSync(metaPath, JSON.stringify({ ...meta, status: 'failed', upload: { ...meta.upload, file } }));
                expect(svc.deleteCandidate(book, 'anna', scope.candidate_id)).to.equal(true);
                expect(fs.readFileSync(secret, 'utf8'), file).to.equal('secret');
                expect(fs.existsSync(borisFile), file).to.equal(true);
                fs.writeFileSync(metaPath, JSON.stringify({ ...meta, status: 'failed' }));
            }
            // the untampered metadata does remove the candidate's own upload
            expect(fs.existsSync(upload)).to.equal(true);
            expect(svc.deleteCandidate(book, 'anna', scope.candidate_id)).to.equal(true);
            expect(fs.existsSync(upload)).to.equal(false);
        });
    });

    it('«Очистить кэш» helper removes generated content but keeps voices/', () => {
        const b = path.join(out, 'build_b');
        fs.mkdirSync(path.join(b, 'voices', 'anna'), { recursive: true });
        fs.writeFileSync(path.join(b, 'voices', 'anna', 'c1.wav'), 'w');
        fs.writeFileSync(path.join(b, 'scene.mp3'), 'x');
        fs.mkdirSync(path.join(b, '.incoming'));
        expect(clearBuildDirKeepingVoices(b)).to.deep.equal({ removed: 2, kept: ['voices'] });
        expect(fs.readdirSync(b)).to.deep.equal(['voices']);
        fs.rmSync(path.join(b, 'voices'), { recursive: true });
        clearBuildDirKeepingVoices(b);
        expect(fs.existsSync(b)).to.equal(false);
    });
});

describe('voices of a scene (generation.js)', () => {
    const book = v4Book({ book: { defaults: {} } }, { narrator: { timbre: 'n' }, anna: { timbre: 'a' } });
    it('characters with a voice entry use their voice; episodic speakers and narration → narrator', () => {
        const segs = [
            { segment_type: 'narration', text: 'Текст.' },
            { segment_type: 'dialogue', text: 'anna: Привет.' },
            { segment_type: 'dialogue', text: 'женщина в будочке: Нет.' },
        ];
        expect(generation.requiredVoiceIds(segs, { payload: {} }, book).sort()).to.deep.equal(['anna', 'narrator']);
        expect(generation.voiceIdForSpeaker('женщина в будочке', { payload: {} }, book)).to.equal('narrator');
        expect(generation.voiceIdForSpeaker('anna', { payload: {} }, book)).to.equal('anna');
    });
});
