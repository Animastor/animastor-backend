// ======================================================
// TXT import — Cyrillic file name (regression)
// ======================================================
// Live check 2026-11-29 §4.2: a TXT uploaded as
// «За пределами алгоритмов.txt» (curl multipart) was refused with
// 400 {"error":"invalid book id"} and `[UNIFIED-IMPORT] refused:
// INVALID_BOOK_ID`. Two causes, both covered here:
//   1. multipart part headers are decoded as latin1 by busboy/multer, so the
//      UTF-8 bytes of the name arrived as mojibake;
//   2. generateBookId() turned the mangled title into an empty slug and
//      produced `_<ms>`, which BOOK_ID_RE rejects (leading `_`).
// The name below is exactly the one from the live check.

'use strict';

require('./vbook-test-bindings.cjs');
const { expect } = require('chai');
const express = require('express');
const fs = require('fs');
const os = require('os');
const path = require('path');

const config = require('../src/config/runtime-config');
const { configureBooksRoot } = require('@animastor/vbook-runtime/books-root');
const { isValidBookId } = require('@animastor/vbook-runtime/safe-paths');
const lazyBook = require('../src/book/lazy-book');
const { decodeUploadFilename } = require('../src/middleware/input-guard');
const registerImportRoutes = require('../src/routes/book/import-routes.cjs');

const CYRILLIC_NAME = 'За пределами алгоритмов.txt';
const CYRILLIC_TITLE = 'За пределами алгоритмов';
const TEXT = 'За пределами алгоритмов. Глава первая. Текст для проверки импорта.';

describe('TXT import — Cyrillic file name', function () {
    this.timeout(20000);

    let sandbox;
    let savedBooksDir;
    let server;
    let port;
    const registeredSources = [];

    before(async () => {
        sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'cyrillic-import-'));
        savedBooksDir = config.BOOKS_DIR;
        config.BOOKS_DIR = path.join(sandbox, 'books');
        fs.mkdirSync(config.BOOKS_DIR, { recursive: true });
        configureBooksRoot(() => config.BOOKS_DIR);

        const deps = {
            utils: { log: () => {} },
            config: {},
            audio: null, image: null, video: null,
            book: {
                collectScenes: () => [],
                extractBookBundle: () => { throw new Error('not vbook'); },
                buildBookFromBundle: () => ({}),
                loadBook: () => null,
                resetBook: async () => {},
                saveBookBundle: () => {},
            },
            storage: { postgres: { query: async () => ({ rows: [] }) } },
            txtImporter: {
                decodeTxtBuffer: (buf) => ({ text: buf.toString('utf8'), encoding: 'utf8', warnings: [], error: null }),
            },
            lazyBook,
            genSessionRepo: { markFirstWindowCompleted: async () => {} },
            bookSourceRepo: {
                findOwnedByHash: async () => [],
                findByBookId: async () => null,
                deleteByBookId: async () => {},
                registerSource: async (hash, filename, size, bookId, sourceType) => {
                    registeredSources.push({ hash, filename, size, bookId, sourceType });
                },
            },
            // no workspace: dedup has nothing to scope against and creates a new book
            workspaceOwnership: {
                defaultWorkspace: async () => null,
                resolveWorkspaceForBook: async () => {},
            },
            placeholderAudio: { ensureAllPlaceholderAudio: async () => ({ created: 0, skipped: 0 }) },
            layerConfig: null, genScope: null,
            saveChunk: async () => {}, getChunk: null, getAllChunks: async () => [],
            getBookWindowStatus: null, recoverChunksFromDisk: async () => [],
            cleanupService: null, bookDiff: null, windowGenerator: null,
            iuRepo: null, cleanBookRedisKeys: null,
            buildIdsOfOtherBooks: async () => [],
        };

        const app = express();
        app.use((req, _res, next) => { req.user = { user_id: 'cyrillic-filename-test' }; next(); });
        registerImportRoutes(app, null, deps);

        await new Promise((resolve) => {
            server = app.listen(0, '127.0.0.1', () => { port = server.address().port; resolve(); });
        });
    });

    after(async () => {
        if (server) await new Promise((r) => server.close(r));
        config.BOOKS_DIR = savedBooksDir;
        configureBooksRoot(() => config.BOOKS_DIR);
        if (sandbox) fs.rmSync(sandbox, { recursive: true, force: true });
    });

    it('imports «За пределами алгоритмов.txt» and keeps the decoded name', async () => {
        const fd = new FormData();
        fd.append('file', new Blob([TEXT], { type: 'text/plain' }), CYRILLIC_NAME);

        const res = await fetch(`http://127.0.0.1:${port}/api/v1/book/import`, {
            method: 'POST',
            body: fd,
        });
        const body = await res.json();

        expect(res.status, JSON.stringify(body)).to.equal(200);
        expect(body.format).to.equal('txt');
        expect(body.title).to.equal(CYRILLIC_TITLE);
        expect(body.book_id).to.be.a('string');
        expect(isValidBookId(body.book_id), body.book_id).to.equal(true);
        expect(body.book_id).to.match(/^за_пределами_алгоритмов_\d+$/);

        // The name is stored decoded, both in the manifest and in book_source.
        const manifest = JSON.parse(fs.readFileSync(
            lazyBook.getManifestPath(lazyBook.getBookDir(body.book_id)), 'utf8'
        ));
        expect(manifest.import_meta.original_filename).to.equal(CYRILLIC_NAME);
        const bookMeta = JSON.parse(fs.readFileSync(
            lazyBook.getBookMetaPath(lazyBook.getBookDir(body.book_id)), 'utf8'
        ));
        expect(bookMeta.title).to.equal(CYRILLIC_TITLE);
        const registered = registeredSources.find((s) => s.bookId === body.book_id);
        expect(registered, 'book_source registered').to.be.an('object');
        expect(registered.filename).to.equal(CYRILLIC_NAME);
    });

    it('decodes raw UTF-8 names and leaves genuine latin1 names alone', () => {
        // what busboy produced before the fix: UTF-8 bytes read as latin1
        expect(decodeUploadFilename(CYRILLIC_NAME)).to.equal(CYRILLIC_NAME);
        expect(decodeUploadFilename(Buffer.from(CYRILLIC_NAME, 'utf8').toString('latin1')))
            .to.equal(CYRILLIC_NAME);
        // ASCII and real latin1 text stay untouched
        expect(decodeUploadFilename('plain.txt')).to.equal('plain.txt');
        expect(decodeUploadFilename('caf\xe9.txt')).to.equal('caf\xe9.txt');
        expect(decodeUploadFilename('')).to.equal('');
        expect(decodeUploadFilename(undefined)).to.equal(undefined);
    });
});
