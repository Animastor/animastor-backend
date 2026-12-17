'use strict';

// 0.11.0 — the image-reference port (animastor-docs architecture/IMAGE_REFERENCES.md §3, §6, §7)

const { expect } = require('chai');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const ir = require('../src/image-refs.cjs');
const { validateCharacterFile: validateCharacter } = require('../src/character-validator.cjs');

const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const H = 'a'.repeat(64);

function hero(extra = {}) {
    return {
        schema: 'animastor.character/1', id: 'yura', name: 'Юра',
        passport: { appearance: 'Slim adult man with a narrow face.', clothes: 'grey shirt' },
        looks: [
            { id: 'beard', label: 'С бородой', fields: { appearance: 'Slim adult man with a narrow face and a short beard' } },
            { id: 'coat', label: 'В пальто', fields: { clothes: 'long dark coat' } },
        ],
        ...extra,
    };
}

describe('image-refs port (0.11.0)', () => {
    describe('appearance', () => {
        it('normalises: NFC, collapsed whitespace, the final punctuation cut', () => {
            expect(ir.normaliseAppearance('  Slim  man,\n narrow face. ')).to.equal('Slim man, narrow face');
            expect(ir.normaliseAppearance('Face…!')).to.equal('Face');
            expect(ir.appearanceSha256('Slim man.')).to.equal(ir.appearanceSha256(' Slim  man '));
            expect(ir.appearanceSha256('')).to.equal(null);
            expect(ir.appearanceSha256('Slim man')).to.match(/^[0-9a-f]{64}$/);
        });

        it('lookAppearance: base, own, inherited (empty), unknown look, no passport (episodic)', () => {
            const h = hero();
            expect(ir.lookAppearance(h, 'base')).to.deep.equal({ look_id: 'base', appearance: 'Slim adult man with a narrow face', inherited: false });
            expect(ir.lookAppearance(h, 'beard').inherited).to.equal(false);
            expect(ir.lookAppearance(h, 'coat')).to.deep.equal({ look_id: 'coat', appearance: 'Slim adult man with a narrow face', inherited: true });
            expect(ir.lookAppearance(h, 'nope')).to.equal(null);
            expect(ir.lookAppearance({ id: 'x' }, 'base')).to.equal(null);
        });

        it('portraitLookOf: a look with the base appearance uses the base portrait (Р10)', () => {
            const h = hero();
            expect(ir.portraitLookOf(h, 'coat').ref_look).to.equal('base');
            expect(ir.portraitLookOf(h, 'beard').ref_look).to.equal('beard');
            h.looks.push({ id: 'same', fields: { appearance: 'Slim adult man with a narrow face' } });
            expect(ir.portraitLookOf(h, 'same').ref_look).to.equal('base', 'same text after normalisation');
        });
    });

    describe('reference object', () => {
        const ok = { file: 'refs/images/yura/base.auto-1-1.png', sha256: H };

        it('accepts the §6.2 fields and refuses bad values', () => {
            expect(ir.imageRefProblem({ ...ok, kind: 'portrait', source: 'generated', model: 'qwen-image-2512-Q4_K_M', seed: 5, locked: true, origin: 'auto', auto_verdict: 'review', appearance_sha256: H }, 'yura')).to.equal(null);
            expect(ir.imageRefProblem({ ...ok, origin: 'person' })).to.match(/origin/);
            expect(ir.imageRefProblem({ ...ok, auto_verdict: 'retry_needed' })).to.match(/auto_verdict/);
            expect(ir.imageRefProblem({ ...ok, appearance_sha256: 'x' })).to.match(/appearance_sha256/);
            expect(ir.imageRefProblem({ ...ok, file: 'refs/images/anna/base.png' }, 'yura')).to.match(/inside refs\/images\/yura/);
            expect(ir.imageRefProblem({ ...ok, file: 'refs/images/yura/a..png' })).to.match(/file/);
            expect(ir.imageRefProblem({ ...ok, file: '../refs/images/yura/a.png' })).to.match(/file/);
        });

        it('normaliseImageRef keeps origin / auto_verdict / appearance_sha256 (no silent drop) and nothing unknown', () => {
            const n = ir.normaliseImageRef({ ...ok, kind: 'portrait', origin: 'auto', auto_verdict: 'approved', appearance_sha256: H, extra: 1, model: null }, 'yura');
            expect(n).to.deep.equal({ ...ok, kind: 'portrait', origin: 'auto', auto_verdict: 'approved', appearance_sha256: H });
            expect(ir.normaliseImageRef({ ...ok, auto_verdict: 'approved' })).to.deep.equal(ok, 'auto_verdict only with origin auto');
            expect(ir.normaliseImageRef({ file: 'x' })).to.equal(null);
        });

        it('the character validator accepts the new keys without unknown-key warnings', () => {
            const h = hero({ image_refs: [{ ...ok, kind: 'portrait', origin: 'auto', auto_verdict: 'approved', appearance_sha256: H, locked: true }] });
            const r = validateCharacter(h, { filename: 'yura.json' });
            expect(r.errors, JSON.stringify(r.errors)).to.deep.equal([]);
            expect((r.warnings || []).filter((w) => /image_refs/.test(JSON.stringify(w)))).to.deep.equal([]);
            const bad = validateCharacter(hero({ image_refs: [{ ...ok, origin: 'x', appearance_sha256: 'nope' }] }), { filename: 'yura.json' });
            expect(JSON.stringify(bad.errors)).to.match(/origin/).and.to.match(/appearance_sha256/);
        });
    });

    describe('where a portrait is stored', () => {
        const r1 = { file: 'refs/images/yura/base.m1.png', sha256: H, source: 'generated', locked: true };
        const r2 = { file: 'refs/images/yura/beard.m1.png', sha256: 'b'.repeat(64), source: 'generated', locked: true };

        it('base → the first image_refs[] portrait (replaced or put first); null removes it', () => {
            const h = hero({ image_refs: [{ file: 'refs/images/yura/other.png', sha256: H, kind: 'other' }] });
            ir.setLookImageRef(h, 'base', r1);
            expect(h.image_refs.map((r) => r.kind)).to.deep.equal(['portrait', 'other']);
            ir.setLookImageRef(h, 'base', { ...r1, sha256: 'c'.repeat(64) });
            expect(h.image_refs).to.have.length(2);
            expect(ir.getLookImageRef(h, 'base').sha256).to.equal('c'.repeat(64));
            ir.setLookImageRef(h, 'base', null);
            expect(h.image_refs.map((r) => r.kind)).to.deep.equal(['other']);
            const lone = hero();
            ir.setLookImageRef(lone, 'base', r1);
            ir.setLookImageRef(lone, 'base', null);
            expect(lone).to.not.have.property('image_refs');
        });

        it('a look → look.image_ref; unknown look and a foreign file are refused', () => {
            const h = hero();
            ir.setLookImageRef(h, 'beard', r2);
            expect(h.looks[0].image_ref).to.include({ file: r2.file, kind: 'portrait' });
            expect(() => ir.setLookImageRef(h, 'nope', r2)).to.throw().with.property('code', 'look_not_found');
            expect(() => ir.setLookImageRef(h, 'beard', { ...r2, file: 'refs/images/anna/x.png' })).to.throw().with.property('code', 'bad_reference');
            ir.setLookImageRef(h, 'beard', null);
            expect(h.looks[0].image_ref).to.equal(null);
        });

        it('resolveLookImageRef: own portrait, the base one for a clothes-only look (Р10), none for a new face', () => {
            const h = hero();
            expect(ir.resolveLookImageRef(h, 'coat')).to.equal(null);
            ir.setLookImageRef(h, 'base', r1);
            expect(ir.resolveLookImageRef(h, 'coat')).to.deep.include({ ref_look: 'base' });
            expect(ir.resolveLookImageRef(h, 'beard')).to.equal(null);
            ir.setLookImageRef(h, 'beard', r2);
            expect(ir.resolveLookImageRef(h, 'beard').ref.file).to.equal(r2.file);
        });
    });

    describe('state on reading: ok | missing | mismatch | outdated', () => {
        let dir;
        beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'irefs-')); });
        afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

        const put = (name, bytes) => {
            const p = path.join(dir, 'refs', 'images', 'yura');
            fs.mkdirSync(p, { recursive: true });
            fs.writeFileSync(path.join(p, name), bytes);
            return { file: `refs/images/yura/${name}`, sha256: sha(bytes) };
        };

        it('ok / mismatch / missing; a symlink is missing; a foreign hero dir is missing', () => {
            const ref = put('base.m1.png', Buffer.from('png-1'));
            expect(ir.imageRefState(dir, ref, 'yura')).to.equal('ok');
            expect(ir.imageRefState(dir, { ...ref, sha256: H }, 'yura')).to.equal('mismatch');
            expect(ir.imageRefState(dir, { ...ref, file: 'refs/images/yura/none.png' }, 'yura')).to.equal('missing');
            expect(ir.imageRefState(null, ref, 'yura')).to.equal('missing');
            expect(ir.imageRefState(dir, ref, 'anna')).to.equal('missing');
            fs.symlinkSync(path.join(dir, 'refs/images/yura/base.m1.png'), path.join(dir, 'refs/images/yura/link.png'));
            expect(ir.imageRefState(dir, { ...ref, file: 'refs/images/yura/link.png' }, 'yura')).to.equal('missing');
        });

        it('outdated: the appearance changed since the portrait was drawn; uploads never; file problems win', () => {
            const ref = { ...put('base.m1.png', Buffer.from('png-2')), appearance_sha256: ir.appearanceSha256('Slim man') };
            expect(ir.imageRefState(dir, ref, 'yura', { appearance: 'Slim man.' })).to.equal('ok');
            expect(ir.imageRefState(dir, ref, 'yura', { appearance: 'Stout man' })).to.equal('outdated');
            expect(ir.imageRefState(dir, ref, 'yura')).to.equal('ok', 'no appearance given → not checked');
            const upload = put('base.up1.png', Buffer.from('png-3'));
            expect(ir.imageRefState(dir, upload, 'yura', { appearance: 'anything' })).to.equal('ok');
            expect(ir.imageRefState(dir, { ...ref, sha256: H }, 'yura', { appearance: 'Stout man' })).to.equal('mismatch');
        });

        it('resolveImageRefFile refuses traversal, absolute, backslash, NUL', () => {
            for (const file of ['../x.png', '/etc/passwd', 'refs\\images\\yura\\a.png', 'refs/images/yura/a\0.png',
                'refs/images/../images/yura/a.png', 'refs/images/yura/../anna/a.png', 'refs/images/Yura/a.png']) {
                expect(() => ir.resolveImageRefFile(dir, { file }, 'yura'), file).to.throw().with.property('code', 'bad_reference');
            }
            expect(ir.resolveImageRefFile(dir, { file: 'refs/images/yura/base.auto-1-1.png' }, 'yura'))
                .to.equal(path.join(dir, 'refs/images/yura/base.auto-1-1.png'));
        });
    });

    describe('look reference A (0.13.0, §3.5)', () => {
        let dir;
        const write = (name, data) => { fs.writeFileSync(path.join(dir, 'refs/images/yura', name), data); return sha(data); };
        beforeEach(() => {
            dir = fs.mkdtempSync(path.join(os.tmpdir(), 'outfit-'));
            fs.mkdirSync(path.join(dir, 'refs/images/yura'), { recursive: true });
        });
        afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
        const withRefs = () => {
            const h = hero();
            const p = write('base.p.png', 'portrait');
            ir.setLookImageRef(h, 'base', { file: 'refs/images/yura/base.p.png', sha256: p, source: 'generated', appearance_sha256: ir.appearanceSha256(h.passport.appearance) });
            const a = write('coat.a.png', 'A'); const w = write('coat.a.waist.png', 'W');
            ir.setOutfitRef(h, 'coat', {
                file: 'refs/images/yura/coat.a.png', sha256: a, source: 'generated', outfit_sha256: ir.outfitOf(h, 'coat').outfit_sha256,
                portrait_sha256: p, waist: { file: 'refs/images/yura/coat.a.waist.png', sha256: w, extra: 1 },
            });
            return h;
        };

        it('outfitOf: clothes of the look, inherited clothes and appearance; every look has its own hash', () => {
            const h = hero();
            expect(ir.outfitOf(h, 'base')).to.include({ clothes: 'grey shirt', appearance: 'Slim adult man with a narrow face' });
            expect(ir.outfitOf(h, 'coat')).to.include({ clothes: 'long dark coat', appearance: 'Slim adult man with a narrow face' });
            expect(ir.outfitOf(h, 'beard').clothes).to.equal('grey shirt');
            expect(new Set(['base', 'coat', 'beard'].map((l) => ir.outfitOf(h, l).outfit_sha256)).size).to.equal(3);
            expect(ir.outfitOf(h, 'nope')).to.equal(null);
            expect(ir.outfitOf({ id: 'x' }, 'base')).to.equal(null);
        });

        it('stored in outfit_refs[look] as full_body with waist; valid for the validator; null removes it', () => {
            const h = withRefs();
            const ref = ir.getOutfitRef(h, 'coat');
            expect(ref.kind).to.equal('full_body');
            expect(ref.waist).to.have.all.keys('file', 'sha256');
            expect(ir.getOutfitRef(h, 'base')).to.equal(null);
            expect(ir.getOutfitRef(h, 'constructor')).to.equal(null);
            const v = validateCharacter(h);
            expect(v.errors).to.deep.equal([]);
            expect(v.warnings).to.deep.equal([]);
            expect(() => ir.setOutfitRef(h, 'nope', ref)).to.throw().with.property('code', 'look_not_found');
            expect(() => ir.setOutfitRef(h, 'coat', { ...ref, waist: { file: 'refs/images/anna/x.png', sha256: H } })).to.throw().with.property('code', 'bad_reference');
            ir.setOutfitRef(h, 'coat', null);
            expect(h).to.not.have.property('outfit_refs');
        });

        it('stale after an edit of clothes or appearance, after another portrait, without a portrait; usable only when fresh', () => {
            const h = withRefs();
            expect(ir.outfitRefFreshness(dir, h, 'coat')).to.deep.equal({ state: 'fresh', warning: null, reasons: [] });
            expect(ir.usableOutfitRef(dir, h, 'coat')).to.equal(h.outfit_refs.coat);
            expect(ir.outfitRefState(dir, h, 'coat')).to.equal('ok');
            const clothes = withRefs(); clothes.looks[1].fields.clothes = 'red coat';
            expect(ir.outfitRefFreshness(dir, clothes, 'coat').reasons).to.deep.equal(['outfit_changed']);
            expect(ir.usableOutfitRef(dir, clothes, 'coat')).to.equal(null);
            expect(ir.outfitRefState(dir, clothes, 'coat')).to.equal('outdated');
            const other = withRefs(); other.image_refs[0].sha256 = H;
            expect(ir.outfitRefFreshness(dir, other, 'coat').reasons).to.deep.equal(['portrait_changed']);
            const none = withRefs(); delete none.image_refs;
            expect(ir.outfitRefFreshness(dir, none, 'coat').state).to.equal('stale');
            const face = withRefs(); face.passport.appearance = 'Other man';
            expect(ir.outfitRefFreshness(dir, face, 'coat').reasons).to.deep.equal(['outfit_changed', 'portrait_changed']);
            fs.writeFileSync(path.join(dir, 'refs/images/yura/coat.a.png'), 'changed');
            expect(ir.outfitRefState(dir, h, 'coat')).to.equal('mismatch');
        });

        it('a portrait without appearance_sha256: the appearance comes from the old and the new prompt', () => {
            const h = hero();
            for (const suffix of [ir.PORTRAIT_SUFFIX, ...ir.OLD_PORTRAIT_SUFFIXES]) {
                const s1 = write('base.old.png', suffix);
                fs.writeFileSync(path.join(dir, 'refs/images/yura/base.old.json'), JSON.stringify({ prompt: `Slim adult man with a narrow face, ${suffix}` }));
                const ref = { file: 'refs/images/yura/base.old.png', sha256: s1, source: 'generated' };
                expect(ir.imageRefFreshness(dir, ref, 'yura', h.passport.appearance).state).to.equal('fresh');
                expect(ir.imageRefFreshness(dir, ref, 'yura', 'Other man').state).to.equal('stale');
            }
            expect(ir.OLD_PORTRAIT_SUFFIXES).to.have.length(1);
        });
    });
});
