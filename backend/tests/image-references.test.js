'use strict';

// IMAGE_REFERENCES.md stage 1 — portrait references of hero looks.
// Part 1 (no PG / no GPU): verdict policy 1, PNG tEXt, paths and "..", series
// planning and the daily limit (fake db), pin / unpin / locked / auto-reset,
// upload without a face check, episodic heroes, the portrait workflow + connector.
// Part 2 (PG of the test stack + a fake image worker over HTTP): the routes of
// IMAGE_REFERENCES §6.4 and the image_refs[] index routes of web / Android, the
// manual series through the core (m-<s>-1 → m-<s>-2 only when not approved).

const { expect } = require('chai');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const http = require('http');
const express = require('express');

const ir = require('../src/image/image-references');
const port = require('@animastor/vbook-runtime/image-refs.cjs');
const { clearBuildDirKeepingVoices } = require('../src/utils/build-dir');

const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

// ── PNG fixtures (8-bit RGB, filter 0) + the node's tEXt ────────────────
const CRC_T = (() => { const t = []; for (let n = 0; n < 256; n += 1) { let c = n; for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1); t[n] = c >>> 0; } return t; })();
const crc32 = (buf) => { let c = 0xffffffff; for (const b of buf) c = CRC_T[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
function chunk(type, data) {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
    return Buffer.concat([len, td, crc]);
}
function picture(seed = 1, w = 96, h = 128, meta = null) {
    let s = seed >>> 0;
    const rnd = () => { s = (s * 1664525 + 1013904223) >>> 0; return s >>> 24; };
    const raw = Buffer.alloc((w * 3 + 1) * h);
    for (let y = 0; y < h; y += 1) for (let x = 0; x < w; x += 1) { const o = y * (w * 3 + 1) + 1 + x * 3; raw[o] = rnd(); raw[o + 1] = rnd(); raw[o + 2] = rnd(); }
    const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
    const text = meta ? [chunk('tEXt', Buffer.concat([Buffer.from('animastor\0', 'latin1'), Buffer.from(JSON.stringify(meta), 'latin1')]))] : [];
    return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), ...text, chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
/** the node's JSON (animastor.image_ref.v2) with one face of `share` (or `faces` given) */
function nodeMeta(share, extra = {}) {
    const faces = share === null ? [] : [{ score: 0.93, share }];
    return {
        schema: 'animastor.image_ref.v2', node_version: '0.2.0', width: 96, height: 128, warnings: [],
        check: { policy_version: 1, detector: 'yunet-2023mar', faces, face_count: faces.length, face_share: share || 0, luma: { mean: 120, std: 40 }, error: null, timings: { detect_s: 0.01 }, ...extra },
        suggested: { verdict: share >= 0.3 ? 'approved' : 'review' },
    };
}
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), crypto.randomBytes(200)]);

function heroFile(extra = {}) {
    return {
        schema: 'animastor.character/1', id: 'yura', name: 'Юра',
        passport: { appearance: 'Slim adult man with a narrow face, short dark hair.', clothes: 'grey shirt' },
        looks: [
            { id: 'beard', label: 'С бородой', fields: { appearance: 'Slim adult man with a narrow face and a short beard' } },
            { id: 'coat', label: 'В пальто', fields: { clothes: 'long dark coat' } },
        ],
        ...extra,
    };
}
function bookOf(buildId, heroes) {
    return { manifest: { book_id: buildId.replace(/^bld-/, ''), build_id: buildId }, book: { language: 'ru' }, heroes, chapters: [] };
}

/** a fake db for seriesState: rows of gen_jobs */
const fakeDb = (rows) => ({ query: async () => ({ rows }) });
const jobRow = (unit, status, appearanceSha, ageMs = 0) => ({ unit_key: unit, status, created_at: new Date(Date.now() - ageMs), series: { appearance_sha256: appearanceSha } });

let wfLoaded = false;
function provider() {
    if (!wfLoaded) {
        const wf = require('animastor-comfyui-workflow-connector').workflowLoader;
        wf.configure({ workflowsDir: path.join(__dirname, '../ai/workflows'), connectorsDir: path.join(__dirname, '../ai/connectors') });
        wf.loadWorkflows();
        wfLoaded = true;
    }
    return require('@animastor/generation').comfyuiProvider;
}

describe('image references — verdict (policy 1, the twin of facecheck.candidate_verdict)', () => {
    it('policy numbers are the node\'s: approved ≥ 30 %, review ≥ 20 %, counted ≥ 0.5 %, blank std ≤ 3 / mean ≤ 4', () => {
        expect(ir.VERDICT_POLICY_VERSION).to.equal(1);
        expect(ir.VERDICT_POLICY).to.deep.equal({ counted_share_min: 0.005, share_approved_min: 0.30, share_review_min: 0.20, blank_std_max: 3.0, black_mean_max: 4.0 });
    });

    const table = [
        ['one face 45 %', nodeMeta(0.45).check, 'approved', [], []],
        ['one face exactly 30 %', nodeMeta(0.30).check, 'approved', [], []],
        ['one face 25 %', nodeMeta(0.25).check, 'review', [], ['face_share_review']],
        ['one face 19 %', nodeMeta(0.19).check, 'retry_needed', ['face_too_small'], []],
        ['no face', nodeMeta(null).check, 'retry_needed', ['no_face'], []],
        ['two faces', { ...nodeMeta(0.4).check, faces: [{ share: 0.4 }, { share: 0.2 }], face_count: 2 }, 'retry_needed', ['multiple_faces'], []],
        ['a crowd face < 0.5 % is not counted', { ...nodeMeta(0.4).check, faces: [{ share: 0.4 }, { share: 0.004 }], face_count: 2 }, 'approved', [], []],
        ['blank (std ≤ 3)', { ...nodeMeta(0.4).check, luma: { mean: 128, std: 2 } }, 'retry_needed', ['blank'], []],
        ['black (mean ≤ 4)', { ...nodeMeta(0.4).check, luma: { mean: 3, std: 20 } }, 'retry_needed', ['blank'], []],
        ['detector error', { ...nodeMeta(0.4).check, error: 'cv2 failed' }, 'retry_needed', ['no_check'], []],
        ['no check at all', null, 'retry_needed', ['no_check'], []],
    ];
    for (const [name, check, verdict, problems, warnings] of table) {
        it(`${name} → ${verdict}${problems.length ? ` (${problems})` : ''}`, () => {
            const v = ir.imageCandidateVerdict(check);
            expect(v.verdict).to.equal(verdict);
            expect(v.problems).to.deep.equal(problems);
            expect(v.warnings).to.deep.equal(warnings);
            expect(v.policy_version).to.equal(1);
            if (verdict === 'retry_needed') expect(v.score).to.equal(0);
        });
    }

    it('score = 100 · share; verdictIsBetter: rank first, then score', () => {
        const a = ir.imageCandidateVerdict(nodeMeta(0.45).check);
        const b = ir.imageCandidateVerdict(nodeMeta(0.33).check);
        const r = ir.imageCandidateVerdict(nodeMeta(0.27).check);
        const x = ir.imageCandidateVerdict(nodeMeta(null).check);
        expect(a.score).to.equal(45);
        expect(ir.verdictIsBetter(a, b)).to.equal(true);
        expect(ir.verdictIsBetter(b, a)).to.equal(false);
        expect(ir.verdictIsBetter(b, r)).to.equal(true);       // approved 33 % beats review 27 %
        expect(ir.verdictIsBetter(r, x)).to.equal(true);
        expect(ir.verdictIsBetter(a, { ...a })).to.equal(false);  // a tie keeps the first
    });

    it('thresholds are parameters of the one function', () => {
        expect(ir.imageCandidateVerdict(nodeMeta(0.25).check, { share_approved_min: 0.24 }).verdict).to.equal('approved');
    });
});

describe('image references — PNG and the node\'s tEXt (animastor.image_ref.v2)', () => {
    it('readImageRefMeta reads tEXt "animastor"; canonicalPng drops text chunks and keeps the picture', () => {
        const meta = nodeMeta(0.41);
        const withText = picture(3, 96, 128, meta);
        const bare = picture(3, 96, 128);
        expect(ir.readImageRefMeta(withText)).to.deep.equal(meta);
        expect(ir.readImageRefMeta(bare)).to.equal(null);
        expect(ir.canonicalPng(withText).equals(bare)).to.equal(true);
        expect(ir.pngSize(withText)).to.deep.equal({ width: 96, height: 128 });
    });

    it('a broken PNG / bad JSON: canonicalPng 422 bad_png, meta null; sniffImage png / jpg / webp / other', () => {
        expect(() => ir.canonicalPng(Buffer.from('not a png'))).to.throw().with.property('code', 'bad_png');
        const p = picture(1);
        expect(() => ir.canonicalPng(p.subarray(0, p.length - 6))).to.throw().with.property('code', 'bad_png');
        const bad = Buffer.concat([p.subarray(0, 33), chunk('tEXt', Buffer.from('animastor\0{not json', 'latin1')), p.subarray(33)]);
        expect(ir.readImageRefMeta(bad)).to.equal(null);
        expect(ir.sniffImage(p)).to.equal('png');
        expect(ir.sniffImage(JPEG)).to.equal('jpg');
        expect(ir.sniffImage(Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBPVP8 ')]))).to.equal('webp');
        expect(ir.sniffImage(Buffer.from('GIF89a........'))).to.equal(null);
    });

    it('portrait prompt v2: the normalised appearance + the close-up suffix; never the clothes', () => {
        expect(ir.portraitPrompt('  Slim man,  narrow face. ')).to.equal(`Slim man, narrow face, ${ir.PORTRAIT_SUFFIX}`);
        expect(ir.portraitPrompt('')).to.equal('');
    });
});

describe('image references — paths, ids and ".."', () => {
    const out = path.join(os.tmpdir(), `iref-paths-${process.pid}`);
    const p = ir.createPaths(out);
    after(() => fs.rmSync(out, { recursive: true, force: true }));

    it('candidates live in build_<id>/refs/images/<hero>/<look>.<candidate>.<ext> (+ .json)', () => {
        expect(p.candidateFile('bld-x', 'yura', 'base', 'm-1-1')).to.equal(path.join(out, 'bld-x', 'refs', 'images', 'yura', 'base.m-1-1.png'));
        expect(p.candidateJson('bld-x', 'yura', 'beard', 'auto-2-2')).to.equal(path.join(out, 'bld-x', 'refs', 'images', 'yura', 'beard.auto-2-2.json'));
        expect(p.relative('yura', 'base.m-1-1.png')).to.equal('refs/images/yura/base.m-1-1.png');
        expect(ir.CANDIDATE_NAME_RE.test('base.uabc12345.jpg')).to.equal(true);
    });

    for (const [what, call] of [
        ['build id ".."', () => p.candidateFile('..', 'yura', 'base', 'm-1-1')],
        ['build id with "/"', () => p.candidateFile('a/../b', 'yura', 'base', 'm-1-1')],
        ['hero ".."', () => p.candidateFile('bld-x', '..', 'base', 'm-1-1')],
        ['hero "../anna"', () => p.candidateFile('bld-x', '../anna', 'base', 'm-1-1')],
        ['look "../base"', () => p.candidateFile('bld-x', 'yura', '../base', 'm-1-1')],
        ['look with a dot', () => p.candidateFile('bld-x', 'yura', 'base.x', 'm-1-1')],
        ['candidate ".."', () => p.candidateFile('bld-x', 'yura', 'base', '..')],
        ['candidate "../../x"', () => p.candidateFile('bld-x', 'yura', 'base', '../../x')],
        ['extension', () => p.candidateFile('bld-x', 'yura', 'base', 'm-1-1', 'svg')],
        ['served name "../yura.json"', () => p.servedFile('bld-x', 'yura', '../yura.json')],
        ['served name "base.m-1-1.json"', () => p.servedFile('bld-x', 'yura', 'base.m-1-1.json')],
        ['served name "..%2Fx.png"', () => p.servedFile('bld-x', 'yura', '..%2Fx.png')],
    ]) {
        it(`${what} is refused`, () => { expect(call).to.throw(ir.ImageReferenceError); });
    }

    it('a stored link becomes a file only inside this hero\'s folder (runtime port)', () => {
        const buildDir = path.join(out, 'bld-x');
        for (const file of ['refs/images/yura/../anna/base.m-1-1.png', '/etc/passwd', 'refs/images/anna/base.m-1-1.png', 'refs\\images\\yura\\a.png', '../x.png']) {
            expect(() => port.resolveImageRefFile(buildDir, { file, sha256: 'a'.repeat(64) }, 'yura'), file).to.throw();
        }
        const svc = ir.createImageReferences({ outputDir: out });
        const book = bookOf('bld-x', [heroFile()]);
        expect(() => svc.fileOfLink(book, 'yura', { file: 'refs/images/anna/base.m-1-1.png', sha256: 'a'.repeat(64) })).to.throw().with.property('status', 404);
    });

    it('«Очистить кэш» keeps refs/ (pinned portraits) as it keeps voices/', () => {
        const b = path.join(out, 'build_c');
        fs.mkdirSync(path.join(b, 'refs', 'images', 'yura'), { recursive: true });
        fs.writeFileSync(path.join(b, 'refs', 'images', 'yura', 'base.m-1-1.png'), 'p');
        fs.writeFileSync(path.join(b, 'scene.png'), 'x');
        expect(clearBuildDirKeepingVoices(b)).to.deep.equal({ removed: 1, kept: ['refs'] });
    });
});

// refs/ lives as long as the book (as voices/): «Очистить кэш» (cache-routes →
// removeBookArtifacts with preserve) and the cleanup service (cleanupBuild →
// clearBuildDirKeepingVoices) keep it; only the book deletion (backend.cjs →
// removeBookArtifacts with buildScoped and no preserve) removes it.
describe('image references — refs/ survives cache clear and cleanup, goes with the book', () => {
    const { removeBookArtifacts } = require('../src/services/book-artifacts.cjs');
    const { PRESERVED_ENTRIES } = require('../src/utils/build-dir');
    let root; let out; let books;
    const touch = (f) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, 'x'); };
    const ref = (b) => path.join(out, b, 'refs', 'images', 'yura', 'base.m-1-1.png');
    const refJson = (b) => path.join(out, b, 'refs', 'images', 'yura', 'base.m-1-1.json');
    const voice = (b) => path.join(out, b, 'voices', 'v1', 'ref.wav');
    function plant(b, owner = 'ba') {
        touch(ref(b)); touch(refJson(b)); touch(voice(b));
        touch(path.join(out, b, `${owner}_ch-1_sc-1.png`));
        touch(path.join(out, b, `${owner}_ch-1_sc-1.mp3`));
    }
    beforeEach(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'iref-life-'));
        out = path.join(root, 'output'); books = path.join(root, 'books');
        fs.mkdirSync(out); fs.mkdirSync(books);
        fs.writeFileSync(path.join(books, 'ba.json'), '{}');
        fs.writeFileSync(path.join(books, 'bb.json'), '{}');
    });
    afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

    it('PRESERVED_ENTRIES = voices + refs', () => {
        expect([...PRESERVED_ENTRIES].sort()).to.deep.equal(['refs', 'voices']);
    });

    it('cleanup service: cleanupBuild keeps refs/ and voices/, removes the generated files', () => {
        plant('build_ba');
        const svc = require('../src/services/cleanup-service.cjs')(null, { OUTPUT_DIR: out }, { log: () => {} });
        expect(svc.cleanupBuild('build_ba')).to.include({ ok: true, reason: 'success' });
        expect(fs.existsSync(ref('build_ba'))).to.equal(true);
        expect(fs.existsSync(refJson('build_ba'))).to.equal(true);
        expect(fs.existsSync(voice('build_ba'))).to.equal(true);
        expect(fs.readdirSync(path.join(out, 'build_ba')).sort()).to.deep.equal(['refs', 'voices']);
    });

    it('«Очистить кэш» (the options of cache-routes): own build dir — refs/ kept, generated files gone', () => {
        plant('build_ba');
        removeBookArtifacts({ outputDir: out, booksDir: books, bookId: 'ba', buildIds: ['build_ba'], buildScoped: PRESERVED_ENTRIES, preserve: PRESERVED_ENTRIES });
        expect(fs.existsSync(ref('build_ba'))).to.equal(true);
        expect(fs.existsSync(refJson('build_ba'))).to.equal(true);
        expect(fs.readdirSync(path.join(out, 'build_ba')).sort()).to.deep.equal(['refs', 'voices']);
    });

    it('«Очистить кэш»: build dir shared with another book — refs/ kept, the other book untouched', () => {
        plant('bld-shared');
        touch(path.join(out, 'bld-shared', 'bb_ch-1_sc-1.png'));
        removeBookArtifacts({ outputDir: out, booksDir: books, bookId: 'ba', buildIds: ['bld-shared'], buildScoped: PRESERVED_ENTRIES, preserve: PRESERVED_ENTRIES });
        expect(fs.existsSync(ref('bld-shared'))).to.equal(true);
        expect(fs.readdirSync(path.join(out, 'bld-shared')).sort()).to.deep.equal(['bb_ch-1_sc-1.png', 'refs', 'voices']);
    });

    it('book deletion (the options of backend.cjs: buildScoped, no preserve): refs/ goes with the book', () => {
        plant('build_ba');
        removeBookArtifacts({ outputDir: out, booksDir: books, bookId: 'ba', buildIds: ['build_ba'], buildScoped: PRESERVED_ENTRIES });
        expect(fs.existsSync(path.join(out, 'build_ba'))).to.equal(false);
    });

    it('wiring: cache-routes preserves PRESERVED_ENTRIES, the deletion port does not', () => {
        const cacheSrc = fs.readFileSync(path.join(__dirname, '../src/routes/book/cache-routes.cjs'), 'utf8');
        expect(cacheSrc).to.match(/removeBookArtifacts\(\{[\s\S]*?preserve:\s*PRESERVED_ENTRIES[\s\S]*?\}\)/);
        const cleanupSrc = fs.readFileSync(path.join(__dirname, '../src/services/cleanup-service.cjs'), 'utf8');
        expect(cleanupSrc).to.include('clearBuildDirKeepingVoices(buildPath)');
        expect(cleanupSrc).to.not.match(/rmSync\(buildPath/);
        const backendSrc = fs.readFileSync(path.join(__dirname, '../src/backend.cjs'), 'utf8');
        const m = backendSrc.match(/removeBookArtifacts: \(opts\) => require\('\.\/services\/book-artifacts\.cjs'\)\.removeBookArtifacts\(\{([\s\S]*?)\}\)/);
        expect(m, 'book deletion wiring in backend.cjs').to.not.equal(null);
        expect(m[1]).to.include('buildScoped');
        expect(m[1]).to.not.include('preserve');
    });
});

describe('image references — the service (content folder, no PG)', () => {
    let out; let svc; let book; let buildId;
    const hero = () => book.heroes[0];
    beforeEach(() => {
        out = fs.mkdtempSync(path.join(os.tmpdir(), 'iref-'));
        svc = ir.createImageReferences({ outputDir: out });
        buildId = `bld-iref${crypto.randomBytes(3).toString('hex')}`;
        book = bookOf(buildId, [heroFile()]);
    });
    afterEach(() => fs.rmSync(out, { recursive: true, force: true }));

    /** what the core does: plan → the worker's PNG at artifactPath → onCandidatePlaced */
    async function made(look, n, meta, rows = []) {
        const units = n === 1
            ? await svc.planUnits(book, 'b1', { character_id: 'yura', look }, provider(), { db: fakeDb(rows) })
            : await svc.planUnits(book, 'b1', { character_id: 'yura', look }, provider(), { afterRef: `yura.${look}`, afterUnit: `m-1-${n - 1}` });
        expect(units).to.have.length(1);
        const u = units[0];
        const job = { ...u, job_id: crypto.randomUUID(), book_id: 'b1' };
        const file = svc.paths.candidateFile(buildId, 'yura', look, u.unit_key);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, picture(n + 7, 96, 128, meta));
        return { u, meta: svc.onCandidatePlaced(job, file) };
    }

    it('lookInfo: base / own appearance; Р10 — a look with the base appearance uses the base portrait', () => {
        const b = svc.lookInfo(book, 'yura', 'base');
        expect(b).to.include({ look_id: 'base', ref_look: 'base', episodic: null });
        expect(b.appearance_sha256).to.equal(port.appearanceSha256(hero().passport.appearance));
        expect(b.prompt).to.equal(`Slim adult man with a narrow face, short dark hair, ${ir.PORTRAIT_SUFFIX}`);
        expect(b.prompt).to.not.include('shirt');
        expect(svc.lookInfo(book, 'yura', 'beard')).to.include({ ref_look: 'beard' });
        expect(svc.lookInfo(book, 'yura', 'coat')).to.include({ ref_look: 'base' });
        expect(() => svc.lookInfo(book, 'yura', 'hat')).to.throw().with.property('code', 'look_not_found');
    });

    it('(Р9) episodic: no hero file / no passport / empty appearance → 409 image_reference_episodic with the reason', async () => {
        const cases = [
            [bookOf(buildId, []), 'no_hero_file'],
            [bookOf(buildId, [{ schema: 'animastor.character/1', id: 'yura', name: 'Юра' }]), 'no_passport'],
            [bookOf(buildId, [heroFile({ passport: { appearance: '  . ', clothes: 'coat' } })]), 'appearance_empty'],
        ];
        for (const [b, reason] of cases) {
            const err = await svc.preflight(fakeDb([]), b, 'b1', 'yura', 'base').then(() => null, (e) => e);
            expect(err, reason).to.include({ code: 'image_reference_episodic', status: 409 });
            expect(err.details.reason).to.equal(reason);
        }
        const r10 = await svc.preflight(fakeDb([]), book, 'b1', 'yura', 'coat').then(() => null, (e) => e);
        expect(r10).to.include({ code: 'image_reference_uses_base', status: 409 });
    });

    it('a candidate: workflow img-qwen-image-portrait (prompt v2, 768×1024, seed < 2^48, file prefix), pending metadata', async () => {
        const [u] = await svc.planUnits(book, 'b1', { character_id: 'yura', look: 'beard' }, provider(), { db: fakeDb([]) });
        expect(u).to.include({ kind: 'image_reference', chapter_id: '_image_refs', scene_id: 'yura.beard', unit_key: 'm-1-1', build_id: buildId });
        const wf = JSON.parse(u.input.workflow_json);
        expect(wf['108'].inputs.text).to.equal(`Slim adult man with a narrow face and a short beard, ${ir.PORTRAIT_SUFFIX}`);
        expect(wf['109'].inputs.text).to.equal(ir.PORTRAIT_NEGATIVE);
        expect(wf['110'].inputs).to.include({ width: 768, height: 1024 });
        expect(wf['1012']).to.include({ class_type: 'SaveImageAnimastorReference' });
        expect(wf['1012'].inputs.filename_prefix).to.equal('image_refs/yura/beard.m-1-1');
        expect(wf['120'].inputs.seed).to.equal(u.input.seed);
        expect(u.input.seed).to.be.within(0, 2 ** 48 - 1);
        const src = port.appearanceSha256(heroFile().looks[0].fields.appearance);
        expect(u.input.series).to.deep.equal({ series: 1, n: 1, kind: 'portrait', appearance_sha256: src, source_sha256: src, origin: 'manual' });
        expect(svc.readCandidate(buildId, 'yura', 'beard', 'm-1-1')).to.include({ status: 'pending', source: 'generated', model: ir.PORTRAIT_MODEL });
    });

    it('acceptance: canonical PNG on disk (no tEXt), sha256 of the stored bytes, verdict from check, metadata JSON', async () => {
        const { meta } = await made('base', 1, nodeMeta(0.42));
        const file = svc.paths.candidateFile(buildId, 'yura', 'base', 'm-1-1');
        const bytes = fs.readFileSync(file);
        expect(ir.readImageRefMeta(bytes)).to.equal(null);
        expect(meta).to.include({ status: 'ready', verdict: 'approved', score: 42, sha256: sha(bytes), width: 96, height: 128, file: 'refs/images/yura/base.m-1-1.png', node_version: '0.2.0' });
        expect(meta.check.face_count).to.equal(1);
        const noMeta = await (async () => { svc.deleteCandidate(book, 'yura', 'base', 'm-1-1'); return made('base', 1, null); })();
        expect(noMeta.meta).to.include({ verdict: 'retry_needed' });
        expect(noMeta.meta.problems).to.deep.equal(['no_check']);
        expect(noMeta.meta.warnings).to.include('no_node_meta');
    });

    it('(Р14, решение 17.12) the series: always two candidates, also after an approved 1st; never a 3rd', async () => {
        await made('base', 1, nodeMeta(0.22));                     // review → the series goes on
        const { u } = await made('base', 2, nodeMeta(0.5));
        expect(u.unit_key).to.equal('m-1-2');
        expect(await svc.planUnits(book, 'b1', { character_id: 'yura', look: 'base' }, provider(), { afterRef: 'yura.base', afterUnit: 'm-1-2' })).to.deep.equal([]);
        svc.deleteCandidate(book, 'yura', 'base', 'm-1-2');
        svc.deleteCandidate(book, 'yura', 'base', 'm-1-1');
        await made('base', 1, nodeMeta(0.45));                     // approved → the 2nd all the same
        expect((await svc.planUnits(book, 'b1', { character_id: 'yura', look: 'base' }, provider(), { afterRef: 'yura.base', afterUnit: 'm-1-1' })).map((x) => x.unit_key)).to.deep.equal(['m-1-2']);
        // another look's stage is not this one
        expect(await svc.planUnits(book, 'b1', { character_id: 'yura', look: 'base' }, provider(), { afterRef: 'yura.beard', afterUnit: 'm-1-1' })).to.deep.equal([]);
    });

    it('a failed first candidate (the core stage after the final failure) → the 2nd is planned', async () => {
        await svc.planUnits(book, 'b1', { character_id: 'yura', look: 'base' }, provider(), { db: fakeDb([]) });
        svc.markCandidateFailed(buildId, 'yura', 'base', 'm-1-1', 'comfyui error', 'deterministic');
        expect(svc.readCandidate(buildId, 'yura', 'base', 'm-1-1')).to.include({ status: 'failed', error_class: 'deterministic' });
        const next = await svc.planUnits(book, 'b1', { character_id: 'yura', look: 'base' }, provider(), { afterRef: 'yura.base', afterUnit: 'm-1-1' });
        expect(next.map((x) => x.unit_key)).to.deep.equal(['m-1-2']);
    });

    it('(Р14) the limit: 2 series in 24 h per look and appearance; another appearance, older series or a reset do not count', async () => {
        const a = svc.lookInfo(book, 'yura', 'base').appearance_sha256;
        const two = [jobRow('m-1-1', 'done', a), jobRow('m-1-2', 'done', a), jobRow('m-2-1', 'failed', a)];
        const err = await svc.preflight(fakeDb(two), book, 'b1', 'yura', 'base').then(() => null, (e) => e);
        expect(err).to.include({ code: 'image_reference_series_exhausted', status: 409 });
        expect(err.details).to.include({ series_per_day: 2 });
        expect((await svc.preflight(fakeDb([jobRow('m-1-1', 'done', a), jobRow('m-2-1', 'done', 'b'.repeat(64))]), book, 'b1', 'yura', 'base')).new_series).to.equal(3);
        expect((await svc.preflight(fakeDb([jobRow('m-1-1', 'done', a, 25 * 3600e3), jobRow('m-2-1', 'done', a)]), book, 'b1', 'yura', 'base')).series_in_window).to.equal(1);
        // a live job → busy
        const busy = await svc.preflight(fakeDb([jobRow('m-3-1', 'running', a)]), book, 'b1', 'yura', 'base').then(() => null, (e) => e);
        expect(busy).to.include({ code: 'image_reference_pending' });
        // «Создать заново» starts the count over
        await new Promise((r) => setTimeout(r, 5));
        svc.resetSeries(book, 'yura', 'base');
        expect((await svc.preflight(fakeDb(two.map((r) => ({ ...r, created_at: new Date(Date.now() - 1000) }))), book, 'b1', 'yura', 'base')).series_in_window).to.equal(0);
    });

    it('pin: the candidate file itself, sha256, kind portrait, locked, appearance_sha256 (base → image_refs[0], look → look.image_ref)', async () => {
        await made('base', 1, nodeMeta(0.42));
        await made('beard', 1, nodeMeta(0.25));
        const h = hero();
        const r1 = svc.pinCandidate(book, h, 'base', 'm-1-1').reference;
        expect(r1).to.deep.include({ file: 'refs/images/yura/base.m-1-1.png', kind: 'portrait', source: 'generated', locked: true, model: ir.PORTRAIT_MODEL });
        expect(r1.appearance_sha256).to.equal(port.appearanceSha256(h.passport.appearance));
        expect(r1).to.not.have.property('origin');
        expect(h.image_refs[0]).to.deep.equal(r1);
        const r2 = svc.pinCandidate(book, h, 'beard', 'm-1-1').reference;    // review: pinned directly
        expect(h.looks[0].image_ref).to.deep.equal(r2);
        expect(svc.referenceOf(book, 'yura', 'beard')).to.include({ ref_look: 'beard', state: 'ok' });
        expect(svc.referenceOf(book, 'yura', 'coat')).to.include({ ref_look: 'base', state: 'ok' });   // Р10
        // §6.2: no own portrait for a look on the base appearance (upload and pin refused)
        expect(() => svc.storeUpload(book, 'yura', 'coat', JPEG)).to.throw().with.property('code', 'image_reference_uses_base');
        expect(svc.listCandidates(book, 'yura', 'base')[0].pinned).to.equal(true);
    });

    it('retry_needed is pinned only with override; a changed file / pending candidate is refused', async () => {
        await made('base', 1, nodeMeta(0.1));
        const h = hero();
        expect(() => svc.pinCandidate(book, h, 'base', 'm-1-1')).to.throw().with.property('code', 'candidate_not_verified');
        expect(svc.pinCandidate(book, h, 'base', 'm-1-1', { override: true }).override).to.equal(true);
        expect(svc.readCandidate(buildId, 'yura', 'base', 'm-1-1').verification_override).to.equal(true);
        await svc.planUnits(book, 'b1', { character_id: 'yura', look: 'beard' }, provider(), { db: fakeDb([]) });
        expect(() => svc.pinCandidate(book, h, 'beard', 'm-1-1')).to.throw().with.property('code', 'candidate_not_ready');
        await made('beard', 2, nodeMeta(0.5));
        fs.appendFileSync(svc.paths.candidateFile(buildId, 'yura', 'beard', 'm-1-2'), 'x');
        expect(() => svc.pinCandidate(book, h, 'beard', 'm-1-2')).to.throw().with.property('code', 'candidate_file_changed');
    });

    it('state: ok → outdated after an appearance edit → mismatch / missing; a pinned candidate cannot be deleted', async () => {
        await made('base', 1, nodeMeta(0.42));
        svc.pinCandidate(book, hero(), 'base', 'm-1-1');
        expect(() => svc.deleteCandidate(book, 'yura', 'base', 'm-1-1')).to.throw().with.property('code', 'reference_locked');
        const locked = await svc.preflight(fakeDb([]), book, 'b1', 'yura', 'base').then(() => null, (e) => e);
        expect(locked).to.include({ code: 'reference_locked', status: 409 });
        hero().passport.appearance = 'Stout old man with a grey beard';
        expect(svc.referenceOf(book, 'yura', 'base').state).to.equal('outdated');
        expect((await svc.preflight(fakeDb([]), book, 'b1', 'yura', 'base')).info.appearance).to.equal('Stout old man with a grey beard');
        const file = svc.paths.candidateFile(buildId, 'yura', 'base', 'm-1-1');
        fs.appendFileSync(file, 'x');
        expect(svc.referenceOf(book, 'yura', 'base').state).to.equal('mismatch');
        fs.unlinkSync(file);
        expect(svc.referenceOf(book, 'yura', 'base').state).to.equal('missing');
    });

    it('§7.1 staleness: an appearance edit → stale, not used by generation, the file stays; notes / name → fresh; base and look are independent; an old candidate pinned again stays stale', async () => {
        await made('base', 1, nodeMeta(0.42));
        await made('beard', 1, nodeMeta(0.42));
        svc.pinCandidate(book, hero(), 'base', 'm-1-1');
        svc.pinCandidate(book, hero(), 'beard', 'm-1-1');
        const of = (look) => svc.referenceOf(book, 'yura', look).freshness;
        const file = svc.paths.candidateFile(buildId, 'yura', 'base', 'm-1-1');
        expect(svc.usableReference(book, 'yura', 'base')).to.include({ ref_look: 'base', path: file });
        Object.assign(hero(), { name: 'Юрий', notes: 'другая заметка' });
        expect([of('base'), of('beard')]).to.deep.equal(['fresh', 'fresh']);

        hero().passport.appearance = 'Athletic man, short light-blond hair, blue eyes';
        expect([of('base'), of('beard'), of('coat')]).to.deep.equal(['stale', 'fresh', 'stale']);
        expect(svc.referenceOf(book, 'yura', 'base').warning).to.equal('reference_passport_changed');
        expect(svc.usableReference(book, 'yura', 'base')).to.equal(null);
        expect(svc.usableReference(book, 'yura', 'coat')).to.equal(null);
        expect(svc.usableReference(book, 'yura', 'beard')).to.include({ ref_look: 'beard' });
        // the old file is not deleted and stays among the candidates
        expect(fs.existsSync(file)).to.equal(true);
        expect(svc.listCandidates(book, 'yura', 'base').map((c) => c.candidate_id)).to.deep.equal(['m-1-1']);
        // a person pins the old candidate again → still stale
        port.setLookImageRef(hero(), 'base', null);
        svc.pinCandidate(book, hero(), 'base', 'm-1-1');
        expect([of('base'), svc.usableReference(book, 'yura', 'base')]).to.deep.equal(['stale', null]);
        // «Перегенерировать»: a manual series is allowed without unpinning; its portrait is fresh
        const [u] = await svc.planUnits(book, 'b1', { character_id: 'yura', look: 'base' }, provider(), { db: fakeDb([]) });
        expect(u.unit_key).to.equal('m-2-1');
        const out = svc.paths.candidateFile(buildId, 'yura', 'base', 'm-2-1');
        fs.writeFileSync(out, picture(30, 96, 128, nodeMeta(0.42)));
        svc.onCandidatePlaced({ ...u, job_id: crypto.randomUUID(), book_id: 'b1' }, out);
        svc.pinCandidate(book, hero(), 'base', 'm-2-1');
        expect(of('base')).to.equal('fresh');
        expect(svc.usableReference(book, 'yura', 'base').path).to.equal(out);
        // the edit of a look does not touch the base
        hero().looks[0].fields.appearance = 'A man with a long grey beard';
        expect([of('base'), of('beard')]).to.deep.equal(['fresh', 'stale']);
    });

    it('§7.1 an old pin without appearance_sha256: by the candidate metadata on disk; no text → fresh', async () => {
        await made('base', 1, nodeMeta(0.42));
        svc.pinCandidate(book, hero(), 'base', 'm-1-1');
        delete hero().image_refs[0].appearance_sha256;
        const json = svc.paths.candidateJson(buildId, 'yura', 'base', 'm-1-1');
        const meta = JSON.parse(fs.readFileSync(json, 'utf8'));
        delete meta.appearance_sha256;                                     // only the prompt text is left
        fs.writeFileSync(json, JSON.stringify(meta));
        expect(svc.referenceOf(book, 'yura', 'base').freshness).to.equal('fresh');
        hero().passport.appearance = 'Blond man';
        expect(svc.referenceOf(book, 'yura', 'base').freshness).to.equal('stale');
        fs.unlinkSync(json);
        expect(svc.referenceOf(book, 'yura', 'base').freshness).to.equal('fresh');
    });

    it('upload: a ready candidate u…, source uploaded, NOT checked (verdict review, warning uploaded_not_checked); never stale, a passport edit → a warning only (§7.1)', () => {
        const c = svc.storeUpload(book, 'yura', 'base', JPEG);
        expect(c).to.include({ status: 'ready', source: 'uploaded', verdict: 'review', check: null, sha256: sha(JPEG) });
        expect(c.candidate_id).to.match(ir.UPLOAD_KEY_RE);
        expect(c.file).to.equal(`refs/images/yura/base.${c.candidate_id}.jpg`);
        expect(c.warnings).to.deep.equal(['uploaded_not_checked']);
        const r = svc.pinCandidate(book, hero(), 'base', c.candidate_id).reference;
        expect(r).to.include({ source: 'uploaded', kind: 'portrait', locked: true });
        expect(r.appearance_sha256).to.equal(port.appearanceSha256(hero().passport.appearance));
        expect(svc.referenceOf(book, 'yura', 'base')).to.include({ state: 'ok', freshness: 'user_uploaded', warning: null });
        hero().passport.appearance = 'Blond man with blue eyes';
        expect(svc.referenceOf(book, 'yura', 'base')).to.include({ state: 'ok', freshness: 'user_uploaded', warning: 'reference_passport_changed' });
        expect(svc.usableReference(book, 'yura', 'base').reference.file).to.equal(c.file);
        expect(() => svc.storeUpload(book, 'yura', 'base', Buffer.from('GIF89a........'))).to.throw().with.property('status', 415);
        expect(() => svc.storeUpload(book, 'yura', 'base', Buffer.alloc(0))).to.throw().with.property('status', 400);
    });
});

describe('image references — the portrait workflow and its connector', () => {
    it('img-qwen-image-portrait = img-qwen-image with SaveImageAnimastorReference; conn-image-reference binds prompt / seed / size / prefix', () => {
        const wf = JSON.parse(fs.readFileSync(path.join(__dirname, '../ai/workflows/img-qwen-image-portrait.json'), 'utf8'));
        const base = JSON.parse(fs.readFileSync(path.join(__dirname, '../ai/workflows/img-qwen-image.json'), 'utf8'));
        expect(wf['1008']).to.equal(undefined);
        expect(wf['1012']).to.deep.include({ class_type: 'SaveImageAnimastorReference' });
        expect(wf['1012'].inputs).to.deep.include({ face_model: 'face_detection_yunet_2023mar.onnx', images: ['130', 0] });
        for (const id of ['10', '11', '12', '120', '1010', '1011']) expect(wf[id], id).to.deep.equal(base[id]);
        const conn = JSON.parse(fs.readFileSync(path.join(__dirname, '../ai/connectors/conn-image-reference.json'), 'utf8'));
        expect(conn).to.include({ workflow: 'img-qwen-image-portrait', type: 'image' });
        const p = provider();
        expect(p.getConnector('img-qwen-image-portrait')).to.be.an('object');
        for (const k of ['positivePrompt', 'negativePrompt', 'seed', 'width', 'height', 'outputFilenamePrefix']) {
            expect(p.applyValue(p.loadWorkflow('img-qwen-image-portrait'), 'img-qwen-image-portrait', k, k === 'seed' || k === 'width' || k === 'height' ? 512 : 'x'), k).to.equal(true);
        }
    });
});

// ── Part 2: routes + core (PG of the test stack) ────────────────────────
describe('image references — routes and the manual series over HTTP (orchestration v2, fake image worker)', function () {
    this.timeout(60000);
    const { query, getPool } = require('../src/storage/postgres/database');
    const { runMigrations } = require('../src/storage/postgres/schema');
    const config = require('../src/config/runtime-config');
    const gen = require('@animastor/orchestration').gen;
    const { createOrchV2Host } = require('../src/orchestration-v2');
    const { createV2Routes } = require('../src/orchestration-v2/routes');
    const { registerParamGuards } = require('../src/middleware/input-guard');
    const { createMockRedis } = require('./mocks/redis-mock');

    const HUB_KEY = 'test-hub-key-image-refs';
    const SECRET = 'image-refs-test-upload-secret-0123456789abcdef';
    const stamp = `iref${Date.now().toString(36)}`;
    let server; let base; let host; let redis;
    let userId; let otherUserId; let workspaceId; let workerId; let bookId; let buildId;
    let asUser;
    const books = new Map();
    const origFetch = global.fetch;
    const vbook = { loadBook: (id) => books.get(id) || null, collectScenes: () => [] };
    const layerConfig = { get: async () => ({ audio_enabled: true, image_enabled: true, video_enabled: true }), set: async () => ({}) };
    const heroStore = (id) => ({
        update: (heroId, mutate) => {
            const b = books.get(id);
            const i = b ? b.heroes.findIndex((x) => x.id === heroId) : -1;
            if (i < 0) return null;
            const next = mutate(JSON.parse(JSON.stringify(b.heroes[i])));
            b.heroes[i] = next;
            return next;
        },
    });

    async function wire() {
        const app = express();
        registerParamGuards(app);
        app.use(express.json());
        // the REAL session shape of @animastor/auth (core.js resolveSession): {userId, username, role}
        app.use((req, _res, next) => { if (asUser) req.user = { userId: asUser, username: `u-${stamp}`, role: 'user' }; next(); });
        const routes = createV2Routes({
            host, config: { GPU_HUB_API_KEY: HUB_KEY, shareFeaturesEnabled: () => false },
            workerRepo: require('../src/storage/postgres/repositories/worker-repo'),
            bookRepo: require('../src/storage/postgres/repositories/book-repo'),
            layerConfig, redis, book: vbook, sessionControl: { cancelSessions: async () => {} }, log: () => {},
        });
        routes.mountInternal(app);
        require('../src/orchestration-v2/image-ref-routes').mountImageRefRoutes(app, {
            host, editorModel: { read: (id) => books.get(id) || null, heroes: heroStore },
            bookRepo: require('../src/storage/postgres/repositories/book-repo'), getPool, log: () => {},
        });
        server.removeAllListeners('request');
        server.on('request', app);
    }

    const api = async (method, url, body, headers = {}) => {
        const isForm = body instanceof FormData;
        const r = await origFetch(`${base}${url}`, {
            method, headers: isForm ? headers : { 'content-type': 'application/json', ...headers },
            body: body === undefined ? undefined : (isForm ? body : JSON.stringify(body)),
        });
        const buf = Buffer.from(await r.arrayBuffer());
        let json = null; try { json = JSON.parse(buf.toString('utf8')); } catch (_) { /* binary */ }
        return { status: r.status, body: json, buf, type: r.headers.get('content-type') };
    };
    const H = () => `/api/v1/book/${bookId}/heroes/yura`;
    const form = (buf, fields = {}, name = 'p.png') => {
        const f = new FormData();
        f.append('file', new Blob([buf]), name);
        for (const [k, v] of Object.entries(fields)) f.append(k, v);
        return f;
    };
    // IMAGE_REFERENCES §8.1: a series needs a node with Edit-2511 — the fake worker reports the profile (worker 3.1.0)
    const claim = () => api('POST', '/internal/gen/claim', { worker_id: workerId, worker_type: 'image', profiles: ['image/qwen-image', 'image/qwen-image-edit'] }, { 'x-api-key': HUB_KEY });
    const put = async (task, buf) => {
        const r = await origFetch(task.upload_url, { method: 'PUT', headers: { authorization: `Bearer ${task.upload_token}`, 'content-type': 'image/png' }, body: buf });
        return { status: r.status, body: await r.json() };
    };
    const series = (look = 'base', action = `a-${crypto.randomBytes(3).toString('hex')}`) => api('POST', `${H()}/image-refs/candidates`, { look, client_action: { action_id: action } });
    const heroNow = () => books.get(bookId).heroes.find((h) => h.id === 'yura');

    before(async () => {
        await runMigrations();
        await gen.migrate(getPool());
        provider();
        userId = (await query(`INSERT INTO users (username, password_hash) VALUES ($1, 'x') RETURNING user_id`, [`u-${stamp}`])).rows[0].user_id;
        otherUserId = (await query(`INSERT INTO users (username, password_hash) VALUES ($1, 'x') RETURNING user_id`, [`o-${stamp}`])).rows[0].user_id;
        workspaceId = (await query(`INSERT INTO workspaces (name, type, owner_user_id) VALUES ($1, 'personal', $2) RETURNING id`, [`w-${stamp}`, userId])).rows[0].id;
        workerId = (await query(`INSERT INTO workers (workspace_id, name, worker_type, mode, token_hash, created_by, last_seen, capabilities)
                                 VALUES ($1, 'fake-image', 'image', 'private', $2, $3, floor(extract(epoch from now()))::bigint,
                                         '{"profiles_seen":["image/qwen-image","image/qwen-image-edit"]}'::jsonb) RETURNING worker_id`,
        [workspaceId, `th-${stamp}`, userId])).rows[0].worker_id;
        redis = createMockRedis();
        server = http.createServer();
        await new Promise((r) => server.listen(0, '127.0.0.1', r));
        base = `http://127.0.0.1:${server.address().port}`;
    });

    beforeEach(async () => {
        asUser = userId;
        bookId = `${stamp}-${crypto.randomBytes(3).toString('hex')}`;
        buildId = `bld-${bookId}`;
        books.set(bookId, { ...bookOf(buildId, [heroFile(), { schema: 'animastor.character/1', id: 'anna', name: 'Анна' }]), manifest: { book_id: bookId, build_id: buildId } });
        await query(`INSERT INTO books (book_id, title, workspace_id, user_id, orchestration) VALUES ($1, 't', $2, $3, 'v2')`, [bookId, workspaceId, userId]);
        await query(`UPDATE workers SET last_seen = floor(extract(epoch from now()))::bigint, current_job_id = NULL WHERE worker_id = $1`, [workerId]);
        host = createOrchV2Host({
            env: { ORCH_V2_ENABLED: '1', ORCH_V2_UPLOAD_SECRET: SECRET, ORCH_V2_PUBLIC_URL: base },
            hasFfmpeg: () => true, getPool, redis, layerConfig, book: vbook, outputDir: config.OUTPUT_DIR, heroStore,
            gpuDispatcher: require('../src/runtime/worker-lanes'), publishProgress: async () => {}, timers: false, log: () => {},
        });
        await host.start();
        await wire();
    });

    afterEach(async () => {
        await host.stop();
        await gen.purgeBook(getPool(), bookId);
        await query(`DELETE FROM books WHERE book_id = $1`, [bookId]);
        fs.rmSync(path.join(config.OUTPUT_DIR, buildId), { recursive: true, force: true });
    });

    after(async () => {
        global.fetch = origFetch;
        if (server) await new Promise((r) => server.close(r));
        if (workerId) await query(`DELETE FROM workers WHERE worker_id = $1`, [workerId]);
        if (workspaceId) await query(`DELETE FROM workspaces WHERE id = $1`, [workspaceId]);
        await query(`DELETE FROM users WHERE user_id = ANY($1)`, [[userId, otherUserId].filter(Boolean)]);
    });

    it('manual series: m-1-1 (review) → the core plans m-1-2 → approved; the list shows both; nothing is pinned by itself', async () => {
        const r = await series('base');
        expect(r.status, JSON.stringify(r.body)).to.equal(200);
        expect(r.body).to.include({ series: 1 });
        expect(r.body.summary).to.include({ jobs_created: 1 });
        // the command belongs to the signed-in user of the session (prod 12.12: 401 "no user for the command")
        expect((await query('SELECT user_id FROM gen_commands WHERE command_id = $1', [r.body.command_id])).rows[0].user_id).to.equal(userId);
        const t1 = (await claim()).body.task;
        expect(t1).to.include({ kind: 'image_reference', scene_id: 'yura.base', unit_key: 'm-1-1' });
        expect(t1.params['1012'].class_type).to.equal('SaveImageAnimastorReference');
        const up1 = await put(t1, picture(5, 96, 128, nodeMeta(0.24)));
        expect(up1.status, JSON.stringify(up1.body)).to.equal(200);
        expect(up1.body.stage_jobs_created).to.equal(1);
        const t2 = (await claim()).body.task;
        expect(t2).to.include({ unit_key: 'm-1-2' });
        expect((await put(t2, picture(6, 96, 128, nodeMeta(0.4)))).status).to.equal(200);
        expect((await claim()).body.task).to.equal(null);
        const l = await api('GET', `${H()}/image-refs/candidates?look=base`);
        expect(l.status).to.equal(200);
        expect(l.body.candidates.map((c) => [c.candidate_id, c.verdict])).to.deep.equal([['m-1-1', 'review'], ['m-1-2', 'approved']]);
        expect(l.body).to.include({ pending: false, reference: null, episodic: null, ref_look: 'base' });
        expect(l.body.series).to.deep.equal({ in_window: 1, per_day: 2 });
        expect(heroNow().image_refs).to.equal(undefined);
        const f = await api('GET', `${H()}/image-refs/file/base.m-1-2.png`);
        expect(f.status).to.equal(200);
        expect(f.type).to.match(/image\/png/);
        expect(sha(f.buf)).to.equal(l.body.candidates[1].sha256);
    });

    it('two candidates after an approved first one too; a repeated click joins; the second series; the third in 24 h → 409', async () => {
        const r = await series('base', 'same-click');
        expect((await series('base', 'same-click')).body).to.include({ existing: true, command_id: r.body.command_id });
        const busy = await series('base');
        expect(busy.status).to.equal(409);
        expect(busy.body.error).to.equal('image_reference_pending');
        const t = (await claim()).body.task;
        expect((await put(t, picture(5, 96, 128, nodeMeta(0.5)))).body.stage_jobs_created).to.equal(1);
        const second = (await claim()).body.task;
        expect(second.unit_key).to.equal('m-1-2');
        expect((await put(second, picture(6, 96, 128, nodeMeta(0.5)))).body.stage_jobs_created).to.equal(0);
        expect((await claim()).body.task).to.equal(null);
        const s2 = await series('base');
        expect(s2.status).to.equal(200);
        expect(s2.body.series).to.equal(2);
        const t2 = (await claim()).body.task;
        expect(t2.unit_key).to.equal('m-2-1');
        await put(t2, picture(7, 96, 128, nodeMeta(0.5)));
        await put((await claim()).body.task, picture(8, 96, 128, nodeMeta(0.5)));
        const s3 = await series('base');
        expect(s3.status).to.equal(409);
        expect(s3.body).to.include({ error: 'image_reference_series_exhausted', series_per_day: 2 });
        // «Создать заново» starts the count over
        expect((await api('POST', `${H()}/image-refs/auto-reset`, { look: 'base' })).body).to.include({ saved: true, unpinned: false });
        expect((await series('base')).status).to.equal(200);
    });

    it('409 with a clear reason: episodic hero (no passport), unknown hero, a look on the base appearance (Р10), no client_action', async () => {
        const ep = await api('POST', `/api/v1/book/${bookId}/heroes/anna/image-refs/candidates`, { look: 'base', client_action: { action_id: 'x' } });
        expect(ep.status).to.equal(409);
        expect(ep.body).to.include({ error: 'image_reference_episodic', reason: 'no_passport' });
        const none = await api('POST', `/api/v1/book/${bookId}/heroes/kolya/image-refs/candidates`, { look: 'base', client_action: { action_id: 'x' } });
        expect(none.status).to.equal(409);
        expect(none.body).to.include({ error: 'image_reference_episodic', reason: 'no_hero_file' });
        const r10 = await series('coat');
        expect(r10.status).to.equal(409);
        expect(r10.body).to.include({ error: 'image_reference_uses_base', ref_look: 'base' });
        expect((await api('POST', `${H()}/image-refs/candidates`, { look: 'base' })).body.error).to.equal('no_user_action');
        expect(await query(`SELECT 1 FROM gen_jobs WHERE book_id = $1`, [bookId]).then((x) => x.rowCount)).to.equal(0);
    });

    it('pin → locked (409 on a new series) → GET /looks/:lookId/image (Р10 for coat) → unpin → the candidate file stays', async () => {
        await series('base');
        const t = (await claim()).body.task;
        await put(t, picture(5, 96, 128, nodeMeta(0.5)));
        const pin = await api('POST', `${H()}/image-refs/reference`, { look: 'base', candidate_id: 'm-1-1' });
        expect(pin.status, JSON.stringify(pin.body)).to.equal(200);
        expect(pin.body.reference).to.include({ file: 'refs/images/yura/base.m-1-1.png', kind: 'portrait', locked: true });
        expect(heroNow().image_refs[0].sha256).to.equal(pin.body.reference.sha256);
        expect((await series('base')).body.error).to.equal('reference_locked');
        const del = await api('DELETE', `${H()}/image-refs/candidates/base.m-1-1.png`);
        expect(del.status).to.equal(409);
        expect(del.body.error).to.equal('reference_locked');
        for (const look of ['base', 'coat']) {
            const g = await api('GET', `${H()}/looks/${look}/image`);
            expect(g.status, look).to.equal(200);
            expect(sha(g.buf)).to.equal(pin.body.reference.sha256);
        }
        expect((await api('GET', `${H()}/looks/beard/image`)).status).to.equal(404);
        expect((await api('GET', `${H()}/image-refs/0/file`)).status).to.equal(200);
        const un = await api('DELETE', `${H()}/image-refs/reference?look=base`);
        expect(un.body).to.include({ saved: true, reference: null });
        expect(heroNow().image_refs).to.equal(undefined);
        expect(fs.existsSync(path.join(config.OUTPUT_DIR, buildId, 'refs/images/yura/base.m-1-1.png'))).to.equal(true);
        expect((await api('DELETE', `${H()}/image-refs/candidates/base.m-1-1.png`)).body).to.include({ deleted: true });
    });

    it('a retry_needed candidate: 409 candidate_not_verified {overridable}, pinned with override: true', async () => {
        await series('beard');
        const t = (await claim()).body.task;
        await put(t, picture(5, 96, 128, nodeMeta(null)));
        const t2 = (await claim()).body.task;
        await put(t2, picture(6, 96, 128, nodeMeta(0.1)));
        const l = (await api('GET', `${H()}/image-refs/candidates?look=beard`)).body;
        expect(l.candidates.map((c) => [c.verdict, c.problems[0], c.overridable])).to.deep.equal([['retry_needed', 'no_face', true], ['retry_needed', 'face_too_small', true]]);
        const no = await api('POST', `${H()}/image-refs/reference`, { look: 'beard', candidate_id: 'm-1-2' });
        expect(no.status).to.equal(409);
        expect(no.body).to.include({ error: 'candidate_not_verified', overridable: true });
        const yes = await api('POST', `${H()}/image-refs/reference`, { look: 'beard', candidate_id: 'm-1-2', override: true });
        expect(yes.body).to.include({ verification_override: true });
        expect(heroNow().looks[0].image_ref).to.include({ file: 'refs/images/yura/beard.m-1-2.png', locked: true });
    });

    it('auto-reset unpins a broken portrait (missing file) and the next series is allowed', async () => {
        const up = await api('POST', `${H()}/image-refs/candidates/upload`, form(picture(9), { look: 'base' }));
        expect(up.status, JSON.stringify(up.body)).to.equal(200);
        expect(up.body.candidate).to.include({ source: 'uploaded', verdict: 'review', status: 'ready' });
        await api('POST', `${H()}/image-refs/reference`, { look: 'base', candidate_id: up.body.candidate.candidate_id });
        fs.unlinkSync(path.join(config.OUTPUT_DIR, buildId, up.body.candidate.file));
        const l = (await api('GET', `${H()}/image-refs/candidates?look=base`)).body;
        expect(l).to.include({ reference_state: 'missing', reference_broken: true });
        const r = await api('POST', `${H()}/image-refs/auto-reset`, { look: 'base' });
        expect(r.body).to.include({ unpinned: true });
        expect(heroNow().image_refs).to.equal(undefined);
        expect((await series('base')).status).to.equal(200);
    });

    it('image_refs[] index routes (web HeroCard / Android HeroApi): POST portrait / other, PATCH kind / note / locked, DELETE, GET file', async () => {
        const p = await api('POST', `${H()}/image-refs`, form(picture(1), { kind: 'portrait' }));
        expect(p.status, JSON.stringify(p.body)).to.equal(200);
        expect(p.body).to.include({ index: 0 });
        expect(p.body.image_ref).to.include({ kind: 'portrait', source: 'uploaded', locked: true });
        const o = await api('POST', `${H()}/image-refs`, form(JPEG, { kind: 'other' }, 'x.jpg'));
        expect(o.body).to.include({ index: 1 });
        expect(o.body.image_ref.file).to.match(/^refs\/images\/yura\/ref-u[a-z0-9]+\.jpg$/);
        const g = await api('GET', `${H()}/image-refs/1/file`);
        expect(g.status).to.equal(200);
        expect(g.type).to.match(/image\/jpeg/);
        expect(g.buf.equals(JPEG)).to.equal(true);
        // «сделать портретом»: index 1 becomes THE base portrait, the former one → other
        const mk = await api('PATCH', `${H()}/image-refs/1`, { fields: { kind: 'portrait', note: 'фото' } });
        expect(mk.status, JSON.stringify(mk.body)).to.equal(200);
        expect(mk.body.image_refs.map((r) => r.kind)).to.deep.equal(['portrait', 'other']);
        expect(mk.body.image_refs[0]).to.include({ note: 'фото', file: o.body.image_ref.file });
        expect((await api('PATCH', `${H()}/image-refs/0`, { fields: { locked: false } })).body.image_refs[0].locked).to.equal(false);
        expect((await api('PATCH', `${H()}/image-refs/0`, { fields: { file: '../x' } })).status).to.equal(400);
        expect((await api('PATCH', `${H()}/image-refs/7`, { fields: { note: 'x' } })).status).to.equal(404);
        const d = await api('DELETE', `${H()}/image-refs/0`);
        expect(d.body.image_refs).to.have.length(1);
        expect(fs.existsSync(path.join(config.OUTPUT_DIR, buildId, o.body.image_ref.file))).to.equal(false);   // its own picture file goes
        expect((await api('POST', `${H()}/image-refs`, form(Buffer.from('GIF89a..........'), { kind: 'other' }))).status).to.equal(415);
    });

    it('"..", foreign ids and names: 400 / 404, never a file outside the hero folder', async () => {
        const anna = path.join(config.OUTPUT_DIR, buildId, 'refs', 'images', 'anna');
        fs.mkdirSync(anna, { recursive: true });
        fs.writeFileSync(path.join(anna, 'base.m-1-1.png'), picture(2));
        for (const url of [
            `${H()}/image-refs/file/..%2F..%2Fanna%2Fbase.m-1-1.png`,
            `${H()}/image-refs/file/..`,
            `${H()}/image-refs/file/base.m-1-1.json`,
            `/api/v1/book/${bookId}/heroes/..%2Fanna/image-refs/file/base.m-1-1.png`,
            `/api/v1/book/${bookId}/heroes/Yura/image-refs/candidates`,
            `${H()}/looks/..%2Fbase/image`,
            `${H()}/image-refs/candidates?look=..%2Fbase`,
            `${H()}/image-refs/-1/file`,
        ]) {
            const r = await api('GET', url);
            expect(r.status, url).to.be.oneOf([400, 404]);
            expect(r.type || '', url).to.not.match(/image\//);
        }
        expect((await api('DELETE', `${H()}/image-refs/candidates/..%2Fbase.m-1-1.png`)).status).to.equal(400);
        expect((await api('POST', `${H()}/image-refs/reference`, { look: 'base', candidate_id: '../anna/base.m-1-1' })).status).to.equal(400);
        // a link in the hero file into another hero's folder is not served
        heroNow().image_refs = [{ file: 'refs/images/anna/base.m-1-1.png', sha256: sha(picture(2)), kind: 'portrait' }];
        expect((await api('GET', `${H()}/image-refs/0/file`)).status).to.equal(404);
        expect((await api('GET', `${H()}/looks/base/image`)).status).to.equal(404);
        // another book id of the same shape: no such book
        expect((await api('GET', `/api/v1/book/${bookId}x/heroes/yura/image-refs/candidates`)).status).to.equal(404);
    });

    it('writes need a signed-in user (401 login_required); reads stay under the book guard', async () => {
        asUser = null;
        expect((await series('base')).status).to.equal(401);
        expect((await api('POST', `${H()}/image-refs/reference`, { look: 'base', candidate_id: 'm-1-1' })).body.code).to.equal('login_required');
        expect((await api('POST', `${H()}/image-refs`, form(picture(1), { kind: 'portrait' }))).status).to.equal(401);
        expect((await api('DELETE', `${H()}/image-refs/0`)).status).to.equal(401);
        expect((await api('GET', `${H()}/image-refs/candidates`)).status).to.equal(200);
    });

    it('a failed job → the candidate is failed in the list (error_class), the 2nd candidate is planned by the stage', async () => {
        await series('base');
        const t = (await claim()).body.task;
        const e = await origFetch(t.error_url, { method: 'POST', headers: { authorization: `Bearer ${t.upload_token}`, 'content-type': 'application/json' }, body: JSON.stringify({ error: 'bad workflow', error_class: 'deterministic' }) });
        expect(e.status).to.equal(200);
        const t2 = (await claim()).body.task;
        expect(t2).to.include({ unit_key: 'm-1-2' });
        const l = (await api('GET', `${H()}/image-refs/candidates?look=base`)).body;
        expect(l.candidates[0]).to.include({ candidate_id: 'm-1-1', status: 'failed', error_class: 'deterministic' });
        expect(l.pending).to.equal(true);
    });
});
