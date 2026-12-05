// ======================================================
// 2026-12-05 — scene without any audio: duration from the scene text
// ======================================================
// Fact (book ba_1796217350210): an unvoiced chapter has no audio file and no
// placeholder (GET /book stopped creating placeholders in 37fd376), so
// image/iu-workflow.getSceneDuration answered 0 and the storyboard gave every
// unit a flat 1 s. The players now play such a scene as a placeholder on the
// storyboard timeline (animastor-docs PLAYER_STATE_MACHINE_DESIGN.md
// §«Сцена без готового аудио») — it must follow the text, with the same
// heuristic as the placeholder audio length.
// reports/2026-12-05/player-placeholder-fallback.md
// ======================================================

const { expect } = require('chai');
const proxyquire = require('proxyquire').noCallThru();

function load({ rowsByStatus = {}, scDurationRow = null, estimate = async () => 7.5, fileExists = false } = {}) {
    const database = {
        query: async (sql) => {
            if (/FROM image_units/.test(sql)) return { rows: scDurationRow ? [scDurationRow] : [] };
            const m = /status = '(\w+)'/.exec(sql);
            const row = m && rowsByStatus[m[1]];
            return { rows: row ? [row] : [] };
        },
    };
    const calls = [];
    const placeholderAudio = {
        estimateDurationFromSceneText: async (...args) => { calls.push(args); return estimate(...args); },
    };
    const fsStub = { ...require('fs'), existsSync: () => fileExists };
    const mod = proxyquire('../src/image/iu-workflow', {
        fs: fsStub,
        '../storage/postgres/database': database,
        '../services/placeholder-audio': placeholderAudio,
    });
    return { getSceneDuration: mod.getSceneDuration, calls };
}

describe('getSceneDuration — text estimate when the scene has no audio of any kind', () => {
    it('no file, no scene_assets, no image_units → estimate from the scene text', async () => {
        const { getSceneDuration, calls } = load({ estimate: async () => 12.3 });
        expect(await getSceneDuration('build_x', 'bk', 'ch-1', 'sc-1')).to.equal(12.3);
        expect(calls).to.deep.equal([['bk', 'ch-1', 'sc-1']]);
    });

    it('a ready audio row wins over the estimate', async () => {
        const { getSceneDuration, calls } = load({ rowsByStatus: { ready: { duration_sec: 40 } } });
        expect(await getSceneDuration('build_x', 'bk', 'ch-1', 'sc-1')).to.equal(40);
        expect(calls).to.have.length(0);
    });

    it('image_units.scene_duration_sec wins over the estimate', async () => {
        const { getSceneDuration } = load({ scDurationRow: { scene_duration_sec: 21 } });
        expect(await getSceneDuration('build_x', 'bk', 'ch-1', 'sc-1')).to.equal(21);
    });

    it('a placeholder row wins over the estimate', async () => {
        const { getSceneDuration, calls } = load({ rowsByStatus: { placeholder: { duration_sec: 9 } } });
        expect(await getSceneDuration('build_x', 'bk', 'ch-1', 'sc-1')).to.equal(9);
        expect(calls).to.have.length(0);
    });

    it('estimate failure → 0 (previous answer)', async () => {
        const { getSceneDuration } = load({ estimate: async () => { throw new Error('no book'); } });
        expect(await getSceneDuration('build_x', 'bk', 'ch-1', 'sc-1')).to.equal(0);
    });
});
