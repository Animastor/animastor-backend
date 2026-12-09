// ======================================================
// VBook 5 step 3 — @animastor/contracts and the page ids (check only)
// ======================================================
// The contracts job_id grammar (job-protocol-v2 parseJobId) splits an asset id
// on '_' from the end and allows '_' only inside the book id. A page asset
// {book}__pages_{page_id}_0001 therefore parses as book «{book}_», chapter
// «pages» — WRONG. This test pins that behaviour and shows that no backend
// path depends on it:
//   - orchestration v2 jobs (gen_jobs) carry chapter_id / scene_id / unit_key
//     as columns and job ids are UUIDs; file names come from artifactNaming
//     with the explicit pair ('_pages', page_id);
//   - the backend never calls parseJobId; buildJobId is used only by the legacy
//     video-service (video is never planned for pages);
//   - helpers/utils.cjs parseChunkId has the same grammar and is dead code.
// Decision (step-3 report §4): no change of @animastor/contracts.

'use strict';

const { expect } = require('chai');
const fs = require('fs');
const path = require('path');
const contracts = require('@animastor/contracts');
const artifactNaming = require('@animastor/generation').artifactNaming;

const SRC = path.join(__dirname, '..', 'src');
function sources(dir, out = []) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) sources(p, out);
        else if (/\.(c?js)$/.test(e.name)) out.push(p);
    }
    return out;
}

describe('VBook 5 step 3 — contracts asset ids of pages', () => {
    const p = contracts.jobProtocolV2;
    const BOOK = 'doroga_txt_1796629909405';
    const PAGE = 'pg-37e98daa';

    it('the page file names are built from the explicit pair (_pages, page_id)', () => {
        expect(artifactNaming.sceneChunkAudioName(BOOK, '_pages', PAGE, 1)).to.equal(`${BOOK}__pages_${PAGE}_0001.mp3`);
        expect(artifactNaming.sceneAudioName(BOOK, '_pages', PAGE)).to.equal(`${BOOK}__pages_${PAGE}.mp3`);
        expect(artifactNaming.sceneImageName(BOOK, '_pages', PAGE, 'page')).to.equal(`${BOOK}__pages_${PAGE}_page.png`);
    });

    it('parseJobId of a page asset id: chapter «pages», book with a trailing «_» (pinned, not used)', () => {
        const audio = p.parseJobId(`${BOOK}__pages_${PAGE}_0001:audio`);
        expect(audio).to.include({ kind: 'audio_chunk', bookId: `${BOOK}_`, chapterId: 'pages', sceneId: PAGE, chunkIndex: '0001' });
        const iu = p.parseJobId(`${BOOK}__pages_${PAGE}_page:iu_image`);
        expect(iu).to.include({ kind: 'iu_image', bookId: `${BOOK}_`, chapterId: 'pages', sceneId: PAGE, iuId: 'page' });
        // a scene of the same book parses right
        expect(p.parseJobId(`${BOOK}_ch-1a2b3c_sc-4d5e6f_0001:audio`)).to.include({ bookId: BOOK, chapterId: 'ch-1a2b3c', sceneId: 'sc-4d5e6f' });
    });

    it('no backend source parses a job id / chunk id back into (book, chapter, scene)', () => {
        const callers = { parseJobId: [], splitJobId: [], buildJobId: [], parseChunkId: [] };
        for (const f of sources(SRC)) {
            const text = fs.readFileSync(f, 'utf8');
            for (const name of Object.keys(callers)) {
                const calls = text.match(new RegExp(`\\b${name}\\s*\\(`, 'g')) || [];
                const defs = text.match(new RegExp(`function\\s+${name}\\s*\\(`, 'g')) || [];
                if (calls.length > defs.length) callers[name].push(path.relative(SRC, f));
            }
        }
        expect(callers.parseJobId).to.deep.equal([]);
        expect(callers.splitJobId).to.deep.equal([]);
        expect(callers.parseChunkId).to.deep.equal([]);           // helpers/utils.cjs: defined, never called
        expect(callers.buildJobId).to.deep.equal(['video/video-service.js']);   // legacy video only
    });
});
