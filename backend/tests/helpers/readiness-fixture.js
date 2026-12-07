// Test helper (VBook 5 step 4c): hash ports with the shape of the
// orchestration-v2 planning ports (audio / image / video), content → hash,
// and an in-memory scene_assets for services/readiness.
'use strict';

const crypto = require('crypto');
const book = require('../../src/book');
const genTargets = require('../../src/orchestration-v2/gen-targets');
const { artifactNaming } = require('@animastor/generation');
const { createReadiness } = require('../../src/services/readiness');

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

function unitsOf(entry) {
    return genTargets.isPageEntry(entry)
        ? [{ id: genTargets.PAGE_IMAGE_UNIT, text: entry.page.text || '' }]
        : book.collectSceneUnits(entry.payload);
}

function fakePorts() {
    return {
        audioPorts: {
            _sceneUnits: (loaded, entry) => [{ scene_hash: 'audio-v2:' + sha(JSON.stringify(unitsOf(entry).map((u) => u.text))).slice(0, 32) }],
        },
        imagePorts: {
            _sceneUnits: (loaded, entry) => {
                const parts = unitsOf(entry).map((u) => ({ unit_key: String(u.id), part_hash: 'iu-v2:' + sha(String(u.text || '')).slice(0, 32) }));
                const sceneHash = 'image-v2:' + sha(parts.map((p) => `${p.unit_key}:${p.part_hash}`).join('\n')).slice(0, 32);
                return parts.map((p) => ({ unit_key: p.unit_key, scene_hash: sceneHash, input: { part_hash: p.part_hash } }));
            },
        },
        videoPorts: { _planScene: async () => ({ groups: [{ scene_hash: 'video-v2:current' }] }) },
    };
}

/**
 * readiness over an in-memory scene_assets (`rows`) and the real disk.
 * @returns {{ readiness, rows, ports, accept(entry, layer, extra), hashes(entry) }}
 */
function makeReadiness({ outputDir, probe, pageHold, estimate } = {}) {
    const rows = [];
    const ports = fakePorts();
    const readiness = createReadiness({
        book, ...ports,
        loadAssets: async () => rows,
        db: () => ({ query: async () => ({ rows: [] }) }),
        outputDir, artifactNaming,
        segments: require('../../src/audio/segments'),
        marker: require('../../src/audio/placeholder-marker'),
        probe: probe || (async () => 0),
        pageHold: pageHold || ((p) => require('../../src/services/book-timeline').pageHoldSeconds(p, 5)),
        estimate: estimate || (async () => 0),
    });
    const hashes = (loaded, entry) => ({
        audio: ports.audioPorts._sceneUnits(loaded, entry)[0].scene_hash,
        image: ports.imagePorts._sceneUnits(loaded, entry),
    });
    /** Record an accepted result like the acceptance transaction does. */
    function accept(loaded, entry, layer, extra = {}) {
        const base = { chapter_id: entry.chapter_id, scene_id: entry.scene_id, asset_type: layer, status: 'ready' };
        if (layer === 'audio') base.scene_hash = hashes(loaded, entry).audio;
        if (layer === 'image') {
            const units = hashes(loaded, entry).image;
            base.scene_hash = units[0].scene_hash;
            base.metadata = { gen_parts: Object.fromEntries(units.map((u) => [u.unit_key, { part_hash: u.input.part_hash, sha256: extra.part_sha256 || 'a1'.repeat(32) }])) };
        }
        if (layer === 'video') base.scene_hash = 'video-v2:current';
        const i = rows.findIndex((r) => r.chapter_id === base.chapter_id && r.scene_id === base.scene_id && r.asset_type === layer);
        const row = { ...base, ...extra };
        if (i >= 0) rows[i] = row; else rows.push(row);
        return row;
    }
    return { readiness, rows, ports, accept, hashes };
}

module.exports = { fakePorts, makeReadiness, unitsOf };
