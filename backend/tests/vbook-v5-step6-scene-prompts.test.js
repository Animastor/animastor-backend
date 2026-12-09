// =====================================================
// VBook 5 step 6 — the analysis prompts ask for scenes of the text only
// =====================================================
// VBOOK_FORMAT_V5 §1 (решения 1–2), §9: the cover, the part and chapter title
// pages and the part epigraphs are pages the code builds; the model never makes
// title cards, cover scenes or typography units. The scene split runs through
// the real @animastor/ai-analysis task with the real ai/rules prompt and a
// mocked model; the request it sends is checked.

'use strict';

const { expect } = require('chai');
const { createScenes } = require('@animastor/ai-analysis');
const { SYSTEM_PROMPTS, fillLang } = require('../src/services/agent-prompts');

// v4 teaching: the unit type list «typography / title card», chapter_intro scenes, v4 fields
const V4_TEACHING = [/chapter_intro/i, /title card/i, /\*\*typography/i, /\bchapter_index\b/, /\bchapter_title\b/];

describe('VBook 5 step 6 — scene generation does not ask for titles', () => {
    it('the scene split (mocked model): the system prompt says the pages are built by the system and scenes are text only', async () => {
        const calls = [];
        const ports = {
            callAI: async (messages, options) => { calls.push({ messages, options }); return { scenes: [{ title: 'Утро', text: 'Он шёл.', characters_present: [], location: { id: 'road' } }] }; },
            logConversation: async () => {}, updateSession: async () => {},
            createStep: async () => ({ step_id: 1 }), completeStep: async () => {}, failStep: async () => {},
            creatingScenesMessage: () => 'scenes', prompt: (name) => SYSTEM_PROMPTS[name], fillLang,
        };
        const scenes = await createScenes({ sceneText: 'Глава первая. Утро\n\nОн шёл.', language: 'ru', sessionId: 's1' }, ports);
        expect(scenes).to.have.length(1);
        expect(calls).to.have.length(1);
        const system = calls[0].messages.find((m) => m.role === 'system').content;
        expect(system).to.include('## You return scenes of the text only');
        expect(system).to.match(/The cover, the title pages of parts and chapters and the epigraphs of parts are\s+separate pages that the system builds/);
        expect(system).to.match(/no cover scene, no title scene, no scene that only announces a\s+chapter, part or book, no typography units/);
        for (const re of V4_TEACHING) expect(system, String(re)).to.not.match(re);
    });

    it('no ai/rules prompt teaches the v4 model (title card, chapter_intro, typography units)', () => {
        for (const [name, text] of Object.entries(SYSTEM_PROMPTS)) {
            for (const re of V4_TEACHING) {
                expect(text, `${name}: ${re}`).to.not.match(re);
            }
        }
    });
});
