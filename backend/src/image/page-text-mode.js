// ======================================================
// page-text-mode — how the text of a page is drawn (overlay | model)
// ======================================================
// animastor-docs architecture/VBOOK_FORMAT_V5.md §6.5 (owner 18.12.2026): the
// image profile decides per language of the book —
//   ai/profiles/image/<profile>.json  "pages": { "text_rendering": { "ru": "overlay",
//                                     "en": "model_strict", "default": "overlay" },
//                                     "background_negative": "text, letters, …" }
// `page.text_rendering` ("overlay" | "model") overrides it for one page.
// model_strict (the model writes, OCR checks) is read as overlay in this
// release: there is no OCR check yet. No language, no default → overlay.
//
// The profile is the one that draws the page now: by references → the profile
// of the Edit workflow of the book's mode (qwen-image-edit), by text → the
// profile of the image connector (qwen-image) or its Redis override.

'use strict';

const pages = require('@animastor/vbook-runtime/pages');
const aiLoader = require('../services/ai-loader');
const profileOverride = require('../services/profile-override');
const provider = require('@animastor/generation').comfyuiProvider;

const MODES = Object.freeze(['overlay', 'model_strict']);
const DEFAULT_NEGATIVE = 'text, letters, words, typography, caption, title, watermark, signature, logo';
// IMAGE_REFERENCES: the Edit workflow of a book's image_reference_mode (reference-frame WORKFLOW_OF_MODE)
const EDIT_WORKFLOW = Object.freeze({ quality: 'img-qwen-edit-quality', draft: 'img-qwen-edit-draft' });

/** The `pages` block of an image assembly profile, normalised. */
function pagesConfig(profileName) {
    const raw = profileName ? aiLoader.getAssemblyProfile(`image/${profileName}`) : null;
    const block = raw && raw.pages && typeof raw.pages === 'object' ? raw.pages : {};
    const map = block.text_rendering && typeof block.text_rendering === 'object' ? block.text_rendering : {};
    const textRendering = {};
    for (const [lang, mode] of Object.entries(map)) {
        if (lang === '_comment') continue;
        textRendering[String(lang).toLowerCase()] = MODES.includes(mode) ? mode : 'overlay';
    }
    const negative = typeof block.background_negative === 'string' && block.background_negative.trim()
        ? block.background_negative.trim() : DEFAULT_NEGATIVE;
    return { text_rendering: textRendering, background_negative: negative };
}

const langOf = (book) => String((book && book.book && book.book.language) || (book && book.language) || '').toLowerCase().slice(0, 2);

/**
 * The mode a profile gives a language: 'overlay' | 'model'. model_strict → overlay
 * in this release (owner 18.12.2026, §11 п. 4).
 */
function profileMode(profileName, lang) {
    const cfg = pagesConfig(profileName).text_rendering;
    const m = cfg[String(lang || '').toLowerCase()] || cfg.default || 'overlay';
    // model_strict needs the OCR check (a later release); until then it is drawn by overlay
    const STRICT_AS = 'overlay';
    return m === 'model_strict' ? STRICT_AS : 'overlay';
}

/** What the profile says for a language, as written (overlay | model_strict) — for the logs and the docs. */
function profileSetting(profileName, lang) {
    const cfg = pagesConfig(profileName).text_rendering;
    return cfg[String(lang || '').toLowerCase()] || cfg.default || 'overlay';
}

/** The mode of a page drawn by `profileName` in a book of language `lang`. */
function modeOf(page, lang, profileName) {
    return pages.pageTextMode(page, profileMode(profileName, lang));
}

/** The assembly profile of the passport / by-text path (the image connector, or the Redis override). */
function textPathProfile() {
    try {
        return profileOverride.getOverride('image')
            || provider.profileNameFromConnector(provider.getConnector(provider.WORKFLOW_NAMES.image), 'image');
    } catch (_) {
        return 'qwen-image';
    }
}

/** The assembly profile of the reference path for a book mode (quality | draft). */
function referencePathProfile(referenceMode) {
    try {
        return provider.profileNameFromConnector(provider.getConnector(EDIT_WORKFLOW[referenceMode] || EDIT_WORKFLOW.quality), 'image') || 'qwen-image-edit';
    } catch (_) {
        return 'qwen-image-edit';
    }
}

/** The profile that draws the pages of a book on its path: {image_profile, image_reference_mode}. */
function profileNameFor(pathProfile) {
    return pathProfile && pathProfile.image_profile === 'reference'
        ? referencePathProfile(pathProfile.image_reference_mode)
        : textPathProfile();
}

/**
 * The mode of a page whatever path draws it (book-diff has no path at hand):
 * both paths agree → that mode; they differ → 'model' (the text is part of the
 * picture on one of them: an edit of the text is an image edit — never a lost
 * redraw; the hash of the plan stays the source of truth).
 */
function modeAnyPath(page, lang) {
    const a = modeOf(page, lang, textPathProfile());
    const b = modeOf(page, lang, referencePathProfile('quality'));
    return a === b ? a : 'model';
}

/** The negative prompt of a page background (overlay) for the profile. */
function backgroundNegative(profileName) {
    return pagesConfig(profileName).background_negative;
}

module.exports = {
    pagesConfig, profileMode, profileSetting, modeOf, modeAnyPath, profileNameFor, textPathProfile, referencePathProfile,
    backgroundNegative, langOf, DEFAULT_NEGATIVE,
};
