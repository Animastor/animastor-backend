'use strict';

// IMAGE_REFERENCES.md §7.1 — one rule of staleness for portraits and voices.

const { expect } = require('chai');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const ir = require('../src/image-refs.cjs');
const voice = require('../src/voice');
const rf = require('../src/reference-freshness.cjs');
const runtime = require('../src');

const sha = (v) => crypto.createHash('sha256').update(v).digest('hex');
const A = 'a'.repeat(64);
const B = 'b'.repeat(64);
const W = 'reference_passport_changed';

describe('reference freshness (IMAGE_REFERENCES §7.1)', () => {
    let dir;
    beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fresh-')); });
    afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

    it('the rule: fresh | stale | user_uploaded; an unknown source text is fresh', () => {
        const f = rf.referenceFreshness;
        expect(f({ source: 'generated', sourceSha: A, currentSha: A })).to.deep.equal({ state: 'fresh', warning: null });
        expect(f({ source: 'generated', sourceSha: A, currentSha: B })).to.deep.equal({ state: 'stale', warning: W });
        expect(f({ source: 'designed', sourceSha: A, currentSha: [B, A] }).state).to.equal('fresh');
        expect(f({ source: 'generated', sourceSha: A, currentSha: null }).state).to.equal('stale');
        expect(f({ source: 'generated', sourceSha: null, currentSha: B })).to.deep.equal({ state: 'fresh', warning: null });
        expect(f({ source: 'uploaded', sourceSha: A, currentSha: A })).to.deep.equal({ state: 'user_uploaded', warning: null });
        expect(f({ source: 'uploaded', sourceSha: A, currentSha: B })).to.deep.equal({ state: 'user_uploaded', warning: W });
        expect(f({ source: 'uploaded', sourceSha: undefined, currentSha: B })).to.deep.equal({ state: 'user_uploaded', warning: null });
        expect(runtime.referenceFreshness).to.equal(f);
    });

    describe('portraits', () => {
        const bytes = Buffer.from('png');
        function put(name, meta) {
            const d = path.join(dir, 'refs', 'images', 'yura');
            fs.mkdirSync(d, { recursive: true });
            fs.writeFileSync(path.join(d, `${name}.png`), bytes);
            if (meta) fs.writeFileSync(path.join(d, `${name}.json`), JSON.stringify({ sha256: sha(bytes), ...meta }));
            return { file: `refs/images/yura/${name}.png`, sha256: sha(bytes), kind: 'portrait', source: 'generated' };
        }
        const hero = () => ({
            schema: 'animastor.character/1', id: 'yura', name: 'Юра', notes: 'n',
            passport: { appearance: 'Slim man, dark hair.', clothes: 'grey shirt' },
            looks: [{ id: 'beard', label: 'б', fields: { appearance: 'Slim man with a beard' } }, { id: 'coat', label: 'п', fields: { clothes: 'coat' } }],
        });
        const state = (h, look) => ir.imageRefFreshness(dir, ir.getLookImageRef(h, look), 'yura', ir.lookAppearance(h, look).appearance).state;

        it('appearance → stale; name, notes, clothes, spaces and the final dot → fresh; base and look do not touch each other', () => {
            const h = hero();
            ir.setLookImageRef(h, 'base', { ...put('base.m-1-1'), appearance_sha256: ir.appearanceSha256(h.passport.appearance) });
            ir.setLookImageRef(h, 'beard', { ...put('beard.m-1-1'), appearance_sha256: ir.appearanceSha256(h.looks[0].fields.appearance) });
            Object.assign(h, { name: 'Юрий', notes: 'other' });
            h.passport.clothes = 'red coat';
            h.passport.appearance = '  Slim   man, dark hair ';
            expect([state(h, 'base'), state(h, 'beard')]).to.deep.equal(['fresh', 'fresh']);
            h.passport.appearance = 'Slim man, blond hair.';
            expect([state(h, 'base'), state(h, 'beard')]).to.deep.equal(['stale', 'fresh']);
            expect(ir.usableLookImageRef(dir, h, 'base')).to.equal(null);
            expect(ir.usableLookImageRef(dir, h, 'coat')).to.equal(null);           // Р10: it wears the base face
            expect(ir.usableLookImageRef(dir, h, 'beard')).to.include({ ref_look: 'beard' });
            h.passport.appearance = 'Slim man, dark hair.';
            h.looks[0].fields.appearance = 'Slim man with a long beard';
            expect([state(h, 'base'), state(h, 'beard')]).to.deep.equal(['fresh', 'stale']);
            expect(ir.usableLookImageRef(dir, h, 'beard')).to.equal(null);
            expect(ir.usableLookImageRef(dir, h, 'coat')).to.include({ ref_look: 'base' });
            // the look is back on the base appearance → its stale portrait gives way to the base one
            h.looks[0].fields = { clothes: 'coat' };
            expect(ir.usableLookImageRef(dir, h, 'beard')).to.include({ ref_look: 'base' });
        });

        it('an old reference without the hash: from the candidate metadata (hash, or the prompt text); no text → fresh', () => {
            const was = 'Slim man, dark hair';
            const check = (ref, appearance) => ir.imageRefFreshness(dir, ref, 'yura', appearance).state;
            const byPrompt = put('base.m-1-1', { prompt: `${was}, ${ir.PORTRAIT_SUFFIX}` });
            expect([check(byPrompt, `${was}.`), check(byPrompt, 'Blond man')]).to.deep.equal(['fresh', 'stale']);
            const byHash = put('base.m-1-2', { appearance_sha256: ir.appearanceSha256(was) });
            expect([check(byHash, was), check(byHash, 'Blond man')]).to.deep.equal(['fresh', 'stale']);
            expect(ir.imageRefState(dir, byHash, 'yura', { appearance: 'Blond man' })).to.equal('outdated');
            expect(check(put('base.m-2-1'), 'Blond man')).to.equal('fresh');                              // no metadata
            expect(check(put('base.m-2-2', { prompt: 'another template' }), 'Blond man')).to.equal('fresh'); // no readable text
            expect(check(put('base.m-3-1', { sha256: B, appearance_sha256: A }), 'Blond man')).to.equal('fresh'); // metadata of other bytes
            expect(ir.imageRefFreshness(null, byHash, 'yura', 'Blond man').state).to.equal('fresh');
        });

        it('an upload: user_uploaded, state ok, always usable; the warning after an edit', () => {
            const h = hero();
            const ref = ir.setLookImageRef(h, 'base', { ...put('base.u12345678'), source: 'uploaded', appearance_sha256: ir.appearanceSha256(h.passport.appearance) });
            expect(ir.imageRefFreshness(dir, ref, 'yura', h.passport.appearance)).to.deep.equal({ state: 'user_uploaded', warning: null });
            h.passport.appearance = 'Blond man';
            expect(ir.imageRefFreshness(dir, ref, 'yura', h.passport.appearance)).to.deep.equal({ state: 'user_uploaded', warning: W });
            expect(ir.imageRefState(dir, ref, 'yura', { appearance: 'Blond man' })).to.equal('ok');
            expect(ir.usableLookImageRef(dir, h, 'base')).to.include({ ref_look: 'base' });
        });
    });

    describe('voices', () => {
        const bytes = Buffer.from('wav');
        function ref(id, extra = {}, meta = null) {
            const d = path.join(dir, 'voices', id);
            fs.mkdirSync(d, { recursive: true });
            fs.writeFileSync(path.join(d, 'c1.wav'), bytes);
            if (meta) fs.writeFileSync(path.join(d, 'c1.json'), JSON.stringify({ sha256: sha(bytes), ...meta }));
            else fs.rmSync(path.join(d, 'c1.json'), { force: true });
            return { file: `voices/${id}/c1.wav`, sha256: sha(bytes), ref_text: 'Ф.', source: 'designed', verification: 'passed', locked: true, ...extra };
        }
        const state = (id, v) => voice.voiceReferenceFreshness(v, { id, buildDir: dir }).state;

        it('a character: timbre → stale, manner → fresh', () => {
            const reference = ref('anna', { source_timbre_sha256: sha('Warm.') });
            expect(state('anna', { timbre: ' Warm. ', manner: 'Fast.', reference })).to.equal('fresh');
            expect(state('anna', { timbre: 'Cold.', manner: '', reference })).to.equal('stale');
            expect(voice.voiceReferenceFreshness({ timbre: 'Cold.' }, { id: 'anna' })).to.equal(null);
        });

        it('the narrator: timbre + manner; the old timbre-only hash does not make it stale', () => {
            const now = { timbre: 'Calm.', manner: 'Slow.' };
            const fresh = ref('narrator', { source_timbre_sha256: voice.voiceSourceSha256({ id: 'narrator', ...now }) });
            expect(voice.voiceSourceSha256({ id: 'narrator', ...now })).to.equal(sha('Calm. Slow.'));
            expect(state('narrator', { ...now, reference: fresh })).to.equal('fresh');
            expect(state('narrator', { ...now, manner: 'Fast.', reference: fresh })).to.equal('stale');
            const old = ref('narrator', { source_timbre_sha256: sha('Calm.') });
            expect(state('narrator', { ...now, reference: old })).to.equal('fresh');
            expect(state('narrator', { ...now, timbre: 'Husky.', reference: old })).to.equal('stale');
        });

        it('the metadata text wins over the stored hash; without hash and text → fresh; an upload is never stale', () => {
            // pinned before 0.12.0 after an edit: the hash is of the new timbre, the audio of the old one
            const wrong = ref('anna', { source_timbre_sha256: sha('Cold.') }, { description: 'Warm.' });
            expect(state('anna', { timbre: 'Cold.', reference: wrong })).to.equal('stale');
            const noHash = ref('anna', {}, { description: 'Warm.' });
            expect(state('anna', { timbre: 'Warm.', reference: noHash })).to.equal('fresh');
            expect(state('anna', { timbre: 'Cold.', reference: noHash })).to.equal('stale');
            expect(voice.isReferenceOutdated({ timbre: 'Cold.', reference: noHash }, { id: 'anna', buildDir: dir })).to.equal(true);
            expect(state('anna', { timbre: 'Cold.', reference: ref('anna') })).to.equal('fresh');
            const up = ref('anna', { source: 'uploaded', source_timbre_sha256: sha('Warm.') });
            expect(voice.voiceReferenceFreshness({ timbre: 'Cold.', reference: up }, { id: 'anna', buildDir: dir })).to.deep.equal({ state: 'user_uploaded', warning: W });
        });
    });
});
