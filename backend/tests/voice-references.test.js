'use strict';

// VOICE_REFERENCES.md — voice reference service (no PG / no GPU)

const { expect } = require('chai');
const fs = require('fs');
const os = require('os');
const path = require('path');

const vr = require('../src/audio/voice-references');
const { clearBuildDirKeepingVoices } = require('../src/utils/build-dir');
const generation = require('../src/audio/generation');
const { lockReference, toneWav, phraseWords } = require('./helpers/voice-reference-fixture');
const BA_REAL = require('./fixtures/voice-ref-ba-narrator-20261205.json');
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
    it('threshold 0.05 (policy 2, kept by policy 3); the result carries cer, max_cer, policy_version', () => {
        expect(vr.COMPARISON_POLICY_VERSION).to.equal(3);
        expect(vr.TRANSCRIPT_CER_MAX).to.equal(0.05);
        const p = PHRASES.ru.conversational.text;
        expect(vr.compareTranscript(p, p.toUpperCase())).to.include({ passed: true, cer: 0, max_cer: 0.05, policy_version: 3 });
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

describe('voice references — verdict (policy 3: CER + head / tail, approved | review | retry_needed)', () => {
    const P = REAL_NARRATIVE;
    // a clean 15 s take: speech 0.1 … 14.5 s
    const clean = (asr = P, opts = {}) => ({ refText: P, asrTranscript: asr, durationSec: 15, words: phraseWords(asr, { start: 0.1, end: 14.5, ...opts }) });

    it('default thresholds are one frozen policy; every threshold lands in the result', () => {
        expect(vr.VERDICT_POLICY).to.deep.equal({
            cer_approved_max: 0.05, cer_review_max: 0.08,
            head_margin_sec: 0.4, head_review_sec: 0.5, head_retry_sec: 1.0,
            tail_margin_sec: 0.4, tail_review_sec: 0.5, tail_retry_sec: 1.0,
        });
        expect(Object.isFrozen(vr.VERDICT_POLICY)).to.equal(true);
        const v = vr.candidateVerdict(clean());
        expect(v).to.include({ verdict: 'approved', policy_version: 3 });
        expect(v.policy).to.deep.equal({ ...vr.VERDICT_POLICY });
        expect(v.problems).to.deep.equal([]);
        expect(v.warnings).to.deep.equal([]);
        expect(v.head).to.include({ status: 'ok', raw_sec: 0.1, excess_sec: 0 });
        expect(v.tail).to.include({ status: 'ok', raw_sec: 0.5, excess_sec: 0.1 });
    });

    it('CER: ≤ 0.05 approved, ≤ 0.08 review (one word), above → retry_needed transcript_mismatch (overridable)', () => {
        const lostWord = P.replace('негромкая ', '');                     // CER 0.0704
        const lostTwo = P.replace('редкие прохожие', 'прохожие').replace('негромкая ', '');
        const lostClause = P.replace(', а где-то вдали звучала негромкая музыка', '');
        const r = vr.candidateVerdict(clean(lostWord));
        expect(r).to.include({ verdict: 'review' });
        expect(r.transcript).to.include({ status: 'review', cer: 0.0704, approved_max: 0.05, review_max: 0.08 });
        expect(r.warnings).to.deep.equal(['transcript_review']);
        const two = vr.candidateVerdict(clean(lostTwo));
        expect(two.transcript.cer).to.be.above(0.08);
        expect(two).to.include({ verdict: 'retry_needed' });
        expect(two.problems).to.deep.equal(['transcript_mismatch']);
        const clause = vr.candidateVerdict({ refText: P, asrTranscript: lostClause, durationSec: 15, words: phraseWords(lostClause, { start: 0.1, end: 11 }) });
        expect(clause.problems).to.deep.equal(['transcript_mismatch']);
        // a failed transcript is not also blamed on the edges
        expect(clause.warnings).to.deep.equal([]);
        expect(vr.isOverridable({ status: 'ready', source: 'designed', verification: 'failed', verification_problems: two.problems })).to.equal(true);
    });

    it('thresholds are parameters: the same take changes level with the policy', () => {
        const lostWord = P.replace('негромкая ', '');
        expect(vr.candidateVerdict(clean(lostWord), { cer_approved_max: 0.08 }).verdict).to.equal('approved');
        expect(vr.candidateVerdict(clean(lostWord), { cer_review_max: 0.05 }).verdict).to.equal('retry_needed');
        // exactly on a boundary is still inside it
        const exact = vr.candidateVerdict(clean(lostWord), { cer_approved_max: vr.transcriptCer(P, lostWord) });
        expect(exact.verdict).to.equal('approved');
        const tail = { refText: P, asrTranscript: P, durationSec: 15, words: phraseWords(P, { start: 0.1, end: 14 }) };   // tail 1.0 s
        expect(vr.candidateVerdict(tail).verdict).to.equal('review');
        expect(vr.candidateVerdict(tail, { tail_margin_sec: 0.6 }).verdict).to.equal('approved');
        expect(vr.candidateVerdict(tail, { tail_retry_sec: 0.55 }).verdict).to.equal('retry_needed');
    });

    it('tail: margin 0.4 s, excess > 0.5 s → review, > 1.0 s → retry_needed tail_excess (not overridable)', () => {
        const at = (end) => vr.candidateVerdict({ refText: P, asrTranscript: P, durationSec: 15, words: phraseWords(P, { start: 0.1, end }) });
        expect(at(14.1).tail).to.include({ status: 'ok', raw_sec: 0.9, excess_sec: 0.5 });          // on the boundary
        const review = at(14);
        expect(review.tail).to.include({ status: 'review', raw_sec: 1, excess_sec: 0.6, word: 'музыка.', at_sec: 14 });
        expect(review).to.include({ verdict: 'review' });
        expect(review.warnings).to.deep.equal(['tail_review']);
        expect(at(13.6).tail).to.include({ status: 'review', excess_sec: 1 });                     // on the boundary
        const retry = at(13.5);
        expect(retry.tail).to.include({ status: 'retry_needed', raw_sec: 1.5, excess_sec: 1.1 });
        expect(retry).to.include({ verdict: 'retry_needed' });
        expect(retry.problems).to.deep.equal(['tail_excess']);
        expect(vr.isOverridable({ status: 'ready', source: 'designed', verification: 'failed', verification_problems: retry.problems })).to.equal(false);
        // risk grows with the excess: ok < 30 ≤ review < 70 ≤ retry
        expect(at(14.1).tail.risk_percent).to.equal(30);
        expect(review.tail.risk_percent).to.be.within(30, 70);
        expect(retry.tail.risk_percent).to.be.within(70, 100);
    });

    it('tail: words Whisper heard after the text (a hallucination) count as sound past the speech', () => {
        const words = phraseWords(P, { start: 0.1, end: 13, after: ['Угу.'] });
        const asr = `${P} Угу.`;
        const v = vr.candidateVerdict({ refText: P, asrTranscript: asr, durationSec: 15, words });
        expect(v.transcript.status).to.equal('approved');                 // the text alone would pass
        expect(v.tail).to.include({ status: 'retry_needed', raw_sec: 2, word: 'музыка.', at_sec: 13 });
        expect(v.tail.extra_words).to.deep.equal(['Угу.']);
        expect(v.problems).to.deep.equal(['tail_excess']);
    });

    it('tail: the last word misheard by one letter is still the last word («музыко»)', () => {
        const asr = P.replace('музыка.', 'музыко.');
        const v = vr.candidateVerdict(clean(asr));
        expect(v.tail).to.include({ status: 'ok', word: 'музыко.', at_sec: 14.5 });
    });

    it('head: sound before the first word — same margins; a stray short word on the attack counts as head', () => {
        const at = (start, before = []) => vr.candidateVerdict({ refText: P, asrTranscript: [...before, P].join(' '), durationSec: 15, words: phraseWords(P, { start, end: 14.5, before }) });
        expect(at(0.9).head).to.include({ status: 'ok', raw_sec: 0.9, excess_sec: 0.5 });
        const review = at(1.2);
        expect(review.head).to.include({ status: 'review', raw_sec: 1.2, word: 'Вечер', at_sec: 1.2 });
        expect(review.warnings).to.deep.equal(['head_review']);
        const retry = at(2);
        expect(retry.problems).to.deep.equal(['head_excess']);
        // «В» 0–0.26 s, then the text (cmxad53h70c08a02)
        const stray = at(0.26, ['В']);
        expect(stray.head).to.include({ status: 'ok', raw_sec: 0.26, word: 'Вечер' });
        expect(stray.head.extra_words).to.deep.equal(['В']);
        expect(stray.verdict).to.equal('approved');
        // noise recognised as words for 1.3 s before the text
        const noisy = at(1.3, ['э', 'м', 'а']);
        expect(noisy.transcript.status).to.equal('approved');
        expect(noisy.head).to.include({ status: 'review', raw_sec: 1.3, excess_sec: 0.9 });
        expect(noisy.head.extra_words).to.deep.equal(['э', 'м', 'а']);
    });

    it('no word timestamps → timing_unavailable (review); no transcript → retry_needed no_transcript (overridable)', () => {
        const v = vr.candidateVerdict({ refText: P, asrTranscript: P, durationSec: 15, words: [] });
        expect(v).to.include({ verdict: 'review' });
        expect(v.warnings).to.deep.equal(['timing_unavailable']);
        expect(v.head.status).to.equal('unavailable');
        expect(vr.candidateVerdict({ refText: P, asrTranscript: P, durationSec: null, words: phraseWords(P) }).warnings).to.deep.equal(['timing_unavailable']);
        // garbage in words is ignored, not thrown on
        expect(vr.candidateVerdict({ refText: P, asrTranscript: P, durationSec: 15, words: [null, 7, { w: 'Вечер', start: 'x', end: 1 }, { w: 'Вечер', start: 2, end: 1 }] }).warnings).to.deep.equal(['timing_unavailable']);
        const none = vr.candidateVerdict({ refText: P, asrTranscript: null, durationSec: 15, words: [] });
        expect(none).to.include({ verdict: 'retry_needed' });
        expect(none.problems).to.deep.equal(['no_transcript']);
    });

    it('format / duration problems of the caller → retry_needed, kept; the verdict\'s own problems are recomputed', () => {
        const v = vr.candidateVerdict({ ...clean(), problems: ['format', 'too_long', 'tail_excess', 'transcript_mismatch'] });
        expect(v).to.include({ verdict: 'retry_needed' });
        expect(v.problems).to.deep.equal(['format', 'too_long']);
    });

    it('score and verdictIsBetter: rank first (approved > review > retry_needed), then CER and edge risk', () => {
        const a = vr.candidateVerdict(clean());
        const b = vr.candidateVerdict(clean(P.replace('тёплый', 'теплой')));
        const tailR = vr.candidateVerdict({ refText: P, asrTranscript: P, durationSec: 15, words: phraseWords(P, { start: 0.1, end: 14 }) });
        expect(a.score).to.be.above(b.score);
        expect(vr.verdictIsBetter(a, b)).to.equal(true);
        expect(vr.verdictIsBetter(b, a)).to.equal(false);
        expect(vr.verdictIsBetter(b, tailR)).to.equal(true);                // approved beats review even with a higher CER
        expect(vr.verdictIsBetter(a, null)).to.equal(true);
    });

    it('the three real narrator candidates of 05.12 (book ba_1796217350210) are approved', () => {
        const got = {};
        for (const id of ['cmxad53h68818c01', 'cmxad53h70c08a02', 'cmxad53gzde6df30']) {
            const c = BA_REAL[id];
            expect(c.ref_text).to.equal(REAL_NARRATIVE);
            got[id] = vr.candidateVerdict({ refText: c.ref_text, asrTranscript: c.asr_transcript, words: c.words, durationSec: c.duration_sec });
            expect(got[id].verdict, id).to.equal('approved');
            expect(got[id].problems).to.deep.equal([]);
            expect(got[id].warnings).to.deep.equal([]);
        }
        expect(got.cmxad53h68818c01.transcript.cer).to.equal(0.007);
        expect(got.cmxad53h68818c01.tail).to.include({ status: 'ok', raw_sec: 0.76, excess_sec: 0.36 });
        expect(got.cmxad53h70c08a02.transcript.cer).to.equal(0.0211);
        expect(got.cmxad53h70c08a02.head).to.include({ status: 'ok', raw_sec: 0.26, word: 'вечер' });
        expect(got.cmxad53h70c08a02.head.extra_words).to.deep.equal(['В']);
        expect(got.cmxad53h70c08a02.tail).to.include({ status: 'ok', raw_sec: 0.14 });
    });

    it('applyVerdict: approved / review → verification passed, retry_needed → failed; metadata fields', () => {
        const meta = (asr, words) => ({ ref_text: P, asr_transcript: asr, words, duration_sec: 15, verification_problems: [] });
        const review = vr.applyVerdict(meta(P.replace('негромкая ', ''), phraseWords(P, { start: 0.1, end: 14.5 })));
        expect(review).to.include({ verdict: 'review', verification: 'passed', transcript_match: false, transcript_cer: 0.0704, transcript_cer_max: 0.05, transcript_cer_review_max: 0.08, comparison_policy_version: 3 });
        expect(review.verdict_warnings).to.deep.equal(['transcript_review']);
        expect(review.verification_problems).to.deep.equal([]);
        expect(review.head_check.status).to.equal('ok');
        expect(review.verdict_policy).to.deep.equal({ ...vr.VERDICT_POLICY });
        expect(review.verdict_score).to.be.a('number');
        const tail = vr.applyVerdict(meta(P, phraseWords(P, { start: 0.1, end: 13 })));
        expect(tail).to.include({ verdict: 'retry_needed', verification: 'failed', transcript_match: true });
        expect(tail.verification_problems).to.deep.equal(['tail_excess']);
        expect(vr.applyVerdict(meta(P, phraseWords(P, { start: 0.1, end: 14.5 })), { cer_review_max: 0.1 }).verdict_policy.cer_review_max).to.equal(0.1);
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
        expect(by.cmxad53h68818c01).to.include({ verification: 'passed', transcript_match: true, transcript_cer: 0.007, transcript_cer_max: 0.05, comparison_policy_version: 3, rechecked_from_policy_version: 1 });
        expect(by.cmxad53h70c08a02).to.include({ verification: 'passed', transcript_cer: 0.0211, comparison_policy_version: 3 });
        // written by policy 1 without word timestamps → no edges to measure: review, still usable
        expect(by.cmxad53h70c08a02).to.include({ verdict: 'review' });
        expect(by.cmxad53h70c08a02.verdict_warnings).to.deep.equal(['timing_unavailable']);
        expect(by.cmxad53h70c08a02.verification_problems).to.deep.equal([]);
        expect(by.cshort.verification).to.equal('failed');
        expect(by.cshort.verification_problems).to.deep.equal(['too_short']);
        // written to disk once: the next read does not recheck again
        const disk = JSON.parse(fs.readFileSync(svc.paths.candidateJson('build_b', 'narrator', 'cmxad53h68818c01'), 'utf8'));
        expect(disk).to.include({ comparison_policy_version: 3, verification: 'passed', rechecked_from_policy_version: 1 });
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

    it('recheck policy 2 → 3 (no synthesis): real BA candidates approved, a long tail fails, a lost word becomes review', () => {
        const logs = [];
        const svc = vr.createVoiceReferences({ outputDir: out, log: (l) => logs.push(l) });
        const book = v4Book({ manifest: { build_id: 'build_b' }, book: { language: 'ru' } }, { narrator: { timbre: 'Deep.' } });
        // policy 2 metadata as it is on the server after the 05.12 recheck (passed, CER, words kept)
        const v2 = (id, extra) => writeV1Candidate(svc, 'narrator', id, {
            comparison_policy_version: 2, verification: 'passed', verification_problems: [], transcript_match: true, transcript_cer_max: 0.05,
            rechecked_from_policy_version: 1, ...extra,
        });
        for (const [i, id] of ['cmxad53h68818c01', 'cmxad53h70c08a02'].entries()) {
            const c = BA_REAL[id];
            v2(id, { created_at: `2026-12-05T12:02:41.75${i}Z`, asr_transcript: c.asr_transcript, words: c.words, duration_sec: c.duration_sec });
        }
        // passed under policy 2, but 2 s of sound after the last word
        v2('ctail', { created_at: '2026-12-05T12:02:41.760Z', asr_transcript: REAL_NARRATIVE, words: phraseWords(REAL_NARRATIVE, { start: 0.1, end: 13 }), duration_sec: 15 });
        // failed under policy 2 on one lost word (CER 0.0704)
        const lost = REAL_NARRATIVE.replace('негромкая ', '');
        v2('clost', { created_at: '2026-12-05T12:02:41.761Z', asr_transcript: lost, words: phraseWords(lost, { start: 0.1, end: 14.5 }), duration_sec: 15, verification: 'failed', verification_problems: ['transcript_mismatch'] });
        const by = Object.fromEntries(svc.listCandidates(book, 'narrator').map((c) => [c.candidate_id, c]));
        for (const id of ['cmxad53h68818c01', 'cmxad53h70c08a02']) {
            expect(by[id], id).to.include({ verdict: 'approved', verification: 'passed', comparison_policy_version: 3, rechecked_from_policy_version: 2 });
            expect(by[id].words).to.equal(undefined);                    // the list does not carry the timestamps
        }
        expect(by.ctail).to.include({ verdict: 'retry_needed', verification: 'failed', transcript_match: true });
        expect(by.ctail.verification_problems).to.deep.equal(['tail_excess']);
        expect(by.ctail.tail_check).to.include({ status: 'retry_needed', raw_sec: 2 });
        expect(by.clost).to.include({ verdict: 'review', verification: 'passed', transcript_cer: 0.0704 });
        expect(by.clost.verdict_warnings).to.deep.equal(['transcript_review']);
        expect(logs.filter((l) => l.includes('recheck policy 2 → 3')).length).to.equal(4);
        // the words stay on disk (a later policy can recheck again)
        const disk = JSON.parse(fs.readFileSync(svc.paths.candidateJson('build_b', 'narrator', 'cmxad53h68818c01'), 'utf8'));
        expect(disk.words).to.have.length(BA_REAL.cmxad53h68818c01.words.length);
        expect(disk.head_check.status).to.equal('ok');
        // review: pinned like approved (no override); tail_excess: never, even with override
        expect(svc.selectCandidate(book, 'narrator', 'clost').override).to.equal(false);
        delete voiceOf(book, 'narrator').reference;
        expect(() => svc.selectCandidate(book, 'narrator', 'ctail')).to.throw().that.satisfies((e) => e.code === 'candidate_not_verified' && e.details.overridable === false);
        expect(() => svc.selectCandidate(book, 'narrator', 'ctail', { override: true })).to.throw().with.property('code', 'candidate_not_overridable');
        const { override } = svc.selectCandidate(book, 'narrator', 'cmxad53h70c08a02');
        expect(override).to.equal(false);
        // a policy-3 candidate is not rechecked again
        const n = logs.length;
        svc.listCandidates(book, 'narrator');
        expect(logs.length).to.equal(n);
    });

    it('acceptance (onCandidatePlaced): the node words decide head / tail of a designed candidate', () => {
        const svc = vr.createVoiceReferences({ outputDir: out });
        const book = v4Book({ manifest: { build_id: 'build_b' }, book: { language: 'ru' } }, { anna: { timbre: 'Warm.' } });
        const provider = require('@animastor/generation').comfyuiProvider;
        const units = svc.planCandidates(book, 'b', { mode: 'design', character_ids: ['anna'], count: 2 }, { ...provider, assembleVoiceReferenceWorkflow: (spec) => ({ spec }) });
        const phrase = PHRASES.ru.conversational.text;
        const place = (u, meta) => {
            const p = svc.paths.candidateWav('build_b', 'anna', u.unit_key);
            fs.writeFileSync(p, withInfo(toneWav(10), meta));
            return svc.onCandidatePlaced({ book_id: 'b', build_id: 'build_b', scene_id: 'anna', unit_key: u.unit_key, job_id: 'j' }, p);
        };
        const ok = place(units[0], { asr_transcript: phrase, words: phraseWords(phrase, { start: 0.2, end: 9.7 }) });
        expect(ok).to.include({ verdict: 'approved', verification: 'passed', comparison_policy_version: 3 });
        const late = place(units[1], { asr_transcript: phrase, words: phraseWords(phrase, { start: 1.2, end: 9.7 }) });
        expect(late).to.include({ verdict: 'review', verification: 'passed' });
        expect(late.verdict_warnings).to.deep.equal(['head_review']);
        expect(late.head_check).to.include({ status: 'review', raw_sec: 1.2 });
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

// AUTO_VOICE_REFERENCE.md (owner's decisions 06.12) — the auto reference of the
// service: what an audio command does about a voice, the series (from gen_jobs
// rows, a fake db here), the candidate to pin, the panel line.
describe('voice references — auto reference (AUTO_VOICE_REFERENCE.md)', () => {
    let out; let svc; let book;
    const provider = {
        WORKFLOW_NAMES: { voiceReference: 'voice_reference' },
        assembleVoiceReferenceWorkflow: (o) => ({ '71': { inputs: { text: o.phrase, voice_instruction: o.description, seed: o.seed } } }),
    };
    const db = (rows) => ({ query: async () => ({ rows }) });
    const row = (unit_key, status, { ago = 0, desc } = {}) => ({ unit_key, status, created_at: new Date(Date.now() - ago), auto: { description_hash: desc } });
    beforeEach(() => {
        out = fs.mkdtempSync(path.join(os.tmpdir(), 'vref-auto-'));
        svc = vr.createVoiceReferences({ outputDir: out });
        book = v4Book({ manifest: { build_id: 'build_b' }, book: { language: 'ru' } }, { narrator: { timbre: 'Calm.', manner: 'Slow.' } });
    });
    afterEach(() => { fs.rmSync(out, { recursive: true, force: true }); });

    it('classifyVoice: missing → auto; a stale reference → auto, whoever pinned it (§7.1); an uploaded one stays ok; unusable → broken', () => {
        expect(svc.classifyVoice(book, 'narrator')).to.deep.equal({ kind: 'auto', status: 'missing' });
        const ref = lockReference(book, out, 'narrator');
        const v = voiceOf(book, 'narrator');
        v.reference.source_timbre_sha256 = require('@animastor/vbook-runtime/voice').timbreSha256('Old timbre.');
        expect(svc.classifyVoice(book, 'narrator')).to.deep.equal({ kind: 'auto', status: 'stale' });
        expect(() => svc.referenceInput(book, 'narrator')).to.throw().with.property('code', 'voice_reference_required');
        v.reference.origin = 'auto';
        expect(svc.classifyVoice(book, 'narrator')).to.deep.equal({ kind: 'auto', status: 'stale' });   // В1
        delete v.reference.origin;
        v.reference.source = 'uploaded';
        expect(svc.classifyVoice(book, 'narrator').kind).to.equal('ok');              // a person's file is always used
        v.reference.source = 'designed';
        v.reference.source_timbre_sha256 = require('@animastor/vbook-runtime/voice').timbreSha256(v.timbre);
        expect(svc.classifyVoice(book, 'narrator').kind).to.equal('ok');
        fs.appendFileSync(ref.path, Buffer.from([1]));
        expect(svc.classifyVoice(book, 'narrator')).to.deep.equal({ kind: 'broken', status: 'sha_mismatch' });  // В6
    });

    it('autoState: no rows → a new series 1; live → join; n=1 finished → continue with n=2; both → exhausted', async () => {
        const desc = svc.descriptionHash({ id: 'narrator', timbre: 'Calm.', manner: 'Slow.' });
        expect(await svc.autoState(db([]), book, 'b', 'narrator')).to.deep.equal({ live: null, next: null, exhausted: false, series_in_window: 0, new_series: 1 });
        expect((await svc.autoState(db([row('auto-1-1', 'running', { desc })]), book, 'b', 'narrator')).live).to.equal('auto-1-1');
        expect((await svc.autoState(db([row('auto-1-1', 'done', { desc })]), book, 'b', 'narrator')).next).to.deep.equal({ series: 1, n: 2 });
        // a cancelled candidate is no result: it is made again under its id
        expect((await svc.autoState(db([row('auto-1-1', 'cancelled', { desc })]), book, 'b', 'narrator')).next).to.deep.equal({ series: 1, n: 1 });
        const s = await svc.autoState(db([row('auto-1-1', 'done', { desc }), row('auto-1-2', 'failed', { desc })]), book, 'b', 'narrator');
        expect(s).to.include({ exhausted: true, series_in_window: 1, new_series: 2 });
        expect(s.next).to.equal(null);
    });

    it('autoState: series of another description or older than 24 h do not count (В1, В8); a reset starts over', async () => {
        const desc = svc.descriptionHash({ id: 'narrator', timbre: 'Calm.', manner: 'Slow.' });
        const day = 24 * 60 * 60 * 1000;
        const rows = [
            row('auto-1-1', 'done', { desc, ago: day + 1000 }), row('auto-1-2', 'done', { desc, ago: day + 500 }),
            row('auto-2-1', 'done', { desc }), row('auto-2-2', 'failed', { desc }),
            row('auto-3-1', 'done', { desc: 'other' }), row('auto-3-2', 'done', { desc: 'other' }),
        ];
        let s = await svc.autoState(db(rows), book, 'b', 'narrator');
        expect(s).to.include({ exhausted: true, series_in_window: 1, new_series: 4 });
        // a new timbre → the old series are another description: nothing to continue, nothing counted
        voiceOf(book, 'narrator').timbre = 'Husky.';
        s = await svc.autoState(db(rows), book, 'b', 'narrator');
        expect(s).to.include({ exhausted: false, series_in_window: 0, new_series: 4 });
        voiceOf(book, 'narrator').timbre = 'Calm.';
        await new Promise((r) => setTimeout(r, 5));
        svc.resetAuto(book, 'narrator');
        s = await svc.autoState(db(rows), book, 'b', 'narrator');
        expect(s).to.include({ exhausted: false, series_in_window: 0, new_series: 4 });
        expect(fs.existsSync(path.join(out, 'build_b', 'voices', 'narrator', 'auto-reset.json'))).to.equal(true);
    });

    it('planAutoCandidate: unit auto-<s>-<n> (VoiceDesign, timbre + manner for the narrator), pending metadata origin auto; a ready candidate is never made again', () => {
        const u = svc.planAutoCandidate(book, 'b', 'narrator', { series: 2, n: 1 }, provider);
        expect(u).to.include({ chapter_id: '_voices', scene_id: 'narrator', kind: 'voice_reference', unit_key: 'auto-2-1', build_id: 'build_b' });
        expect(u.input).to.include({ mode: 'auto', candidate_id: 'auto-2-1' });
        expect(u.input.auto).to.include({ series: 2, n: 1 });
        expect(JSON.parse(u.input.workflow_json)['71'].inputs).to.include({ text: PHRASES.ru.narrative.text, voice_instruction: 'Calm. Slow.' });
        const meta = svc.listCandidates(book, 'narrator')[0];
        expect(meta).to.include({ candidate_id: 'auto-2-1', status: 'pending', origin: 'auto', source: 'designed' });
        const p = path.join(out, 'build_b', 'voices', 'narrator', 'auto-2-1.json');
        fs.writeFileSync(p, JSON.stringify({ ...JSON.parse(fs.readFileSync(p, 'utf8')), status: 'ready' }));
        expect(svc.planAutoCandidate(book, 'b', 'narrator', { series: 2, n: 1 }, provider)).to.equal(null);
        voiceOf(book, 'narrator').timbre = ''; voiceOf(book, 'narrator').manner = '';
        expect(() => svc.planAutoCandidate(book, 'b', 'narrator', { series: 3, n: 1 }, provider)).to.throw().with.property('code', 'voice_description_empty');
    });

    it('autoPinChoice: the 1st only when approved; after the last the best approved / review (verdictIsBetter); retry_needed never', () => {
        const dir = path.join(out, 'build_b', 'voices', 'narrator');
        fs.mkdirSync(dir, { recursive: true });
        const put = (id, verdict, score) => fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({ candidate_id: id, status: 'ready', verdict, verdict_score: score }));
        put('auto-1-1', 'review', 97);
        expect(svc.autoPinChoice('build_b', 'narrator', 'auto-1-1')).to.equal(null);   // В4: the 2nd is made first
        put('auto-1-2', 'retry_needed', 40);
        expect(svc.autoPinChoice('build_b', 'narrator', 'auto-1-2').candidate_id).to.equal('auto-1-1');   // В5
        put('auto-1-2', 'review', 99);
        expect(svc.autoPinChoice('build_b', 'narrator', 'auto-1-2').candidate_id).to.equal('auto-1-2');
        put('auto-1-1', 'retry_needed', 10); put('auto-1-2', 'retry_needed', 20);
        expect(svc.autoPinChoice('build_b', 'narrator', 'auto-1-2')).to.equal(null);   // В2: the scenes are skipped
        put('auto-2-1', 'approved', 100);
        expect(svc.autoPinChoice('build_b', 'narrator', 'auto-2-1').candidate_id).to.equal('auto-2-1');
        expect(svc.autoPinChoice('build_b', 'narrator', 'c123')).to.equal(null);       // not an auto candidate
    });

    it('pinAuto: through the hero store, origin auto + verdict + timbre hash; a reference pinned by a person wins', () => {
        const dir = path.join(out, 'build_b', 'voices', 'narrator');
        fs.mkdirSync(dir, { recursive: true });
        const wav = toneWav(5);
        fs.writeFileSync(path.join(dir, 'auto-1-1.wav'), wav);
        fs.writeFileSync(path.join(dir, 'auto-1-1.json'), JSON.stringify({
            candidate_id: 'auto-1-1', status: 'ready', source: 'designed', verification: 'passed', verdict: 'review', verdict_score: 90,
            sha256: vr.sha256(wav), ref_text: 'Фраза.', model: 'm', seed: 7, language: 'Russian', origin: 'auto', comparison_policy_version: vr.COMPARISON_POLICY_VERSION,
        }));
        const store = { update: (id, mutate) => { const i = book.heroes.findIndex((h) => h.id === id); book.heroes[i] = mutate(JSON.parse(JSON.stringify(book.heroes[i]))); return book.heroes[i]; } };
        const r = svc.pinAuto(book, store, 'narrator', 'auto-1-1');
        expect(r.pinned).to.equal(true);
        expect(voiceOf(book, 'narrator').reference).to.include({ candidate_id: 'auto-1-1', origin: 'auto', verdict: 'review', verification: 'passed', locked: true });
        expect(voiceOf(book, 'narrator').reference.source_timbre_sha256).to.equal(require('@animastor/vbook-runtime/voice').timbreSha256('Calm. Slow.'));
        lockReference(book, out, 'narrator', { candidateId: 'cmanual' });
        expect(svc.pinAuto(book, store, 'narrator', 'auto-1-1')).to.deep.equal({ pinned: false, reason: 'pinned_by_person' });
        expect(voiceOf(book, 'narrator').reference.candidate_id).to.equal('cmanual');
        // the timbre was edited after a person pinned it: stale → the auto candidate takes its place, the file stays
        voiceOf(book, 'narrator').reference.source_timbre_sha256 = vr.sha256(Buffer.from('Old timbre.'));
        expect(svc.pinAuto(book, store, 'narrator', 'auto-1-1').pinned).to.equal(true);
        expect(voiceOf(book, 'narrator').reference.candidate_id).to.equal('auto-1-1');
        expect(fs.existsSync(path.join(dir, 'cmanual.wav'))).to.equal(true);
    });

    it('selectCandidate remembers the text the candidate was MADE from: an old one pinned after a timbre edit stays stale (§7.1)', () => {
        const dir = path.join(out, 'build_b', 'voices', 'narrator');
        fs.mkdirSync(dir, { recursive: true });
        const wav = toneWav(5);
        fs.writeFileSync(path.join(dir, 'cold1.wav'), wav);
        fs.writeFileSync(path.join(dir, 'cold1.json'), JSON.stringify({
            candidate_id: 'cold1', status: 'ready', source: 'designed', verification: 'passed', verdict: 'approved', sha256: vr.sha256(wav),
            description: 'Calm. Slow.', ref_text: 'Фраза.', model: 'm', seed: 7, language: 'Russian', comparison_policy_version: vr.COMPARISON_POLICY_VERSION,
        }));
        svc.selectCandidate(book, 'narrator', 'cold1');
        expect(svc.referenceStatus(book, 'narrator').status).to.equal('ok');
        voiceOf(book, 'narrator').manner = 'Fast.';                                   // the narrator: timbre + manner
        expect(svc.referenceStatus(book, 'narrator').status).to.equal('stale');
        delete voiceOf(book, 'narrator').reference;
        svc.selectCandidate(book, 'narrator', 'cold1');
        expect(svc.referenceStatus(book, 'narrator').status).to.equal('stale');
    });

    it('progress: voices_preparing lists the live auto voices of an audio command (narrator without a name)', () => {
        const { voicesPreparing } = require('../src/orchestration-v2/progress-adapter');
        const bookData = { heroes: [{ id: 'ivan', name: 'Иван' }] };
        const c = { kind: 'regenerate', scenes: [
            { chapter_id: '_voices', scene_id: 'narrator', running: 1 },
            { chapter_id: '_voices', scene_id: 'ivan', queued: 1 },
            { chapter_id: '_voices', scene_id: 'olga', done: 1 },
            { chapter_id: 'ch-1', scene_id: 'sc-1', queued: 1 },
        ] };
        expect(voicesPreparing(c, bookData)).to.deep.equal([
            { hero_id: 'narrator', name: null, status: 'running' }, { hero_id: 'ivan', name: 'Иван', status: 'queued' },
        ]);
        expect(voicesPreparing({ ...c, kind: 'voice_reference' }, bookData)).to.deep.equal([]);
    });
});
