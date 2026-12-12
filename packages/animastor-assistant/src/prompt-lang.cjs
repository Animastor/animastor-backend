// ======================================================
// @animastor/assistant — the language of the model fields
// ======================================================
// animastor-docs 07-agents-and-generators/LANGUAGE_ARCHITECTURE.md §1–2, §8:
// the fields read by the image, video and voice models are English; the names,
// texts, notes and behaviour.profile stay in the language of the book. Here:
// the rule as the model reads it, the corrective retry turn, and the server's
// messages to the user in the interface language. WHICH fields are checked and
// how is the host's lint (@animastor/vbook-runtime/prompt-lang-lint), injected
// into the engine as deps.promptLangLint.

'use strict';

// The rule in the edit-mode system prompt.
const FIELD_LANGUAGE_RULES = [
    '## Language of the fields',
    'The image, video and voice models read some fields directly, nothing translates them. These fields are ALWAYS in English, whatever language the user writes in — translate the user\'s words into English yourself:',
    '- hero: `passport` (appearance, clothes, video_tokens), the same fields in `looks[].fields` and in `scene.look_patch`, `voice.timbre`, `voice.manner`, `behaviour.rules[].then.action`;',
    '- unit: `image` (prompt, shot, style, lighting, quality, negative), `video.action`, `state` (the emotions of the heroes);',
    '- `locations.*.description`, every value of `environment` (of a location and of `scene.location`);',
    '- `bible.render_rules.style`, `bible.country`, `bible.epoch`;',
    '- `image/prompt` of a page — only the inscription itself, in double quotes after `text on the page:`, stays in the language of the book.',
    'In these fields name a hero by its id (`yura`), not by its name («Юра»).',
    'These fields are in the language of the BOOK: hero `name`, `aliases`, `notes`, `behaviour.profile` (baseline, quirks, reactions); titles of the book, chapters and scenes; unit `text`; `audio.text`; page `text` and `audio/text`.',
    'The server refuses an edit whose model fields are not in English, and tells the user itself that they were written in English.',
];

// The same, short — in the description of the edit_book tool.
const FIELD_LANGUAGE_TOOL_NOTE = 'Fields read by the image, video and voice models (passport, looks, voice.timbre, voice.manner, image.*, video.action, unit state, behaviour rule actions, location descriptions, environment, bible style/country/epoch) are ALWAYS written in English: translate the user\'s words. Names, aliases, notes, titles, unit/audio/page text and behaviour.profile stay in the language of the book.';

// Field kinds of the lint → words for the user.
const FIELD_LABELS = {
    'passport.appearance': { ru: 'внешность', en: 'appearance' },
    'passport.clothes': { ru: 'одежда', en: 'clothes' },
    'passport.video_tokens': { ru: 'признаки для видео', en: 'video features' },
    'voice.timbre': { ru: 'тембр голоса', en: 'voice timbre' },
    'voice.manner': { ru: 'манера речи', en: 'manner of speech' },
    'behaviour.action': { ru: 'действие правила поведения', en: 'behaviour rule action' },
    'image.prompt': { ru: 'описание картинки', en: 'image description' },
    'image.shot': { ru: 'план кадра', en: 'shot' },
    'image.style': { ru: 'стиль картинки', en: 'image style' },
    'image.lighting': { ru: 'освещение', en: 'lighting' },
    'image.quality': { ru: 'качество картинки', en: 'image quality' },
    'image.negative': { ru: 'исключения для картинки', en: 'image exclusions' },
    'video.action': { ru: 'действие в видео', en: 'video action' },
    state: { ru: 'состояние героя в кадре', en: 'hero state in the frame' },
    'location.description': { ru: 'описание места', en: 'location description' },
    environment: { ru: 'обстановка', en: 'environment' },
    'bible.style': { ru: 'стиль книги', en: 'book style' },
    'bible.country': { ru: 'страна', en: 'country' },
    'bible.epoch': { ru: 'эпоха', en: 'epoch' },
    'page.prompt': { ru: 'описание картинки страницы', en: 'page picture description' },
};

const MESSAGES = {
    ru: {
        applied: (n) => `✅ Изменения внесены в книгу: ${n}.`,
        partly: (reasons) => `⚠️ Часть изменений НЕ внесена: ${reasons}`,
        rejected: (reasons) => `⚠️ Книга НЕ изменена: ${reasons}`,
        notEnglish: (labels) => `поля для моделей генерации должны быть на английском, а ассистент прислал их на другом языке (${labels}). Повторите просьбу.`,
        written: (labels) => `Описание для моделей генерации записано по-английски (${labels}).`,
        remaining: (labels) => `Ещё не на английском: ${labels}. Перевести?`,
        notEditMode: 'книга не меняется в этом режиме — переключитесь в режим «Редактор»',
        locked: 'книга заблокирована — снимите блокировку, чтобы вносить правки',
    },
    en: {
        applied: (n) => `✅ Changes applied: ${n} change(s) to the book.`,
        partly: (reasons) => `⚠️ Some changes were NOT applied: ${reasons}`,
        rejected: (reasons) => `⚠️ The book was NOT changed: ${reasons}`,
        notEnglish: (labels) => `the fields for the generation models must be in English, but the assistant sent them in another language (${labels}). Please repeat the request.`,
        written: (labels) => `The description for the generation models was written in English (${labels}).`,
        remaining: (labels) => `Still not in English: ${labels}. Translate?`,
        notEditMode: 'the book cannot be changed in this mode — switch to the Edit mode',
        locked: 'the book is locked — unlock it to make changes',
    },
};

/**
 * The interface language of a turn: 'ru' | 'en'. The clients send `lang`; a
 * request without it (or 'auto') is judged by the user's own message.
 */
function interfaceLang(lang, userText) {
    const l = String(lang || '').toLowerCase();
    if (l && l !== 'auto') return l.startsWith('ru') ? 'ru' : 'en';
    return /[а-яё]/i.test(String(userText || '')) ? 'ru' : 'en';
}

/** «внешность, одежда» — every field kind once, in the order of the entries. */
function fieldLabels(entries, lang) {
    const kinds = [...new Set(entries.map((e) => e.field))];
    return kinds.map((k) => (FIELD_LABELS[k] ? FIELD_LABELS[k][lang] : k)).join(', ');
}

// A connector message is capped at 32 KB; larger patches are not quoted back.
const MAX_QUOTED_PATCHES = 16 * 1024;

/** The one corrective turn after an edit with non-English model fields. */
function languageRetryPrompt(findings, patches) {
    const json = JSON.stringify(patches);
    return [
        'Your `edit_book` call was NOT applied and nothing was saved: these fields are read by the image, video and voice models and must be in English:',
        ...findings.slice(0, 20).map((f) => `- ${f.path}: ${JSON.stringify(f.fragment)}`),
        ...(findings.length > 20 ? [`- … and ${findings.length - 20} more`] : []),
        ...(json.length <= MAX_QUOTED_PATCHES ? [`The operations you sent: ${json}`] : []),
        'Call `edit_book` again with ALL the operations, not only the listed ones: translate these fields into English and keep everything else as it was. Names, titles, notes, texts and behaviour.profile stay in the language of the book.',
    ].join('\n');
}

module.exports = {
    FIELD_LANGUAGE_RULES, FIELD_LANGUAGE_TOOL_NOTE, FIELD_LABELS,
    MESSAGES, interfaceLang, fieldLabels, languageRetryPrompt,
};
