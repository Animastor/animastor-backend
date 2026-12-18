// ======================================================
// IU workflow + scene duration (image units)
// ======================================================
// 2026-11-28 (ORCHESTRATION_V2 §12 этап 4, шаг 7): the two live functions of
// the deleted image/iu-processor.js (legacy IU dispatch, iu-in-flight /
// iu-registry Redis families), moved verbatim:
//   buildIUWorkflow   — orchestration v2 image port (orchestration-v2/image-ports.js)
//   getSceneDuration  — the player (@animastor/player scene-data / iu-media,
//                       through the image facade)

'use strict';

const fs = require('fs');
// S-3: the generation provider seam is the ONLY Generation → ComfyUI/GPU boundary.
const provider = require('@animastor/generation').comfyuiProvider;
const profileOverride = require('../services/profile-override');
const helpers = require('./helpers');
// S-4: filename grammar composed from the canonical owner (bytes unchanged)
const artifactNaming = require('@animastor/generation').artifactNaming;
const promptBuilder = require('./prompt-builder');
const pageTextMode = require('./page-text-mode');
const assemblyProfile = require('@animastor/generation').promptProfiles.assemblyProfile;

// getSceneDuration — removed (VBook 5 step 4c, §4): the playback duration of an
// element is services/readiness view.duration() — ready audio (exact length,
// measured on the file at acceptance) → a page's hold → 0; placeholder audio
// and image_units are no longer a source of duration.

/**
 * The ComfyUI workflow of ONE image unit, exactly as it is sent to the GPU:
 * the img-qwen-image template with the positive (node 108) and negative
 * (node 109) prompt patched in; seed / size / steps / LoRA stay as in the
 * template. Pure (no Redis / PG / disk writes) — used by the orchestration v2
 * image port (image-ports.js).
 * @returns {{workflow:object, profile:string, prompt:string, negative:string}}
 */
function buildIUWorkflow(unit, sceneData, loadedBook) {
    // Assembly profile for the image workflow — resolved from the connector's
    // profile.imageProfile (e.g. "qwen-image"); falls back to the built-in
    // assembly when unset (there is no 'default' profile). S-3: profile
    // resolution rides the provider seam (override → connector profile).
    const imageProfileName = profileOverride.getOverride('image')
        || provider.profileNameFromConnector(provider.getConnector(provider.WORKFLOW_NAMES.image), 'image');
    const assemblyCfg = assemblyProfile.resolveAssembly('image', imageProfileName);

    const finalPrompt = promptBuilder.buildImagePrompt(unit, sceneData.payload, sceneData.chapter, loadedBook, { profile: imageProfileName });

    const wfImg = provider.loadWorkflow(provider.WORKFLOW_NAMES.image);
    const baseNegative = assemblyCfg.defaults.negativeBase || 'blurry, low quality, artifacts';
    const customNegative = promptBuilder.resolveNegativePrompt(unit, sceneData.payload);
    // VBOOK_FORMAT_V5 §6.5: the background of an overlay page — no letters (the profile's pages.background_negative)
    const pageNegative = promptBuilder.isPagePayload(unit) && unit.text_mode !== 'model' ? pageTextMode.backgroundNegative(imageProfileName) : '';
    const negative = [customNegative, pageNegative, baseNegative].filter(Boolean).join(', ');

    provider.applyValue(wfImg, provider.WORKFLOW_NAMES.image, 'positivePrompt', finalPrompt);
    provider.applyValue(wfImg, provider.WORKFLOW_NAMES.image, 'negativePrompt', negative);
    return { workflow: wfImg, profile: imageProfileName, prompt: finalPrompt, negative };
}

module.exports = { buildIUWorkflow };
