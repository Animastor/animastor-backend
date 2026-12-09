// ======================================================
// @animastor/player — PLAYER ROUTES (playback HTTP contour)
// ======================================================// The playback contour, physically extracted from the host backend
// (Player route split 4d1f6f0e → packages/animastor-player move; see
// docs/architecture/PLAYER_ROUTE_SPLIT_CHECKLIST.md).
//
// Serves (byte-identical to the pre-split handlers — URLs, headers, status
// codes and response bodies unchanged):
//   scene media:    /api/v1/scene/:b/:ch/:sc/audio|video|image  (+ Range)
//   scene data:     /api/v1/scene/:b/:ch/:sc/status|storyboard|waveform|timings
//   iu media:       /api/v1/iu-image/*, /api/v1/preview/*
//   playback queue: /api/v1/book/:bookId/playback-queue, /api/v1/book/:bookId/assets-state
//   (0.3.0: the chunk-keyed /chunk/:id… routes are removed with the Redis chunks)
//
// Dependencies arrive EXCLUSIVELY through deps (composition root — host
// backend.cjs):
//   playerModel   — Phase 6 facade over the Canonical Book Model (book reads)
//   outputRoot    — artifact root (config.OUTPUT_DIR injected; no direct
//                   config reads in the player contour)
//   playerPorts   — { assertBookAccess, computeVideoStartMs, computeWaveform }
//                   host implementations (auth middleware, video-timeline,
//                   waveform-service) injected as ports; the contour must
//                   NOT import generation/host implementation modules
//                   (workflows/, video-timeline, middleware, waveform-service)
//                   and must not receive the video-timeline MODULE — only the
//                   port functions (final boundary audit: the module seam was
//                   narrowed away; scene-data reads ports via playerPorts)
//   iuRepo/readiness — runtime state (infrastructural,
//                   host-side; a full playback-projection port is
//                   deliberately premature — recorded in the split checklist)
//   image (preview only) — host
//                   generation-pipeline seams (documented intentional deps)
//   bookProjections — the two pure VBook-runtime read projections
//                   (findSceneRuntimeData / collectSceneUnits); the package
//                   never receives the whole book module surface (loaders/
//                   writers stay host-side; book CONTENT reads go through
//                   playerModel only)
//
// Usage:
//   const { createPlayerRoutes } = require('@animastor/player');
//   createPlayerRoutes(app, redis, deps);
//
// Guards: backend/tests/architecture/player-route-split.test.js +
//         backend/tests/architecture/phase6-editor-player.test.js (re-aimed T4/T5/T6).

const { createPlayerShared } = require('./player-shared.cjs');

module.exports = function(app, redis, deps) {
    const {
        image, utils, getBookWindowStatus, iuRepo, playerModel,
        outputRoot,            // = config.OUTPUT_DIR (injected)
        playerPorts,           // { computeVideoStartMs, computeWaveform }
        readiness,             // 0.3.0: { forBook(bookId) → view } — the ONE readiness function of the host
        bookProjections,       // { findSceneRuntimeData, collectSceneUnits, collectPlaybackOrder, findPage }
    } = deps;
    const { log } = utils;

    if (!bookProjections || typeof bookProjections.findSceneRuntimeData !== 'function'
        || typeof bookProjections.collectSceneUnits !== 'function') {
        throw new Error('createPlayerRoutes: bookProjections { findSceneRuntimeData, collectSceneUnits } is a required port');
    }
    if (typeof bookProjections.collectPlaybackOrder !== 'function' || typeof bookProjections.findPage !== 'function') {
        throw new Error('createPlayerRoutes: bookProjections { collectPlaybackOrder, findPage } is a required port (VBook 5)');
    }
    if (!readiness || typeof readiness.forBook !== 'function') {
        throw new Error('createPlayerRoutes: readiness { forBook } is a required port (0.3.0, VBook 5 решение 20)');
    }

    const ctx = createPlayerShared({ playerModel, playerPorts, outputRoot, iuRepo, readiness, log });

    require('./scene-media.cjs')(app, ctx);
    require('./scene-data.cjs')(app, ctx, { bookProjections });
    require('./iu-media.cjs')(app, ctx, { image });
    require('./playback-queue.cjs')(app, ctx, {
        getBookWindowStatus, bookProjections, pageHoldSeconds: deps.pageHoldSeconds,
    });

    log('[ROUTES] Player routes loaded');
};
