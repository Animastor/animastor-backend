// ======================================================
// VBook 5 step 4b — part title range over both lines; detector map cache
// ======================================================
// VBOOK_FORMAT_V5 §4.3, §10.4: a part whose title stands on its own line
// («ЧАСТЬ ПЕРВАЯ\nДОРОГА») covers both lines in source_start/end; the detector
// chapter map is an analysis cache (book.json.analysis.structure_map), not
// structure.chapters.

'use strict';

const { expect } = require('chai');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Ajv2020 = require('ajv/dist/2020');

const pages = require('../src/pages.cjs');
const metadata = require('../src/lazy-book/metadata');

describe('VBook 5 step 4b — runtime', () => {
    describe('part title page source range', () => {
        const SRC = 'Пролог\n\nтекст\n\nЧАСТЬ ПЕРВАЯ\n  ДОРОГА\n\nглава';
        const at = SRC.indexOf('ЧАСТЬ ПЕРВАЯ');
        const part = (title, header = 'ЧАСТЬ ПЕРВАЯ') => ({ label: 'ЧАСТЬ', number_text: 'ПЕРВАЯ', title, header_line: header, start_offset: at });

        it('title on its own line → the range covers both lines', () => {
            const [p] = pages.buildBookParts([part('ДОРОГА')], SRC);
            expect(SRC.slice(p.title_page.source_start, p.title_page.source_end)).to.equal('ЧАСТЬ ПЕРВАЯ\n  ДОРОГА');
        });
        it('no title, or a title not on the next line → the header line only', () => {
            for (const title of [null, 'ДРУГОЕ']) {
                const [p] = pages.buildBookParts([part(title)], SRC);
                expect(SRC.slice(p.title_page.source_start, p.title_page.source_end)).to.equal('ЧАСТЬ ПЕРВАЯ');
            }
        });
        it('title inside the header line → the header line only', () => {
            const src = 'ЧАСТЬ ПЕРВАЯ. ДОРОГА\n\nглава';
            const [p] = pages.buildBookParts([{ label: 'ЧАСТЬ', number_text: 'ПЕРВАЯ', title: 'ДОРОГА', header_line: 'ЧАСТЬ ПЕРВАЯ. ДОРОГА', start_offset: 0 }], src);
            expect(src.slice(p.title_page.source_start, p.title_page.source_end)).to.equal('ЧАСТЬ ПЕРВАЯ. ДОРОГА');
        });
    });

    describe('detector map → book.json.analysis.structure_map', () => {
        let dir;
        beforeEach(() => {
            dir = fs.mkdtempSync(path.join(os.tmpdir(), 'v5-map-'));
            fs.writeFileSync(path.join(dir, 'book.json'), JSON.stringify({
                book_id: 'b', title: 'T', structure: { chapters_order: [], chapters: [{ old: true }] },
            }));
        });
        afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
        const read = () => JSON.parse(fs.readFileSync(path.join(dir, 'book.json'), 'utf8'));

        it('written to analysis.structure_map with parts and segments; structure.chapters dropped', () => {
            const chapters = [{ type: 'chapter', start_offset: 0 }];
            metadata.updateBookMetadata(dir, { structure: { chapters, parts: [{ name: 'P' }], segments: [{ start: 0 }] } });
            const b = read();
            expect(b.structure).to.deep.equal({ chapters_order: [] });
            expect(b.analysis.structure_map).to.include.keys('detected_at');
            expect(b.analysis.structure_map).to.deep.include({ chapters, parts: [{ name: 'P' }], segments: [{ start: 0 }] });
            expect(metadata.readStructureMap(b)).to.deep.equal({ chapters, parts: [{ name: 'P' }], segments: [{ start: 0 }] });
        });

        it('readStructureMap reads a book written before 0.10.2 (structure.chapters); none → null', () => {
            expect(metadata.readStructureMap(read())).to.deep.equal({ chapters: [{ old: true }], parts: [], segments: [] });
            expect(metadata.readStructureMap({ structure: { chapters_order: [] } })).to.equal(null);
        });

        it('the bundle schema accepts book.analysis.structure_map', () => {
            const schema = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'schemas', 'vbook-bundle-5.schema.json'), 'utf8'));
            const bm = schema.$defs.bookMeta.properties.analysis;
            const ajv = new Ajv2020({ strict: false });
            expect(ajv.validate(bm, { structure_map: { chapters: [], parts: [], segments: [], detected_at: null } })).to.equal(true);
            expect(ajv.validate(bm, { structure_map: { parts: [] } })).to.equal(false);
        });
    });
});
