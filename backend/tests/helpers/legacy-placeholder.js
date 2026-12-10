// Test helper (решение 23, 10.12.2026): the production writer of the silent
// placeholder sidecar is gone. Tests that guard the LEGACY read side (a
// silent file + `<file>.placeholder.json` written before 10.12) create the
// sidecar with this helper, in the exact shape the old writer used.
'use strict';

const fs = require('fs');
const path = require('path');
const marker = require('../../src/audio/placeholder-marker');

function writeLegacyPlaceholderMarker(audioPath, info = {}) {
    const record = {
        kind: marker.MARKER_KIND, real: false, silent: true,
        duration_sec: Number(info.durationSec || info.duration_sec) || 0,
        reason: info.reason || 'silent-placeholder',
        book_id: null, chapter_id: null, scene_id: null, created_at: Date.now(),
    };
    fs.mkdirSync(path.dirname(audioPath), { recursive: true });
    fs.writeFileSync(marker.placeholderMarkerPath(audioPath), JSON.stringify(record));
    return record;
}

module.exports = { writeLegacyPlaceholderMarker };
