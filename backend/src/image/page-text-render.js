// ======================================================
// page-text-render — the text of a page laid over its background
// ======================================================
// animastor-docs architecture/VBOOK_FORMAT_V5.md §6.5 (owner 18.12.2026): the
// image model draws the background of a page (cover, part title, epigraph,
// chapter title) with an empty area; this module lays `page.text` over it as
// `page.text_layer` says (@animastor/vbook-runtime pages.normalizeTextLayer):
//
//   font / weight / italic — a face of the fixed OFL set (backend/assets/fonts,
//                            fonts.json; unmodified TTF, Pango through sharp);
//   size   — "auto": the largest size that fits the zone (Pango autofit), capped
//            per page kind; a number: the main font size as a share of the height;
//   zone   — top | center | bottom box of the page; align — left | center | right;
//   color  — "auto": dark text on a light zone, light text on a dark one;
//   effect — "auto": a plate under a busy zone (or a colour of low contrast), a
//            soft shadow otherwise; none | shadow | plate by hand.
//
// Blocks: the text is split by blank lines; the first block is the main one,
// the others are smaller (the cover: «Title\n\nAuthor» — the author at half size).
//
// Pure and deterministic: the same background, text and layer give the same
// PNG bytes (no time, no randomness; fonts are files, not the system set).
// Nothing is written here — page-composite.js caches the result on disk.

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const sharp = require('sharp');
const pages = require('@animastor/vbook-runtime/pages');

/** Bumped when the layout rules change: every cached composite is drawn again (no GPU). */
const RENDERER_VERSION = 'ptr-1';
const FONTS_DIR = path.join(__dirname, '..', '..', 'assets', 'fonts');
const BASE_PT = 12;                     // font size in the description; the size is set by dpi
const pxToDpi = (px) => (px * 72) / BASE_PT;
const dpiToPx = (dpi) => (dpi * BASE_PT) / 72;

// Zone boxes, shares of the page: [top, bottom]; the side margin is shared.
const ZONE_BOX = Object.freeze({ top: [0.06, 0.36], center: [0.30, 0.70], bottom: [0.64, 0.94] });
const SIDE_MARGIN = 0.09;
// Largest main font size per kind (share of the height) for size "auto"; the smallest for all.
const MAX_SIZE = Object.freeze({ cover: 0.095, part_title: 0.08, chapter_title: 0.07, epigraph: 0.042 });
const MAX_SIZE_DEFAULT = 0.07;
const MIN_SIZE = 0.018;
const SECONDARY_SCALE = Object.freeze({ cover: 0.5 });
const SECONDARY_SCALE_DEFAULT = 0.7;
const MAIN_SHARE = 0.66;                // of the zone height when there are secondary blocks

const DARK_TEXT = '#1c1814';
const LIGHT_TEXT = '#f8f3e9';
const LIGHT_ZONE = 150;                 // mean luminance from which the text is dark
const BUSY_ZONE = 45;                   // stdev of the zone from which «auto» puts a plate
const LOW_CONTRAST = 110;               // |text − zone| luminance below which «auto» puts a plate

let fontSet = null;
/** fonts.json + the version of the set (sha256 of the files): part of the composite key. */
function loadFonts() {
    if (fontSet) return fontSet;
    const manifest = JSON.parse(fs.readFileSync(path.join(FONTS_DIR, 'fonts.json'), 'utf8'));
    const h = crypto.createHash('sha256');
    for (const id of Object.keys(manifest.fonts).sort()) {
        const f = manifest.fonts[id];
        for (const face of ['regular', 'bold', 'italic', 'bold_italic']) {
            const file = path.join(FONTS_DIR, id, f.faces[face]);
            h.update(`${id}/${face}/${f.faces[face]}\n`);
            h.update(fs.readFileSync(file));
        }
    }
    fontSet = { fonts: manifest.fonts, version: 'fs-' + h.digest('hex').slice(0, 12) };
    return fontSet;
}

/** The face of a layer: { family, desc, file }. An unknown font id → pt-serif. */
function faceOf(layer) {
    const { fonts } = loadFonts();
    const id = fonts[layer.font] ? layer.font : 'pt-serif';
    const f = fonts[id];
    const bold = layer.weight === 'bold';
    const italic = !!layer.italic;
    const key = bold && italic ? 'bold_italic' : bold ? 'bold' : italic ? 'italic' : 'regular';
    const style = f.single_face ? '' : `${bold ? ' Bold' : ''}${italic ? ' Italic' : ''}`;
    return { id, family: f.family, desc: `${f.family}${style}`, file: path.join(FONTS_DIR, id, f.faces[key]) };
}

const escapeMarkup = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Text → blocks: split by blank lines, every line without its indent, empty lines dropped. */
function blocksOf(text) {
    return String(text || '').replace(/\r\n?/g, '\n').split(/\n[ \t]*\n+/)
        .map((b) => b.split('\n').map((l) => l.replace(/\s+/g, ' ').trim()).filter(Boolean).join('\n'))
        .filter(Boolean);
}

const hexRgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
const luminance = (hex) => { const [r, g, b] = hexRgb(hex); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };

/** One block of text, rendered (RGBA PNG). `height` set → Pango autofit, the dpi it chose is returned. */
async function renderText(text, face, o) {
    const align = o.align === 'left' ? 'left' : o.align === 'right' ? 'right' : 'centre';
    const input = {
        text: `<span foreground="${o.color}">${escapeMarkup(text)}</span>`,
        font: `${face.desc} ${BASE_PT}`,
        fontfile: face.file,
        width: Math.max(1, Math.round(o.width)),
        align,
        wrap: 'word',
        rgba: true,
    };
    if (o.height) input.height = Math.max(1, Math.round(o.height));
    else input.dpi = Math.max(1, Math.round(o.dpi));
    const { data, info } = await sharp({ text: input }).png().toBuffer({ resolveWithObject: true });
    return { png: data, width: info.width, height: info.height, dpi: o.height ? info.textAutofitDpi : input.dpi };
}

/**
 * Brightness and busyness of a box of the background: the mean luminance and
 * the largest stdev of the R, G, B bands (a colourful pattern of one brightness
 * is busy too).
 */
async function zoneStats(bg, box) {
    // stats() reads the input of its pipeline, not the extract: cut the zone out first
    const zone = await sharp(bg).removeAlpha().extract(box).png().toBuffer();
    const st = await sharp(zone).stats();
    const [r, g, b] = st.channels.length >= 3 ? st.channels : [st.channels[0], st.channels[0], st.channels[0]];
    return { mean: 0.2126 * r.mean + 0.7152 * g.mean + 0.0722 * b.mean, stdev: Math.max(r.stdev, g.stdev, b.stdev) };
}

/** A soft shadow / glow of a rendered text: its alpha, blurred, in `color` at `opacity`. */
async function shadowOf(textPng, color, opacity, sigma) {
    const pad = Math.ceil(sigma * 3);
    // one step per pipeline: sharp runs the operations of ONE pipeline in its own fixed order
    // (extract channel last), not in the order of the calls
    const { data: alpha, info: ai } = await sharp(textPng).extractChannel(3).raw().toBuffer({ resolveWithObject: true });
    const width = ai.width + 2 * pad;
    const height = ai.height + 2 * pad;
    const framed = Buffer.alloc(width * height);
    for (let y = 0; y < ai.height; y++) alpha.copy(framed, (y + pad) * width + pad, y * ai.width, (y + 1) * ai.width);
    // a one-band raw input comes out as three bands (sRGB) unless asked for one
    const blurred = await sharp(framed, { raw: { width, height, channels: 1 } }).blur(sigma).extractChannel(0).raw().toBuffer();
    if (blurred.length !== width * height) throw new Error(`page-text-render: shadow mask ${blurred.length} B, expected ${width * height}`);
    const [r, g, b] = hexRgb(color);
    const rgba = Buffer.alloc(width * height * 4);
    for (let i = 0; i < blurred.length; i++) {
        rgba[i * 4] = r; rgba[i * 4 + 1] = g; rgba[i * 4 + 2] = b;
        rgba[i * 4 + 3] = Math.round(blurred[i] * opacity);
    }
    const png = await sharp(rgba, { raw: { width, height, channels: 4 } }).png().toBuffer();
    return { png, pad };
}

/**
 * The composite of a page.
 * @param {Buffer|string} background  PNG (or its path) the model drew
 * @param {object} page               the page (kind, text, style, text_layer)
 * @returns {Promise<{ png: Buffer, meta: object }>}  meta — what «auto» decided
 */
async function compose(background, page) {
    const bg = Buffer.isBuffer(background) ? background : fs.readFileSync(background);
    const { width: W, height: H } = await sharp(bg).metadata();
    const layer = pages.pageTextLayer(page);
    const blocks = blocksOf(page && page.text);
    const meta = { renderer: RENDERER_VERSION, fontset: loadFonts().version, layer, blocks: blocks.length };
    if (!blocks.length || !W || !H) return { png: await sharp(bg).png({ compressionLevel: 9 }).toBuffer(), meta };

    const [y0, y1] = ZONE_BOX[layer.zone] || ZONE_BOX.center;
    const box = { left: Math.round(W * SIDE_MARGIN), top: Math.round(H * y0) };
    box.width = W - 2 * box.left;
    box.height = Math.round(H * y1) - box.top;

    const stats = await zoneStats(bg, box);
    const color = layer.color === 'auto' ? (stats.mean >= LIGHT_ZONE ? DARK_TEXT : LIGHT_TEXT) : layer.color;
    const darkText = luminance(color) < 128;
    let effect = layer.effect;
    if (effect === 'auto') {
        effect = stats.stdev > BUSY_ZONE || Math.abs(luminance(color) - stats.mean) < LOW_CONTRAST ? 'plate' : 'shadow';
    }
    const face = faceOf(layer);
    const kind = page && page.kind;
    const secondaryScale = SECONDARY_SCALE[kind] || SECONDARY_SCALE_DEFAULT;
    const minDpi = pxToDpi(MIN_SIZE * H);

    // the main size: by hand, or the largest that fits (Pango autofit), capped per kind
    let dpi;
    if (layer.size === 'auto') {
        const fit = await renderText(blocks[0], face, { color, align: layer.align, width: box.width, height: box.height * (blocks.length > 1 ? MAIN_SHARE : 1) });
        dpi = Math.min(fit.dpi, pxToDpi((MAX_SIZE[kind] || MAX_SIZE_DEFAULT) * H));
    } else {
        dpi = pxToDpi(layer.size * H);
    }
    dpi = Math.max(dpi, minDpi);

    async function renderAll(mainDpi) {
        const out = [];
        for (let i = 0; i < blocks.length; i++) {
            out.push(await renderText(blocks[i], face, { color, align: layer.align, width: box.width, dpi: i === 0 ? mainDpi : Math.max(minDpi * 0.8, mainDpi * secondaryScale) }));
        }
        const gap = Math.round(dpiToPx(mainDpi) * 0.45);
        const total = out.reduce((s, r) => s + r.height, 0) + gap * (out.length - 1);
        return { out, gap, total };
    }
    let r = await renderAll(dpi);
    // «auto»: the secondary blocks pushed the stack out of the zone → everything smaller, once
    if (layer.size === 'auto' && r.total > box.height && dpi > minDpi) {
        dpi = Math.max(minDpi, Math.floor(dpi * (box.height / r.total)));
        r = await renderAll(dpi);
    }
    meta.overflow = r.total > box.height;

    // placement: the stack centred in the zone; each block aligned in the box
    const placed = [];
    let y = box.top + Math.round((box.height - r.total) / 2);
    for (const t of r.out) {
        const x = layer.align === 'left' ? box.left
            : layer.align === 'right' ? box.left + box.width - t.width
                : box.left + Math.round((box.width - t.width) / 2);
        placed.push({ ...t, left: Math.max(0, x), top: Math.max(0, y) });
        y += t.height + r.gap;
    }

    const mainPx = dpiToPx(dpi);
    const layers = [];
    if (effect === 'plate') {
        const pad = Math.max(12, Math.round(mainPx * 0.35));
        const x0 = Math.max(0, Math.min(...placed.map((p) => p.left)) - pad);
        const yA = Math.max(0, Math.min(...placed.map((p) => p.top)) - pad);
        const x1 = Math.min(W, Math.max(...placed.map((p) => p.left + p.width)) + pad);
        const yB = Math.min(H, Math.max(...placed.map((p) => p.top + p.height)) + pad);
        const fill = darkText ? 'rgb(250,246,238)' : 'rgb(18,16,14)';
        const opacity = darkText ? 0.8 : 0.62;
        const rx = Math.round(pad * 0.6);
        const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}"><rect x="${x0}" y="${yA}" width="${x1 - x0}" height="${yB - yA}" rx="${rx}" fill="${fill}" fill-opacity="${opacity}"/></svg>`;
        layers.push({ input: Buffer.from(svg), left: 0, top: 0 });
        meta.plate = { x: x0, y: yA, width: x1 - x0, height: yB - yA };
    } else if (effect === 'shadow') {
        const sigma = Math.max(1.2, Math.round(mainPx * 0.05 * 10) / 10);
        const off = darkText ? 0 : Math.round(mainPx * 0.03) + 1;
        for (const p of placed) {
            const s = await shadowOf(p.png, darkText ? '#ffffff' : '#000000', darkText ? 0.55 : 0.6, sigma);
            layers.push({ input: s.png, left: Math.max(0, p.left - s.pad + off), top: Math.max(0, p.top - s.pad + off) });
        }
    }
    for (const p of placed) layers.push({ input: p.png, left: p.left, top: p.top });

    const png = await sharp(bg).composite(layers).png({ compressionLevel: 9 }).toBuffer();
    Object.assign(meta, {
        color, effect, font: face.id, main_px: Math.round(mainPx), zone: { mean: Math.round(stats.mean), stdev: Math.round(stats.stdev) },
        box, text_boxes: placed.map((p) => ({ x: p.left, y: p.top, width: p.width, height: p.height })),
    });
    return { png, meta };
}

/** The key of what is laid over the background: renderer, font set, kind, text, layer. */
function renderKey(page) {
    const p = page || {};
    const payload = JSON.stringify([RENDERER_VERSION, loadFonts().version, p.kind || null, String(p.text || ''), pages.pageTextLayer(p)]);
    return crypto.createHash('sha256').update(payload).digest('hex').slice(0, 16);
}

module.exports = { compose, renderKey, blocksOf, faceOf, loadFonts, RENDERER_VERSION, FONTS_DIR, ZONE_BOX };
