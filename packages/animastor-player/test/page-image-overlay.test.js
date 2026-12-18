// 0.5.0 (VBOOK_FORMAT_V5 §6.5): /image of a page whose text is laid over its
// background serves the composite the readiness answer names (overlay.render()),
// the background when drawing fails, the background as before for a model page.
'use strict';
const { expect } = require('chai');
const fs = require('fs');
const os = require('os');
const path = require('path');
const naming = require('../src/artifact-naming.cjs');
const registerSceneMedia = require('../src/scene-media.cjs');

describe('page /image — the composite of an overlay page (0.5.0)', () => {
    let dir, route, served, logs;
    const BOOK = 'bk';
    const PG = 'pg-1a2b3c4d';
    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'player-overlay-'));
        served = null; logs = [];
        fs.writeFileSync(path.join(dir, naming.pageImageName(BOOK, PG)), 'bg');
    });
    afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
    function setup(image) {
        const app = { get: (p, h) => { if (p.endsWith('/image')) route = h; } };
        registerSceneMedia(app, {
            getEffectiveBuildId: () => 'b1', buildDir: () => dir, log: (m) => logs.push(m),
            readinessOf: async () => ({ get: async () => image }),
            streamFileWithRange: (_req, _res, f) => { served = f; },
        });
    }
    const call = async () => {
        const res = { status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
        await route({ params: { bookId: BOOK, chapterId: '_pages', sceneId: PG }, query: {} }, res);
        return res;
    };
    const bg = () => path.join(dir, naming.pageImageName(BOOK, PG));

    it('overlay → the composite', async () => {
        const comp = path.join(dir, `${BOOK}__pages_${PG}_page.t0123456789ab.png`);
        setup({ overlay: { background: bg(), render: async () => { fs.writeFileSync(comp, 'c'); return comp; } } });
        await call();
        expect(served).to.equal(comp);
    });
    it('drawing fails → the background, logged', async () => {
        setup({ overlay: { background: bg(), render: async () => { throw new Error('boom'); } } });
        await call();
        expect(served).to.equal(bg());
        expect(logs.join('\n')).to.match(/could not be laid over \(boom\)/);
    });
    it('model page (no overlay) → the background as before', async () => {
        setup({ file: bg() });
        await call();
        expect(served).to.equal(bg());
    });
});
