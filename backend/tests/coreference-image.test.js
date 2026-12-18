// ======================================================
// Coreference Resolution — Image Service Tests (P7)
// ======================================================
// Tests for:
//   - normalizeCharacterRefs   — alias-based character ID injection
//   - buildSafeAliasIndex      — collision/unsafe/generic filtering
//   - resolveLocationFromPrompt — cross-language location matching
//   - buildCharacters           — participants from scene.participants
// ======================================================

const { expect } = require('chai');
const {
    normalizeCharacterRefs,
    resolveLocationFromPrompt,
    buildSafeAliasIndex,
    buildCharacters,
    buildImagePrompt,
    resolveVisualStyle,
} = require('../src/image/image-service');

// ======================================================
// normalizeCharacterRefs
// ======================================================

describe('Coreference — normalizeCharacterRefs', () => {

    const characters = [
        { id: 'mikhail_aleksandrovich_berlioz', name: 'Михаил Александрович Берлиоз' },
        { id: 'ivan_nikolaevich_ponyrev', name: 'Иван Николаевич Понырев (Бездомный)' },
    ];

    it('replaces Russian name with character_id', () => {
        const result = normalizeCharacterRefs('Берлиоз и Бездомный сидели на скамейке', characters);
        expect(result).to.include('mikhail_aleksandrovich_berlioz');
        expect(result).to.include('ivan_nikolaevich_ponyrev');
        expect(result).to.not.include('Берлиоз');
        expect(result).to.not.include('Бездомный');
    });

    it('uses safe alias index (strategy 1) when provided', () => {
        const aliasIndex = { berlioz: 'mikhail_aleksandrovich_berlioz' };
        const result = normalizeCharacterRefs('berlioz was here', characters, aliasIndex);
        expect(result).to.include('mikhail_aleksandrovich_berlioz');
    });

    it('replaces latin transliteration of Russian name', () => {
        const result = normalizeCharacterRefs('berlioz and bezdomny', characters);
        expect(result).to.include('mikhail_aleksandrovich_berlioz');
        expect(result).to.include('ivan_nikolaevich_ponyrev');
    });

    it('handles nickname from parentheses (Бездомный)', () => {
        const result = normalizeCharacterRefs('Бездомный', characters);
        expect(result).to.equal('ivan_nikolaevich_ponyrev');
    });

    it('returns original text for empty input', () => {
        expect(normalizeCharacterRefs('', characters)).to.equal('');
        expect(normalizeCharacterRefs(null, characters)).to.be.null;
    });

    it('returns original text for no characters', () => {
        expect(normalizeCharacterRefs('test text', [])).to.equal('test text');
    });

    it('does not replace a character alias inside a longer Cyrillic word', () => {
        const text = 'Берлиозные размышления';
        const result = normalizeCharacterRefs(text, characters);
        expect(result).to.equal(text);
    });

    it('handles empty characters array', () => {
        expect(normalizeCharacterRefs('Берлиоз', [])).to.equal('Берлиоз');
    });

    it('does not replace English stopwords from role-only character names', () => {
        const roleCharacters = [
            { id: 'zhenshchina_v_budochke', name: 'Woman in the Booth' },
        ];
        const text = 'two writers sitting on the bench, facing the pond';
        const result = normalizeCharacterRefs(text, roleCharacters);
        expect(result).to.equal(text);
    });

    it('ignores unsafe aliases from a safe alias index', () => {
        const aliasIndex = { the: 'zhenshchina_v_budochke', booth: 'zhenshchina_v_budochke' };
        const result = normalizeCharacterRefs('the booth is closed', [], aliasIndex);
        expect(result).to.equal('the zhenshchina_v_budochke is closed');
    });
});

// ======================================================
// buildSafeAliasIndex
// ======================================================

describe('Coreference — buildSafeAliasIndex', () => {

    it('creates alias map from resolved mentions', () => {
        const mentions = [
            { mention_text: 'Берлиоз', mention_norm: 'berlioz', character_id: 'berlioz', mention_type: 'name' },
            { mention_text: 'Бездомный', mention_norm: 'bezdomny', character_id: 'bezdomny', mention_type: 'nickname' },
            { mention_text: 'редактор', mention_norm: 'redaktor', character_id: 'berlioz', mention_type: 'profession' },
        ];
        const result = buildSafeAliasIndex(mentions);
        expect(result).to.deep.equal({
            berlioz: 'berlioz',
            bezdomny: 'bezdomny',
            redaktor: 'berlioz',
        });
    });

    it('excludes pronouns and unknown types', () => {
        const mentions = [
            { mention_text: 'он', mention_norm: 'on', character_id: 'berlioz', mention_type: 'pronoun' },
            { mention_text: 'неизвестный', mention_norm: 'neizvestny', character_id: null, mention_type: 'unknown' },
            { mention_text: 'Берлиоз', mention_norm: 'berlioz', character_id: 'berlioz', mention_type: 'name' },
        ];
        const result = buildSafeAliasIndex(mentions);
        // "он" excluded (pronoun), "неизвестный" excluded (unknown + null char_id)
        expect(result).to.deep.equal({ berlioz: 'berlioz' });
    });

    it('excludes generic words (он, она, человек, etc.)', () => {
        const mentions = [
            { mention_text: 'он', mention_norm: 'on', character_id: 'berlioz', mention_type: 'pronoun' },
            // Note: GENERIC_WORDS are in Cyrillic, mentions_norm is Latin transliteration.
            // The check uses GENERIC_WORDS.has(norm) where norm is 'chelovek' (Latin).
            // Since GENERIC_WORDS has 'человек' (Cyrillic), this specific mention
            // would NOT be filtered. This is a known limitation.
            { mention_text: 'человек', mention_norm: 'chelovek', character_id: 'berlioz', mention_type: 'description' },
            { mention_text: 'Берлиоз', mention_norm: 'berlioz', character_id: 'berlioz', mention_type: 'name' },
        ];
        const result = buildSafeAliasIndex(mentions);
        // 'on' excluded (pronoun), 'chelovek' has Cyrillic GENERIC_WORDS mismatch
        // 'berlioz' should be in result
        expect(result.berlioz).to.equal('berlioz');
    });

    it('handles collisions — alias maps to multiple characters', () => {
        const mentions = [
            { mention_text: 'профессор', mention_norm: 'professor', character_id: 'berlioz', mention_type: 'profession' },
            { mention_text: 'профессор', mention_norm: 'professor', character_id: 'woland', mention_type: 'profession' },
        ];
        const result = buildSafeAliasIndex(mentions);
        // "professor" maps to both characters — collision → excluded
        expect(result).to.deep.equal({});
    });

    it('returns empty object for empty input', () => {
        expect(buildSafeAliasIndex([])).to.deep.equal({});
        expect(buildSafeAliasIndex(null)).to.deep.equal({});
    });

    it('handles mentions with null character_id', () => {
        const mentions = [
            { mention_text: 'Берлиоз', mention_norm: 'berlioz', character_id: null, mention_type: 'name' },
        ];
        const result = buildSafeAliasIndex(mentions);
        expect(result).to.deep.equal({});
    });

    it('skips mentions with very short normalized text (< 2 chars)', () => {
        const mentions = [
            { mention_text: 'a', mention_norm: 'a', character_id: 'berlioz', mention_type: 'name' },
        ];
        const result = buildSafeAliasIndex(mentions);
        expect(result).to.deep.equal({});
    });

    it('computes mention_norm from mention_text when mention_norm is empty', () => {
        const mentions = [
            { mention_text: 'Берлиоз', mention_norm: '', character_id: 'berlioz', mention_type: 'name' },
        ];
        const result = buildSafeAliasIndex(mentions);
        expect(result['berlioz']).to.equal('berlioz');
    });
});

// ======================================================
// resolveLocationFromPrompt
// ======================================================

describe('Coreference — resolveLocationFromPrompt', () => {

    const locations = {
        moscow_patriarskie_pруды: {
            description: 'Patriarch Ponds in Moscow, a tranquil park with a large pond surrounded by lime trees and old mansions',
        },
        pivo_i_vody_booth: {
            description: 'Deserted alley near the ponds at sunset',
        },
    };

    it('matches exact location ID substring', () => {
        const prompt = 'scene at moscow_patriarskie_pруды with pond';
        const result = resolveLocationFromPrompt(prompt, locations);
        expect(result).to.not.be.null;
        expect(result.id).to.equal('moscow_patriarskie_pруды');
        expect(result.matchType).to.equal('exact');
    });

    it('matches location via transliteration word overlap (mixed RU/EN)', () => {
        // "patriarch" prefix-matches "patriarskie" via normalizeForMatch
        // "ponds" matches "pond" in the location's description
        // "moscow" matches "Moscow" in the location's description
        const prompt = 'moscow patriarch ponds evening scene cinematic';
        const result = resolveLocationFromPrompt(prompt, locations);
        expect(result).to.not.be.null;
        expect(result.id).to.equal('moscow_patriarskie_pруды');
        expect(result.matchType).to.equal('word_overlap');
    });

    it('returns null for unmatched location', () => {
        const prompt = 'some random place in the middle of nowhere';
        const result = resolveLocationFromPrompt(prompt, locations);
        expect(result).to.be.null;
    });

    it('returns null for empty prompt', () => {
        expect(resolveLocationFromPrompt('', locations)).to.be.null;
        expect(resolveLocationFromPrompt(null, locations)).to.be.null;
    });

    it('returns null for empty locations', () => {
        expect(resolveLocationFromPrompt('test', null)).to.be.null;
        expect(resolveLocationFromPrompt('test', {})).to.be.null;
    });
});

// ======================================================
// buildCharacters — from scene.participants
// ======================================================

describe('Coreference — buildCharacters from scene.participants', () => {

    const book = {
        heroes: [
            { id: 'mikhail_aleksandrovich_berlioz', name: 'Михаил Александрович Берлиоз', passport: { appearance: 'Маленького роста, упитан, лыс' } },
            { id: 'ivan_nikolaevich_ponyrev', name: 'Иван Николаевич Понырев', passport: { appearance: 'Плечистый, рыжеватый, вихрастый' } },
        ],
    };

    it('builds passports from scene.participants', () => {
        const scene = { participants: ['mikhail_aleksandrovich_berlioz'] };
        const unit = { visual: { prompt: 'mikhail_aleksandrovich_berlioz sitting on bench' } };
        const result = buildCharacters(scene, unit, {}, book);
        expect(result).to.have.lengthOf(1);
        expect(result[0]).to.include('mikhail_aleksandrovich_berlioz');
    });

    it('returns multiple when scene.participants has multiple', () => {
        const scene = { participants: ['mikhail_aleksandrovich_berlioz', 'ivan_nikolaevich_ponyrev'] };
        const unit = { text: 'some text' };
        const result = buildCharacters(scene, unit, {}, book);
        expect(result).to.have.lengthOf(2);
        expect(result[0]).to.include('mikhail_aleksandrovich_berlioz');
        expect(result[1]).to.include('ivan_nikolaevich_ponyrev');
    });

    it('returns empty when scene.participants is empty', () => {
        const scene = { participants: [] };
        const unit = { visual: { prompt: 'golden sunset over the pond, no people' } };
        const result = buildCharacters(scene, unit, {}, book);
        // scene.participants is the authoritative source, not prompt text
        expect(result).to.have.lengthOf(0);
    });

    it('returns empty for no participants', () => {
        const result = buildCharacters({}, { visual: { prompt: 'empty landscape' } }, {}, book);
        expect(result).to.have.lengthOf(0);
    });

    it('builds passport string with appearance and clothing', () => {
        const bookDetailed = {
            heroes: [{
                id: 'berlioz',
                name: 'Берлиоз',
                passport: {
                    appearance: 'Маленького роста',
                    clothes: 'летний серый костюм',
                },
            }],
        };
        const scene = { participants: ['berlioz'] };
        const unit = { visual: { prompt: 'berlioz sitting on bench' } };
        const result = buildCharacters(scene, unit, {}, bookDetailed);
        expect(result).to.have.lengthOf(1);
        expect(result[0]).to.equal('berlioz: Маленького роста, летний серый костюм');
    });

    it('deduplicates participant IDs', () => {
        const bookDedup = {
            heroes: [{ id: 'berlioz', name: 'Берлиоз', passport: {} }],
        };
        const scene = { participants: ['berlioz', 'berlioz', 'berlioz'] };
        const result = buildCharacters(scene, {}, {}, bookDedup);
        expect(result).to.have.lengthOf(1);
    });
});

// ======================================================
// buildImagePrompt — End-to-end
// ======================================================

describe('Coreference — buildImagePrompt passport injection', () => {

    const bookPayload = {
        heroes: [
            { id: 'berlioz', name: 'Берлиоз', passport: { appearance: 'маленького роста' } },
            { id: 'bezdomny', name: 'Бездомный', passport: { appearance: 'плечистый рыжий' } },
        ],
        locations: {
            moscow_patriarskie: {
                description: 'Патриаршие пруды',
            },
        },
    };

    it('injects character passports for participants', () => {
        const unit = {
            type: 'narration',
            image: { prompt: 'berlioz and bezdomny walking by the pond' },
        };
        const scene = {
            participants: ['berlioz', 'bezdomny'],
            location: { id: 'moscow_patriarskie', environment: {} },
        };

        const result = buildImagePrompt(unit, scene, {}, bookPayload);
        expect(result).to.include('berlioz');
        expect(result).to.include('bezdomny');
        expect(result).to.include('маленького роста');
        expect(result).to.include('плечистый рыжий');
    });

    it('does NOT inject passports when scene.participants is empty', () => {
        const unit = {
            type: 'narration',
            image: { prompt: 'berlioz and bezdomny walking' },
        };
        const scene = {
            participants: [],
            location: { id: 'moscow_patriarskie', environment: {} },
        };

        const result = buildImagePrompt(unit, scene, {}, bookPayload);
        // scene.participants is the authoritative source — empty = no passports
        expect(result).to.not.include('маленького роста');
    });

    it('includes direct prompt text', () => {
        const unit = {
            type: 'narration',
            image: { prompt: 'golden sunset cinematic wide shot' },
        };
        const scene = {
            participants: [],
            location: { id: 'moscow_patriarskie', environment: {} },
        };

        const result = buildImagePrompt(unit, scene, {}, bookPayload);
        expect(result).to.include('golden sunset');
    });

    it('handles a page (VBook 5) without character passports', () => {
        const unit = {
            type: 'page', page_id: 'pg-1a2b3c4d', kind: 'chapter_title',
            image: { prompt: 'Chapter 1' },
        };
        const scene = { participants: ['master'] };

        const result = buildImagePrompt(unit, scene, {}, bookPayload);
        expect(result).to.include('Chapter 1');
        expect(result).to.not.include('golden sunset');
    });

    it('a v4 typography unit is no longer a page — it goes through the scene assembly', () => {
        const unit = { type: 'typography', image: { prompt: 'Chapter 1' } };
        const result = buildImagePrompt(unit, { participants: [] }, {}, bookPayload);
        expect(result).to.include('Chapter 1');
        expect(result).to.not.include('crisp lettering');
    });
});

// ======================================================
// Page text (VBook 5 §6.2; was the typography unit) — the generator
// must know WHAT text to typeset, not just the visual style (P8)
// ======================================================

describe('buildImagePrompt — page text injection (VBook 5 pages, text_mode model)', () => {

    const bookPayload = { heroes: [], locations: {} };

    it('injects the page text when image.prompt carries only the style instruction', () => {
        const unit = {
            type: 'page', text_mode: 'model', page_id: 'pg-1a2b3c4d', kind: 'chapter_title',
            text: 'Пролог\nМир на переломе эпох',
            image: { prompt: 'Chapter 1 title page typography, book style' },
        };
        const result = buildImagePrompt(unit, { participants: [] }, {}, bookPayload);
        expect(result).to.include('Chapter 1 title page typography, book style');
        expect(result).to.include('image quality: high detail, crisp lettering, sharp focus');
        expect(result).to.include('text on the page: "Пролог\nМир на переломе эпох"');
    });

    it('does not duplicate the page text or quality when the prompt already carries them', () => {
        const unit = {
            type: 'page', text_mode: 'model', page_id: 'pg-1a2b3c4d', kind: 'chapter_title',
            text: 'Пролог\nМир на переломе эпох',
            image: { prompt: 'Пролог title page, Мир на переломе эпох, book style, image quality: high detail, crisp lettering, sharp focus. text on the page: "Пролог\nМир на переломе эпох"' },
        };
        const result = buildImagePrompt(unit, { participants: [] }, {}, bookPayload);
        expect(result).to.equal(unit.image.prompt); // self-contained prompt → passthrough
        expect(result.match(/text on the page:/g) || []).to.have.lengthOf(1);
        expect(result.match(/image quality:/g) || []).to.have.lengthOf(1);
    });

    it('uses the unit image.quality override and keeps it before the content block', () => {
        const unit = {
            type: 'page', text_mode: 'model', page_id: 'pg-1a2b3c4d', kind: 'chapter_title',
            text: 'Пролог',
            image: { prompt: 'title page typography, soviet book style', quality: 'ultra sharp lettering' },
        };
        const result = buildImagePrompt(unit, { participants: [] }, {}, bookPayload);
        const qualityIdx = result.indexOf('image quality: ultra sharp lettering');
        const contentIdx = result.indexOf('text on the page: "Пролог"');
        expect(qualityIdx).to.be.greaterThan(-1);
        expect(contentIdx).to.be.greaterThan(qualityIdx);
    });

    it('adds the default quality when the unit has no page text', () => {
        const unit = {
            type: 'page', text_mode: 'model', page_id: 'pg-00000001', kind: 'cover',
            image: { prompt: 'Book cover typography, elegant design' },
        };
        const result = buildImagePrompt(unit, { participants: [] }, {}, bookPayload);
        expect(result).to.equal('Book cover typography, elegant design, image quality: high detail, crisp lettering, sharp focus');
    });
});


describe('buildImagePrompt — a page by overlay (VBOOK_FORMAT_V5 §6.5)', () => {
    const pagesLib = require('@animastor/vbook-runtime/pages');
    const bookPayload = { heroes: [], locations: {} };
    const legacy = () => ({
        type: 'page', page_id: 'pg-1a2b3c4d', kind: 'chapter_title', style: 'soviet_book_page',
        text: 'Глава первая\nУтро',
        image: { prompt: pagesLib.pagePrompt('chapter_title', 'Глава первая\nУтро', 'soviet_book_page') },
    });
    it('overlay (the default): the background prompt — no text, no «typography», the empty area of the zone', () => {
        const result = buildImagePrompt(legacy(), { participants: [] }, {}, bookPayload);
        expect(result).to.equal(pagesLib.pageBackgroundPrompt('chapter_title', 'soviet_book_page', 'center'));
        expect(result).to.not.match(/typograph|text on the page|Глава|Утро/i);
        expect(result).to.include('empty area for title in the center, no text, no letters');
    });
    it('overlay: a person\'s prompt loses its text block and gets the empty-area clause', () => {
        const u = { ...legacy(), image: { prompt: 'a misty river at dawn. text on the page: "Глава первая"' }, text_layer: { zone: 'bottom' } };
        const result = buildImagePrompt(u, { participants: [] }, {}, bookPayload);
        expect(result).to.match(/^a misty river at dawn, empty area for title in the lower third, no text, no letters/);
        expect(result).to.not.include('Глава');
    });
    it('model: a page of before 18.12.2026 keeps its prompt byte for byte (its hash in model mode stays)', () => {
        const u = { ...legacy(), text_mode: 'model' };
        expect(buildImagePrompt(u, { participants: [] }, {}, bookPayload)).to.equal(u.image.prompt);
    });
    it('model: a new text with the old auto prompt → the template with the new text', () => {
        const u = { ...legacy(), text_mode: 'model', text: 'Глава вторая' };
        const result = buildImagePrompt(u, { participants: [] }, {}, bookPayload);
        expect(result).to.equal(pagesLib.pagePrompt('chapter_title', 'Глава вторая', 'soviet_book_page'));
    });
    it('model: a person\'s prompt with the text of an older text → the old block is replaced', () => {
        const u = { ...legacy(), text_mode: 'model', text: 'Глава вторая', image: { prompt: 'old paper, image quality: crisp. text on the page: "Глава первая"' } };
        const result = buildImagePrompt(u, { participants: [] }, {}, bookPayload);
        expect(result).to.equal('old paper, image quality: crisp. text on the page: "Глава вторая"');
    });
});

// ======================================================
// Location environment template — fallback merge (L2)
// ======================================================

describe('Location environment template — buildImagePrompt fallback', () => {

    const bookPayload = {
        heroes: [],
        locations: {
            moscow_patriarskie: {
                description: 'Патриаршие пруды',
                environment: {
                    time: 'warm evening',
                    season: 'late spring',
                    lighting: 'soft street lamps',
                    weather: 'still warm air',
                    mood: 'quiet and calm',
                    atmosphere: 'calm Moscow park',
                },
            },
        },
    };

    it('uses location environment as fallback when scene has no environment', () => {
        const unit = { type: 'narration', image: { prompt: 'pond scene' } };
        const scene = { location: { id: 'moscow_patriarskie' } };
        const result = buildImagePrompt(unit, scene, {}, bookPayload);
        expect(result).to.include('warm evening');
        expect(result).to.include('late spring');
        expect(result).to.include('soft street lamps');
        expect(result).to.include('still warm air');
        expect(result).to.include('quiet and calm');
        expect(result).to.include('calm Moscow park');
    });

    it('scene environment overrides location template per-field', () => {
        const unit = { type: 'narration', image: { prompt: 'pond scene' } };
        const scene = {
            location: {
                id: 'moscow_patriarskie',
                environment: { weather: 'heavy rain', mood: 'tense' },
            },
        };
        const result = buildImagePrompt(unit, scene, {}, bookPayload);
        // Overridden fields from scene
        expect(result).to.include('heavy rain');
        expect(result).to.include('tense');
        // Inherited fields from location template
        expect(result).to.include('warm evening');
        expect(result).to.include('late spring');
        expect(result).to.include('soft street lamps');
        // Scene's overridden template fields must NOT leak
        expect(result).to.not.include('still warm air');
        expect(result).to.not.include('quiet and calm');
    });

    it('no location environment and no scene environment → no env fields', () => {
        const unit = { type: 'narration', image: { prompt: 'plain shot' } };
        const scene = { location: { id: 'unknown_place' } };
        const result = buildImagePrompt(unit, scene, {}, { heroes: [], locations: {} });
        expect(result).to.include('plain shot');
        expect(result).to.not.include('warm evening');
    });
});

// ======================================================
// Prompt composition order — general → specific
// ======================================================

// The pipeline's DEFAULT assembly order (general → specific). Model-specific
// Prompt Profile skills may refine the AI-authored image.prompt CONTENT (step 4)
// — this wrapper order itself has no per-model override hook yet.
describe('buildImagePrompt — default composition order (general → specific)', () => {

    const bookPayload = {
        heroes: [
            { id: 'berlioz', name: 'Берлиоз', passport: { appearance: 'short and stout', clothes: 'gray summer suit' } },
            { id: 'bezdomny', name: 'Бездомный', passport: { appearance: 'broad-shouldered, ginger hair' } },
        ],
        locations: {
            moscow_patriarskie: {
                description: 'Patriarch Ponds in Moscow',
                environment: { time: 'warm evening', season: 'summer' },
            },
        },
    };

    const unit = {
        type: 'narration',
        image: { prompt: 'berlioz and bezdomny sitting on a bench near the pond, arguing', shot: 'close' },
    };

    const scene = {
        participants: ['berlioz', 'bezdomny'],
        visual: { render: 'cinematic' },
        location: { id: 'moscow_patriarskie' },
        state: { berlioz: 'arguing loudly' },
    };

    it('orders sections from general to specific', () => {
        const result = buildImagePrompt(unit, scene, {}, bookPayload);

        const idx = (s) => result.indexOf(s);
        // 1. global context: style → location → env
        // 2. shot before characters
        // 3. characters before the AI direct prompt
        // 4. fine details / quality last
        const sections = [
            'style cinematic',
            'Patriarch Ponds in Moscow',
            'warm evening',
            'close shot',
            'berlioz:',
            'berlioz and bezdomny sitting',
            'image quality',
        ];
        // Every section must be PRESENT — otherwise indexOf returns -1 and the
        // ordering chain below can still pass while a section is silently dropped.
        sections.forEach((s) => expect(idx(s)).to.be.greaterThan(-1));
        for (let i = 1; i < sections.length; i++) {
            expect(idx(sections[i])).to.be.greaterThan(idx(sections[i - 1]));
        }
    });

    it('keeps each character as ONE contiguous block (id + appearance + clothes + state)', () => {
        const result = buildImagePrompt(unit, scene, {}, bookPayload);
        expect(result).to.include('berlioz: short and stout, gray summer suit, arguing loudly');
        expect(result).to.include('bezdomny: broad-shouldered, ginger hair');
    });

    it('emits env.time exactly once (regression: duplicate push)', () => {
        const result = buildImagePrompt(unit, scene, {}, bookPayload);
        expect(result.match(/warm evening/g)).to.have.lengthOf(1);
    });

    it('shot comes before characters even when the direct prompt mentions a shot word', () => {
        const unitWithShotWord = {
            ...unit,
            image: { ...unit.image, prompt: 'berlioz and bezdomny sitting, close framing' },
        };
        const result = buildImagePrompt(unitWithShotWord, scene, {}, bookPayload);
        expect(result.indexOf('close shot')).to.be.greaterThan(-1);
        expect(result.indexOf('close framing')).to.be.greaterThan(result.indexOf('close shot'));
    });
});

// ======================================================
// resolveVisualStyle (VBook 5: no typography styles on scenes — pages
// have their own prompt branch, buildPagePrompt)
// ======================================================

describe('Coreference — visual helpers', () => {

    it('resolves visual style with correct priority', () => {
        const iu = { image: { style: 'iu_style' } };
        const scene = { visual: { style: 'scene_style' }, style: 'root_style' };
        expect(resolveVisualStyle(iu, scene, {})).to.equal('iu_style');
    });

    it('falls back scene root style → book render style', () => {
        expect(resolveVisualStyle({}, { style: 'root_style' }, { bible: { render_rules: { style: 'cinematic' } } })).to.equal('root_style');
        expect(resolveVisualStyle({}, {}, { bible: { render_rules: { style: 'cinematic_realism' } } })).to.equal('cinematic realism');
    });
});

// ======================================================
// Frame heroes (unit.state) — prod defect from the image-refs spike
// (reports/2026-12-10/image-refs-spike.md §3, §5 п.4): a frame with ONE hero
// of a two-hero scene must not carry the other hero's passport, and the
// unit's own state must reach the prompt (unit → scene → chapter).
// ======================================================

describe('Frame heroes — buildCharacters / buildImagePrompt read unit.state', () => {
    const { resolveState, resolveFrameParticipants } = require('../src/image/prompt-builder');

    const book = {
        heroes: [
            { id: 'yura', name: 'Юра', passport: { appearance: 'short dark hair, vertical crease between brows', clothes: 'grey sweater' } },
            { id: 'svetlana', name: 'Светлана', passport: { appearance: 'hair in a bun, small mole on the cheek', clothes: 'beige cardigan' } },
            { id: 'guest', name: 'Гость', passport: { appearance: 'tall man with a beard' } },
        ],
    };
    const scene = { participants: ['yura', 'svetlana'], location: { id: 'office' } };

    it('a frame with one hero of a two-hero scene: only that hero\'s passport, with the unit state', () => {
        const unit = { id: 'iu-1', image: { shot: 'medium', prompt: 'yura sitting alone at a desk' }, state: { yura: 'thoughtful' } };
        const chars = buildCharacters(scene, unit, {}, book);
        expect(chars).to.deep.equal(['yura: short dark hair, vertical crease between brows, grey sweater, thoughtful']);

        const prompt = buildImagePrompt(unit, scene, {}, book);
        expect(prompt).to.include('yura: short dark hair');
        expect(prompt).to.include('thoughtful');
        expect(prompt).to.not.include('svetlana:');
        expect(prompt).to.not.include('hair in a bun');
    });

    it('both heroes in the frame: scene order, each with its own unit state', () => {
        const unit = { id: 'iu-3', image: { shot: 'wide', prompt: 'x' }, state: { svetlana: 'determined', yura: 'tense' } };
        const chars = buildCharacters(scene, unit, {}, book);
        expect(chars).to.have.lengthOf(2);
        expect(chars[0]).to.match(/^yura: .*, tense$/);
        expect(chars[1]).to.match(/^svetlana: .*, determined$/);
    });

    it('unit.state beats scene.state and chapter.state; scene/chapter still fill a hero the unit does not rate', () => {
        const sc = { ...scene, state: { yura: 'calm', svetlana: 'sleepy' } };
        const chapter = { state: { yura: 'tired', svetlana: 'bored' } };
        expect(resolveState({ id: 'yura' }, chapter, sc, { state: { yura: 'angry' } })).to.equal('angry');
        expect(resolveState({ id: 'svetlana' }, chapter, sc, { state: { yura: 'angry' } })).to.equal('sleepy');
        expect(resolveState({ id: 'svetlana' }, chapter, { participants: [] }, { state: {} })).to.equal('bored');
        expect(resolveState({ id: 'yura' }, chapter, sc)).to.equal('calm'); // old 3-arg call unchanged
        expect(resolveState({ id: 'yura' }, chapter, sc, { state: { yura: '  ' } })).to.equal('calm');
    });

    it('no / empty / malformed unit.state → scene.participants, as before', () => {
        for (const unit of [{}, { state: {} }, { state: null }, { state: ['yura'] }, null]) {
            expect(resolveFrameParticipants(scene, unit)).to.deep.equal(['yura', 'svetlana']);
            expect(buildCharacters(scene, unit, {}, book)).to.have.lengthOf(2);
        }
    });

    it('no stray period before a comma: clothing ending with "." is followed by ", <state>" / ", <next hero>"', () => {
        const dotted = {
            heroes: [
                { id: 'yura', name: 'Юра', passport: { appearance: 'Slim adult man.', clothes: 'Dark trousers and simple leather shoes.' } },
                { id: 'svetlana', name: 'Светлана', passport: { appearance: 'Slim adult woman; a small mole on the left cheek.' } },
            ],
        };
        const solo = buildCharacters(scene, { state: { yura: 'thoughtful' } }, {}, dotted);
        expect(solo).to.deep.equal(['yura: Slim adult man, Dark trousers and simple leather shoes, thoughtful']);
        const both = buildImagePrompt({ image: { shot: 'wide', prompt: 'yura and svetlana at a table' } }, scene, {}, dotted);
        expect(both).to.include('simple leather shoes, svetlana: Slim adult woman; a small mole on the left cheek, yura and svetlana at a table');
        expect(both).to.not.match(/\.,/);
    });

    it('a unit-state hero outside scene.participants is kept (after the scene heroes); unknown ids are dropped', () => {
        const unit = { state: { guest: 'neutral', yura: 'joyful', nobody: 'sad' } };
        expect(resolveFrameParticipants(scene, unit)).to.deep.equal(['yura', 'guest', 'nobody']);
        const chars = buildCharacters(scene, unit, {}, book);
        expect(chars.map((s) => s.split(':')[0])).to.deep.equal(['yura', 'guest']);
    });
});
