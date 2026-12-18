// VBook 5 §6.5 (18.12.2026): the text of a page laid over its background.
// Meant to run in the backend Docker image too (sharp / Pango / fontconfig of
// the image): docker run … node node_modules/.bin/mocha --no-config tests/page-text-render.test.js
'use strict';

const { expect } = require('chai');
const fs = require('fs');
const path = require('path');
const sharp = require('sharp');
const pages = require('@animastor/vbook-runtime/pages');
const render = require('../src/image/page-text-render');

const W = 768;
const H = 1024;
const flat = (r, g, b) => sharp({ create: { width: W, height: H, channels: 3, background: { r, g, b } } }).png().toBuffer();
/** A busy background: 16 px stripes of black and white (deterministic). */
async function busy() {
    const buf = Buffer.alloc(W * H * 3);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
        const v = ((Math.floor(x / 16) + Math.floor(y / 16)) % 2) ? 230 : 25;
        buf.fill(v, (y * W + x) * 3, (y * W + x) * 3 + 3);
    }
    return sharp(buf, { raw: { width: W, height: H, channels: 3 } }).png().toBuffer();
}
const page = (o = {}) => ({ ...pages.makePage({ kind: 'chapter_title', text: 'Глава первая\nЗемля', audioText: 'x' }), ...o });

/** Mean luminance of a box of a PNG. */
async function meanOf(png, b) {
    const cut = await sharp(png).removeAlpha().extract({ left: b.x, top: b.y, width: b.width, height: b.height }).greyscale().png().toBuffer();
    const st = await sharp(cut).stats();
    return st.channels[0].mean;
}

// ── the code points a TTF maps (cmap formats 4 and 12) ─────────────────
function cmapOf(file) {
    const b = fs.readFileSync(file);
    const n = b.readUInt16BE(4);
    let cmap = -1;
    for (let i = 0; i < n; i++) if (b.toString('latin1', 12 + i * 16, 16 + i * 16) === 'cmap') cmap = b.readUInt32BE(12 + i * 16 + 8);
    const have = new Set();
    const tables = b.readUInt16BE(cmap + 2);
    for (let i = 0; i < tables; i++) {
        const off = cmap + b.readUInt32BE(cmap + 4 + i * 8 + 4);
        const fmt = b.readUInt16BE(off);
        if (fmt === 4) {
            const segX2 = b.readUInt16BE(off + 6);
            const ends = off + 14; const starts = ends + segX2 + 2;
            for (let s = 0; s < segX2 / 2; s++) {
                const end = b.readUInt16BE(ends + s * 2); const start = b.readUInt16BE(starts + s * 2);
                for (let c = start; c <= end && c !== 0xffff; c++) have.add(c);
            }
        } else if (fmt === 12) {
            const groups = b.readUInt32BE(off + 12);
            for (let g = 0; g < groups; g++) {
                const s = b.readUInt32BE(off + 16 + g * 12); const e = b.readUInt32BE(off + 20 + g * 12);
                for (let c = s; c <= e && c < 0x30000; c++) have.add(c);
            }
        }
    }
    return have;
}

describe('page text render (§6.5)', function () {
    this.timeout(60000);

    describe('the font set', () => {
        const { fonts } = render.loadFonts();
        it('ids are the runtime TEXT_FONTS; every face file and OFL.txt are there', () => {
            expect(Object.keys(fonts).sort()).to.deep.equal([...pages.TEXT_FONTS].sort());
            for (const [id, f] of Object.entries(fonts)) {
                expect(fs.existsSync(path.join(render.FONTS_DIR, id, 'OFL.txt')), `${id} OFL.txt`).to.equal(true);
                expect(fs.readFileSync(path.join(render.FONTS_DIR, id, 'OFL.txt'), 'utf8')).to.include('SIL OPEN FONT LICENSE Version 1.1');
                for (const face of Object.values(f.faces)) expect(fs.existsSync(path.join(render.FONTS_DIR, id, face)), `${id}/${face}`).to.equal(true);
            }
        });
        it('every face covers the Russian alphabet, Ё/ё, «» — – № … „ “', () => {
            const need = [];
            for (let c = 0x410; c <= 0x44f; c++) need.push(c);
            need.push(0x401, 0x451, 0xab, 0xbb, 0x2014, 0x2013, 0x2116, 0x2026, 0x201e, 0x201c);
            for (const [id, f] of Object.entries(fonts)) for (const face of new Set(Object.values(f.faces))) {
                const have = cmapOf(path.join(render.FONTS_DIR, id, face));
                const miss = need.filter((c) => !have.has(c)).map((c) => c.toString(16));
                expect(miss, `${id}/${face}`).to.deep.equal([]);
            }
        });
        it('the faces of a layer: bold / italic files and descriptions; ruslan has one face', () => {
            expect(render.faceOf({ font: 'pt-serif', weight: 'bold', italic: true })).to.include({ desc: 'PT Serif Bold Italic' });
            expect(render.faceOf({ font: 'pt-serif', weight: 'bold', italic: true }).file).to.match(/PT_Serif-Web-BoldItalic\.ttf$/);
            expect(render.faceOf({ font: 'lora', weight: 'regular', italic: true }).file).to.match(/Lora-Italic\[wght\]\.ttf$/);
            expect(render.faceOf({ font: 'ruslan', weight: 'bold', italic: true }).desc).to.equal('Ruslan Display');
            expect(render.faceOf({ font: 'unknown', weight: 'regular', italic: false }).id).to.equal('pt-serif');
        });
        it('variable fonts: the Bold instance is heavier than Regular (fontfile + Pango)', async () => {
            for (const font of ['lora', 'cormorant-garamond', 'playfair', 'alegreya']) {
                const ink = async (weight) => {
                    const r = await render.compose(await flat(255, 255, 255), page({ text: 'Мастер и Маргарита', text_layer: { font, weight, size: 0.05, effect: 'none', color: '#000000' } }));
                    return meanOf(r.png, r.meta.text_boxes[0]);
                };
                expect(await ink('bold'), font).to.be.below(await ink('regular') - 3);
            }
        });
    });

    describe('compose', () => {
        it('deterministic: the same input gives the same bytes', async () => {
            const bg = await busy();
            const p = page({ kind: 'cover', text: '«Ёлка» и ёж\n\nМихаил Булгаков' });
            const a = await render.compose(bg, p);
            const b = await render.compose(bg, p);
            expect(a.png.equals(b.png)).to.equal(true);
        });
        it('Cyrillic, ё and «» are drawn (ink in the text box), size and format kept', async () => {
            const bg = await flat(255, 255, 255);
            const r = await render.compose(bg, page({ text: '«Ёжик» — ёлка' }));
            const meta = await sharp(r.png).metadata();
            expect([meta.width, meta.height, meta.format]).to.deep.equal([W, H, 'png']);
            expect(await meanOf(r.png, r.meta.text_boxes[0])).to.be.below(225);
        });
        it('colour by brightness: dark text on a light zone, light text on a dark one', async () => {
            const light = await render.compose(await flat(240, 236, 225), page());
            const dark = await render.compose(await flat(20, 24, 40), page());
            expect(light.meta.color).to.equal('#1c1814');
            expect(dark.meta.color).to.equal('#f8f3e9');
            expect(await meanOf(light.png, light.meta.text_boxes[0])).to.be.below(210);
            expect(await meanOf(dark.png, dark.meta.text_boxes[0])).to.be.above(55);
        });
        it('effect auto: a plate on a busy zone, a shadow on a calm one; a low-contrast colour gets a plate', async () => {
            expect((await render.compose(await busy(), page())).meta.effect).to.equal('plate');
            expect((await render.compose(await flat(30, 30, 30), page())).meta.effect).to.equal('shadow');
            expect((await render.compose(await flat(30, 30, 30), page({ text_layer: { color: '#333333' } }))).meta.effect).to.equal('plate');
        });
        it('a colourful pattern of one brightness is busy too → plate', async () => {
            const buf = Buffer.alloc(W * H * 3);
            for (let i = 0; i < W * H; i++) { const red = Math.floor(i % W / 24) % 2 === 0; buf[i * 3] = red ? 200 : 40; buf[i * 3 + 1] = red ? 60 : 130; buf[i * 3 + 2] = 60; }
            const bg = await sharp(buf, { raw: { width: W, height: H, channels: 3 } }).png().toBuffer();
            expect((await render.compose(bg, page())).meta.effect).to.equal('plate');
        });
        it('the shadow is soft: no pixel of the shadow outside the blurred glyphs (calm dark zone)', async () => {
            const bg = await flat(30, 30, 30);
            const r = await render.compose(bg, page({ text: 'Глава' }));
            expect(r.meta.effect).to.equal('shadow');
            // a row just under the text box: only the blurred shadow — darker or equal, never a band brighter than the zone
            const t = r.meta.text_boxes[0];
            const row = await sharp(r.png).removeAlpha().extract({ left: t.x, top: Math.min(H - 1, t.y + t.height + 6), width: t.width, height: 1 }).greyscale().raw().toBuffer();
            expect(Math.max(...row)).to.be.at.most(31);
        });
        it('the plate covers the text and is light under dark text', async () => {
            const r = await render.compose(await busy(), page({ text_layer: { color: '#000000' } }));
            const pl = r.meta.plate;
            for (const t of r.meta.text_boxes) {
                expect(t.x).to.be.at.least(pl.x); expect(t.y).to.be.at.least(pl.y);
                expect(t.x + t.width).to.be.at.most(pl.x + pl.width); expect(t.y + t.height).to.be.at.most(pl.y + pl.height);
            }
            // the left edge of the plate, half-way down (the corners are rounded; the text starts after the padding)
            const corner = { x: pl.x + 2, y: pl.y + Math.round(pl.height / 2) - 4, width: 6, height: 8 };
            expect(await meanOf(r.png, corner)).to.be.above(150);
        });
        it('auto size: a short title is capped, a long text fits the zone with word wrap', async () => {
            const bg = await flat(240, 236, 225);
            const short = await render.compose(bg, page({ text: 'Пролог' }));
            expect(short.meta.main_px).to.be.at.most(Math.ceil(0.07 * H) + 1);
            const long = 'Не всё то золото, что блестит, и не всякий тот друг, кто улыбается тебе в глаза, а за спиной точит нож. Пословица';
            const r = await render.compose(bg, page({ kind: 'epigraph', text: long, text_layer: pages.defaultTextLayer('epigraph') }));
            expect(r.meta.overflow).to.equal(false);
            expect(r.meta.text_boxes[0].height).to.be.above(r.meta.main_px * 2); // more than one line
            for (const t of r.meta.text_boxes) {
                expect(t.y).to.be.at.least(r.meta.box.top);
                expect(t.y + t.height).to.be.at.most(r.meta.box.top + r.meta.box.height);
                expect(t.x + t.width).to.be.at.most(r.meta.box.left + r.meta.box.width);
            }
        });
        it('cover: the author is smaller than the title; zone top places the text in the upper third', async () => {
            const r = await render.compose(await flat(240, 236, 225), page({ kind: 'cover', text: 'Мастер и Маргарита\n\nМихаил Булгаков', text_layer: pages.defaultTextLayer('cover') }));
            expect(r.meta.text_boxes).to.have.lengthOf(2);
            expect(r.meta.text_boxes[1].y).to.be.above(r.meta.text_boxes[0].y);
            for (const t of r.meta.text_boxes) expect(t.y + t.height).to.be.at.most(Math.round(0.36 * H));
        });
        it('size by hand: the main size is the share of the height', async () => {
            const r = await render.compose(await flat(240, 236, 225), page({ text: 'Глава', text_layer: { size: 0.05 } }));
            expect(r.meta.main_px).to.equal(Math.round(0.05 * H));
        });
        it('align right: the block ends at the right edge of the zone', async () => {
            const r = await render.compose(await flat(240, 236, 225), page({ text: 'Эпиграф', text_layer: { align: 'right' } }));
            const t = r.meta.text_boxes[0];
            expect(t.x + t.width).to.equal(r.meta.box.left + r.meta.box.width);
        });
        it('an empty text gives the background back', async () => {
            const bg = await flat(10, 20, 30);
            const r = await render.compose(bg, page({ text: '   ' }));
            const a = await sharp(r.png).raw().toBuffer();
            const b = await sharp(bg).raw().toBuffer();
            expect(a.equals(b)).to.equal(true);
        });
    });

    describe('renderKey', () => {
        it('changes with the text, the layer and the kind — not with the audio or the prompt', () => {
            const p = page();
            const k = render.renderKey(p);
            expect(render.renderKey({ ...p, text: 'Другое' })).to.not.equal(k);
            expect(render.renderKey({ ...p, text_layer: { ...p.text_layer, font: 'lora' } })).to.not.equal(k);
            expect(render.renderKey({ ...p, kind: 'cover' })).to.not.equal(k);
            expect(render.renderKey({ ...p, audio: { voice: 'narrator', text: 'x' }, image: { prompt: 'y' } })).to.equal(k);
            // the normalised layer: an absent field = its default
            expect(render.renderKey({ ...p, text_layer: {} })).to.equal(k);
        });
    });
});
