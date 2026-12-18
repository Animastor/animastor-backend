// passport.provenance.clothes quotes the sentence about the CLOTHES, not the
// appearance quote («За пределами алгоритмов», 18.12.2026: yura / svetlana had
// provenance.clothes.quote = the appearance sentence).
'use strict';

const { expect } = require('chai');
const { resolveImaginedPassports } = require('../src/tasks/character-analyzer');

const SOURCE = [
    'Глава 1. Шум', '',
    'Юре было около тридцати лет. Среднего роста, спортивного телосложения, с короткими светло-русыми волосами, голубыми глазами и открытым доброжелательным лицом. Он носил простую тёмно-серую куртку без лишних деталей, а за левым ухом у него, как почти у всех, светилась тонкая голубая полоска интерфейса.', '',
    'Ей было около двадцати восьми лет. Стройная, с русыми волосами до плеч, серо-голубыми глазами и светлой кожей, она сочетала естественную красоту, доброжелательность и внутреннюю собранность. Одевалась просто и практично: свободный свитер песочного цвета, светлые брюки. Её интерфейс почти всегда был погашен.',
    '', '— Что это? — спросил Юра.', '— Тишина, — ответила Светлана.',
].join('\n');

const YURA_Q = 'Юре было около тридцати лет. Среднего роста, спортивного телосложения, с короткими светло-русыми волосами, голубыми глазами и открытым доброжелательным лицом.';
const YURA_CQ = 'Он носил простую тёмно-серую куртку без лишних деталей';
const SVETA_Q = 'Ей было около двадцати восьми лет. Стройная, с русыми волосами до плеч, серо-голубыми глазами и светлой кожей';
const SVETA_CQ = 'Одевалась просто и практично: свободный свитер песочного цвета, светлые брюки.';

function ports(answer) {
    return {
        callAI: async () => answer,
        logConversation: async () => {}, updateSession: async () => {},
        createStep: async () => ({ step_id: 'st' }), completeStep: async () => {}, failStep: async () => {},
        imaginedPassportsMessage: 'imagined', prompt: (name) => `PROMPT:${name}`, fillLang: (t) => t,
    };
}

const candidates = [
    { id: 'yura', name: 'Юра', role: 'protagonist', appearance: null },
    { id: 'svetlana', name: 'Светлана', role: 'supporting', appearance: null },
];
const input = () => ({ candidates, described: [], windowText: SOURCE, windowStart: 0, sourceText: SOURCE, chapterMap: null, book: { language: 'ru' }, sessionId: 's' });

describe('passport provenance: clothes quote their own sentence', function () {
    this.timeout(10000);
    let quiet;
    beforeEach(() => { quiet = { log: console.log, warn: console.warn }; console.log = () => {}; console.warn = () => {}; });
    afterEach(() => { console.log = quiet.log; console.warn = quiet.warn; });

    it('clothes_quote found in the text → provenance.clothes cites it', async () => {
        const res = await resolveImaginedPassports(input(), ports({ heroes: [
            { name: 'Юра', appearance: 'About thirty, athletic build. A thin blue interface strip glows behind his left ear.', clothes: 'Simple dark grey jacket.', video_tokens: ['blue interface strip behind left ear'], quote: YURA_Q, clothes_quote: YURA_CQ },
            { name: 'Светлана', appearance: 'About twenty-eight, slim; the interface strip behind her ear is almost always off.', clothes: 'Loose sand-coloured sweater, light trousers.', video_tokens: ['dark interface strip behind ear'], quote: SVETA_Q, clothes_quote: SVETA_CQ },
        ] }));
        const by = Object.fromEntries(res.heroes.map((h) => [h.id, h]));
        expect(by.yura.passport_provenance.appearance.quote).to.equal(YURA_Q);
        expect(by.yura.passport_provenance.clothes).to.deep.equal({ origin: 'text', basis: 'explicit', quote: YURA_CQ, source_offset: SOURCE.indexOf(YURA_CQ) });
        expect(by.svetlana.passport_provenance.clothes).to.deep.equal({ origin: 'text', basis: 'explicit', quote: SVETA_CQ, source_offset: SOURCE.indexOf(SVETA_CQ) });
        expect(by.svetlana.passport_provenance.clothes.quote).to.not.equal(by.svetlana.passport_provenance.appearance.quote);
        expect(by.svetlana).to.not.have.property('clothes_quote');
    });

    it('no clothes_quote, or one not in the text → the appearance quote, as before (one sentence may describe both)', async () => {
        const res = await resolveImaginedPassports(input(), ports({ heroes: [
            { name: 'Юра', appearance: 'About thirty.', clothes: 'Simple dark grey jacket.', quote: YURA_Q },
            { name: 'Светлана', appearance: 'About twenty-eight.', clothes: 'Loose sweater.', quote: SVETA_Q, clothes_quote: 'такой фразы в тексте нет' },
        ] }));
        for (const h of res.heroes) {
            expect(h.passport_provenance.clothes).to.deep.equal(h.passport_provenance.appearance);
        }
    });

    it('a described character (appearance_quote) gets the clothes_quote too', async () => {
        const described = [{ id: 'yura', name: 'Юра', role: 'protagonist', appearance: 'About thirty.', clothes: 'Dark grey jacket.', appearance_quote: YURA_Q, clothes_quote: YURA_CQ }];
        const res = await resolveImaginedPassports({ ...input(), candidates: [], described, newIds: ['yura'] }, ports({ heroes: [] }));
        const yura = res.described.find((c) => c.id === 'yura');
        expect(yura.passport_provenance.clothes.quote).to.equal(YURA_CQ);
        expect(yura.passport_provenance.appearance.quote).to.equal(YURA_Q);
    });
});
