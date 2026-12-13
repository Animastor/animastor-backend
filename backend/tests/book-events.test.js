// ======================================================
// «The book was changed» — services/book-events, routes/book/events-routes
// ======================================================
// Contract: animastor-docs 05-frontend/EDITOR_ENTITY_CRUD.md «События книги».
// The real editor routes over real book files, the test Redis (pub/sub and the
// counter), the real book guard shape (401 / 403) in front.

'use strict';

require('./vbook-test-bindings.cjs');
const { expect } = require('chai');
const fs = require('fs');
const http = require('http');
const path = require('path');
const Redis = require('ioredis');

const infraEnv = require('../src/config/infra-env');
const h = require('../../packages/animastor-editor/test/hero-harness.cjs');
const { createBookEvents, changedTargets, channelOf, versionKey } = require('../src/services/book-events.cjs');
const { createBookPersist } = require('../src/services/book-persist.cjs');
const mountEvents = require('../src/routes/book/events-routes.cjs');
const { singleUpload } = require('../src/middleware/input-guard');

const B = 'events_book';
const CH = h.CH1;
const SC = 'sc-00000001';
const TAB = 'tab-aaaaaaaa';
const USER = { 'x-test-user': '1' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function until(check, what, ms = 3000) {
    const end = Date.now() + ms;
    for (;;) {
        const v = await check();
        if (v) return v;
        if (Date.now() > end) throw new Error(`timeout: ${what}`);
        await sleep(10);
    }
}

describe('book events', function () {
    this.timeout(20000);
    let redis, listener, events, routes, t, seen, streams;

    const base = `/api/v1/book/${B}`;
    const book = () => h.bookModule.loadBook(B);

    /** The events a write leaves behind: waits for the first, then a moment for an extra one. */
    async function eventsOf(act) {
        seen.length = 0;
        const result = await act();
        await until(() => seen.length > 0, 'an event');
        await sleep(40);
        return { result, events: seen.slice() };
    }
    const write = (method, url, body, headers = { 'x-client-id': TAB }) => eventsOf(() => t.api(method, url, body, { ...USER, ...headers }));

    /** An SSE client: every line of the stream. */
    function openStream(headers = USER, url = `${base}/events`) {
        return new Promise((resolve, reject) => {
            const req = http.get({ host: '127.0.0.1', port: t.port, path: url, headers }, (res) => {
                const s = { status: res.statusCode, headers: res.headers, text: '', ended: false, close: () => req.destroy() };
                res.setEncoding('utf8');
                res.on('data', (c) => { s.text += c; });
                res.on('end', () => { s.ended = true; });
                res.on('error', () => { s.ended = true; });
                s.data = () => s.text.split('\n').filter((l) => l.startsWith('data: ')).map((l) => JSON.parse(l.slice(6)));
                streams.push(s);
                resolve(s);
            });
            req.on('error', reject);
        });
    }

    before(async () => {
        redis = new Redis(infraEnv.redisOptions());
        listener = redis.duplicate();
        seen = [];
        listener.on('message', (_c, m) => seen.push(JSON.parse(m)));
        await listener.subscribe(channelOf(B));
    });
    after(async () => { listener.disconnect(); await redis.quit(); });

    async function start(opts = {}) {
        await redis.del(versionKey(B));
        streams = [];
        events = createBookEvents({ redis, loadBook: (id) => h.bookModule.loadBook(id), warn: () => {}, ...opts.events });
        t = await h.startHeroServer({
            wrapModel: events.wrapEditorModel,
            mount(app) {
                app.use((req, res, next) => { req.user = req.headers['x-test-user'] ? { userId: req.headers['x-test-user'] } : null; next(); });
                // the order and the answers of backend.cjs: 401 without identity, 403 for somebody else's book
                app.use('/api/v1/book/:bookId', (req, res, next) => {
                    if (!req.user && !req.headers['x-test-guest']) return res.status(401).json({ code: 'login_required' });
                    return req.user && req.user.userId !== '1' ? res.status(403).json({ error: 'Access denied' }) : next();
                });
                app.use('/api/v1', events.clientIdMiddleware);
                app.post('/api/v1/upload-probe', singleUpload('file'), (req, res) => res.json({ client: events.currentClientId() }));
                routes = mountEvents(app, { bookEvents: events, ...opts.routes });
            },
        });
        h.writeBook(t.booksDir, B);
        t.port = Number(new URL(t.base).port);
    }
    async function stop() {
        streams.forEach((s) => s.close());
        routes.closeAll();
        events.close();
        await t.close();
    }

    describe('every write', () => {
        before(() => start());
        after(stop);

        const scenes = `${base}/chapters/${CH}/scenes`;
        const T = (kind, id) => `${kind} ${id}`;
        let pageId; let newScene; let newUnit;
        // [name, request → [method, url, body], changed elements that must be named]
        const WRITES = [
            ['scene fields', () => ['PATCH', `${base}/scene/${CH}/${SC}`, { fields: { scene_title: 'Утро' } }], () => [T('scene', `${CH}/${SC}`)]],
            ['unit fields', () => ['PATCH', `${base}/scene/${CH}/${SC}`, { unit_id: 'iu-00000001', fields: { 'image.prompt': 'p' } }], () => [T('scene', `${CH}/${SC}`)]],
            ['chapter title', () => ['PATCH', `${base}/scene/${CH}/${SC}`, { fields: {}, title: 'Первая' }], () => [T('chapter', CH)]],
            ['book metadata', () => ['PATCH', `${base}/metadata`, { title: 'Другая' }], () => [T('book', B)]],
            ['PUT book', () => ['PUT', base, { ...book(), bible: { country: 'Индия' } }], () => [T('book', B)]],
            ['location fields', () => ['PATCH', `${base}/locations/street`, { fields: { description: 'lane' } }], () => [T('location', 'street')]],
            ['new location', () => ['POST', `${base}/locations`, { id: 'park', name: 'Парк' }], () => [T('location', 'park')]],
            ['location deleted', () => ['DELETE', `${base}/locations/park`], () => [T('location', 'park')]],
            ['new cover', () => ['POST', `${base}/cover`, { title: 'Книга' }], (r) => { pageId = r.body.page.page_id; return [T('page', pageId), T('book', B)]; }],
            ['page fields', () => ['PATCH', `${base}/pages/${pageId}`, { fields: { text: 'Обложка' } }], () => [T('page', pageId)]],
            ['cover deleted', () => ['DELETE', `${base}/cover`], () => [T('page', pageId), T('book', B)]],
            ['new scene', () => ['POST', scenes, {}], (r) => { newScene = r.body.scene_id || r.body.scene.scene_id; return [T('scene', `${CH}/${newScene}`), T('chapter', CH)]; }],
            ['scene deleted', () => ['DELETE', `${scenes}/${newScene}`], () => [T('scene', `${CH}/${newScene}`), T('chapter', CH)]],
            ['new unit', () => ['POST', `${scenes}/${SC}/units`, { text: 'Ещё.' }], (r) => { newUnit = r.body.unit_id || r.body.unit.id; return [T('scene', `${CH}/${SC}`)]; }],
            ['unit deleted', () => ['DELETE', `${scenes}/${SC}/units/${newUnit}`], () => [T('scene', `${CH}/${SC}`)]],
            ['new hero', () => ['POST', `${base}/heroes`, { id: 'ivan', name: 'Иван' }], () => [T('hero', 'ivan')]],
            ['hero fields', () => ['PATCH', `${base}/heroes/ivan`, { fields: { name: 'Ваня' } }], () => [T('hero', 'ivan')]],
            ['hero deleted', () => ['DELETE', `${base}/heroes/ivan`], () => [T('hero', 'ivan')]],
            ['new look', () => ['POST', `${base}/heroes/sveta/looks`, { label: 'Зима', fields: { clothes: 'coat' } }], () => [T('hero', 'sveta')]],
            ['look assigned', () => ['POST', `${base}/looks/assign`, { hero_id: 'yura', look_id: 'coat', chapters: [], scenes: [{ chapter_id: CH, scene_id: SC }] }], () => [T('scene', `${CH}/${SC}`)]],
            ['behaviour', () => ['PATCH', `${base}/behaviour`, { fields: { 'defaults.max_per_scene': 3 } }], () => [T('book', B)]],
        ];
        for (const [name, request, targets] of WRITES) {
            it(`${name}: one event with the changed elements, the client id and a bigger version`, async () => {
                const was = await events.version(B);
                const { result, events: got } = await write(...request());
                expect(result.status, JSON.stringify(result.body)).to.be.within(200, 201);
                expect(got).to.have.length(1);
                expect(got[0]).to.include({ type: 'book_changed', book_id: B, client_id: TAB });
                expect(got[0].version).to.be.above(was);
                expect(got[0].targets.map((x) => T(x.kind, x.id))).to.have.members(targets(result));
                expect(await events.version(B)).to.equal(got[0].version);
            });
        }

        it('full-text/rebuild: an event when the text was replaced, none when nothing was written', async () => {
            await write('PATCH', `${base}/scene/${CH}/${SC}`, { fields: { 'audio.full_text': 'Вручную.' } });
            const url = `${scenes}/${SC}/full-text/rebuild`;
            const { events: got } = await write('POST', url);
            expect(got[0].targets.map((x) => x.kind)).to.deep.equal(['scene']);
            const was = await events.version(B);
            expect((await t.api('POST', url, undefined, USER)).status).to.equal(200);
            await sleep(50);
            expect(await events.version(B)).to.equal(was);
        });

        it('the rev of a target is the rev the element has in the answer', async () => {
            const { result, events: got } = await write('PATCH', `${base}/scene/${CH}/${SC}`, { fields: { scene_title: 'Вечер' } });
            expect(got[0].targets).to.deep.equal([{ kind: 'scene', id: `${CH}/${SC}`, rev: result.body.rev }]);
            const hero = await write('PATCH', `${base}/heroes/sveta`, { fields: { notes: 'x' } });
            expect(hero.events[0].targets[0].rev).to.equal(hero.result.body.rev);
        });

        it('a refused write: no event, the same version', async () => {
            const was = await events.version(B);
            seen.length = 0;
            for (const [url, body] of [
                [`${base}/scene/${CH}/${SC}`, { unit_id: 'iu-00000001', fields: { style: 'noir' } }],
                [`${base}/scene/${CH}/${SC}`, { fields: { style: 'noir' }, if_rev: 999 }],
                [`${base}/heroes/nobody`, { fields: { name: 'x' } }],
            ]) expect((await t.api('PATCH', url, body, USER)).status).to.be.within(400, 409);
            await sleep(50);
            expect(seen).to.deep.equal([]);
            expect(await events.version(B)).to.equal(was);
        });

        it('no header or a malformed one: an event without client_id', async () => {
            for (const headers of [{}, { 'x-client-id': 'short' }, { 'x-client-id': 'bad id with spaces' }]) {
                const { events: got } = await write('PATCH', `${base}/metadata`, { title: `t${JSON.stringify(headers).length}` }, headers);
                expect(got[0]).to.not.have.property('client_id');
            }
        });

        it('the client id survives a multipart upload', async () => {
            const form = new FormData();
            form.append('file', new Blob([Buffer.alloc(300000)]), 'a.png');
            const r = await fetch(`${t.base}/api/v1/upload-probe`, { method: 'POST', body: form, headers: { 'x-client-id': TAB } });
            expect((await r.json()).client).to.equal(TAB);
        });
    });

    describe('writers past the editor model', () => {
        let persist;
        before(async () => {
            await start();
            persist = events.wrapPersist(createBookPersist({
                book: h.bookModule, bookDiff: h.createBookDiff(), bookSync: { reconcileFromDiff: async () => {} },
                sceneAssetsRepo: { bumpSceneVersions: async () => {} }, stampRevs: require('../../packages/animastor-editor/src/index.cjs').stampRevs,
            }));
        });
        after(stop);

        it('the assistant (save): the changed scene, with the client id of the chat request', async () => {
            const next = book();
            next.chapters[0].scenes[0].units[0].text = 'Ассистент.';
            const { events: got } = await eventsOf(() => new Promise((resolve, reject) => {
                events.clientIdMiddleware({ headers: { 'x-client-id': TAB } }, null, () => persist.save(B, next, { tag: 'ASSISTANT' }).then(resolve, reject));
            }));
            expect(got).to.have.length(1);
            expect(got[0]).to.deep.include({ client_id: TAB, targets: [{ kind: 'scene', id: `${CH}/${SC}`, rev: 1 }] });
        });

        it('an import and a bootstrap window (syncNew, sync): news to everybody', async () => {
            const asTab = (fn) => new Promise((resolve, reject) => { events.clientIdMiddleware({ headers: { 'x-client-id': TAB } }, null, () => fn().then(resolve, reject)); });
            const first = await eventsOf(() => asTab(() => persist.syncNew(B, book())));
            expect(first.events[0].targets).to.deep.equal([{ kind: 'book', id: B, rev: null }]);
            expect(first.events[0]).to.not.have.property('client_id');
            const before = book();
            const after = book();
            after.chapters[1].scenes[0].scene_title = 'Окно';
            const second = await eventsOf(() => asTab(() => persist.sync(B, before, after)));
            expect(second.events[0].targets.map((x) => x.id)).to.deep.equal([`${h.CH2}/sc-00000003`]);
            expect(second.events[0]).to.not.have.property('client_id');
        });
    });

    describe('the end of a generation command', () => {
        const rows = { done1: { book_id: B, status: 'active' } };
        let reads = 0;
        before(() => start({ events: { commandRow: async (id) => { reads += 1; return rows[id] || null; } } }));
        after(stop);

        it('announced once, when the command is no longer active; a burst is one read', async () => {
            seen.length = 0;
            for (let i = 0; i < 5; i++) events.onProgress({ book_id: B, command_id: 'done1' });
            await sleep(450);
            expect([reads, seen.length]).to.deep.equal([1, 0]); // still active
            rows.done1.status = 'done';
            events.onProgress({ book_id: B, command_id: 'done1' });
            await until(() => seen.length > 0, 'the end');
            events.onProgress({ book_id: B, command_id: 'done1' });
            await sleep(450);
            expect(seen).to.have.length(1);
            expect(seen[0].targets).to.deep.equal([{ kind: 'generation', id: 'done1', rev: null }]);
        });
    });

    describe('GET /book/:bookId/version and /events', () => {
        before(() => start({ routes: { heartbeatMs: 60, maxStreamMs: 60000 } }));
        after(stop);

        it('no identity → 401, a guest → 401, somebody else\'s book → 403, a bad id → 400', async () => {
            for (const sub of ['version', 'events']) {
                expect((await t.api('GET', `${base}/${sub}`)).status, sub).to.equal(401);
                expect((await t.api('GET', `${base}/${sub}`, undefined, { 'x-test-guest': '1' })).status, sub).to.equal(401);
                expect((await t.api('GET', `${base}/${sub}`, undefined, { 'x-test-user': '2' })).status, sub).to.equal(403);
                expect((await t.api('GET', `/api/v1/book/..%2Fetc/${sub}`, undefined, USER)).status, sub).to.equal(400);
            }
            expect(events.subscriberCount(B)).to.equal(0);
        });

        it('version: a number, the same without writes, bigger after each one', async () => {
            const get = async () => (await t.api('GET', `${base}/version`, undefined, USER)).body.version;
            const v = [await get(), await get()];
            expect(v[0]).to.be.a('number');
            expect(v[1]).to.equal(v[0]);
            for (const n of [1, 2]) { await write('PATCH', `${base}/metadata`, { title: `v${n}` }); v.push(await get()); }
            expect(v[2]).to.be.above(v[1]);
            expect(v[3]).to.be.above(v[2]);
        });

        it('version keeps growing after Redis lost the counter', async () => {
            const was = await events.version(B);
            await redis.del(versionKey(B));
            await write('PATCH', `${base}/metadata`, { title: 'after loss' });
            expect(await events.version(B)).to.be.above(was);
        });

        it('a stream: ready with the version, events of every client, heartbeats; not of another book', async () => {
            const s = await openStream();
            expect(s.status).to.equal(200);
            expect(s.headers).to.include({ 'content-type': 'text/event-stream', 'x-accel-buffering': 'no', 'cache-control': 'no-store' });
            await until(() => s.data().length === 1, 'ready');
            expect(s.data()[0]).to.deep.equal({ type: 'ready', version: await events.version(B) });
            await events.publish('another_book', [{ kind: 'book', id: 'another_book', rev: null }]);
            await write('PATCH', `${base}/metadata`, { title: 'через поток' });
            await until(() => s.data().length > 1, 'the event');
            expect(s.data()[1]).to.deep.equal(seen[0]);
            await until(() => s.text.split(': ping').length > 3, 'heartbeats');
            expect(s.data()).to.have.length(2);
            await redis.del(versionKey('another_book'));
        });

        it('the production heartbeat is 25 s', () => { expect(mountEvents.HEARTBEAT_MS).to.equal(25000); });

        it('a closed connection is unsubscribed', async () => {
            const had = events.subscriberCount(B);
            const s = await openStream();
            await until(() => events.subscriberCount(B) === had + 1, 'subscribed');
            s.close();
            await until(() => events.subscriberCount(B) === had, 'unsubscribed');
        });

        it('a restored Redis subscription: every client gets the version again', async () => {
            const s = await openStream();
            await until(() => s.data().length === 1, 'ready');
            const clients = (await redis.client('LIST', 'TYPE', 'pubsub')).split('\n').filter((l) => / psub=1 /.test(l));
            for (const l of clients) await redis.client('KILL', 'ID', /^id=(\d+)/.exec(l)[1]);
            await until(() => s.data().length === 2, 'ready again');
            expect(s.data()[1].type).to.equal('ready');
            await write('PATCH', `${base}/metadata`, { title: 'после обрыва' });
            await until(() => s.data().some((d) => d.type === 'book_changed'), 'events go on');
        });

        it('shutdown ends the open streams', async () => {
            const s = await openStream();
            routes.closeAll();
            await until(() => s.ended, 'ended');
            expect(events.subscriberCount(B)).to.equal(0);
        });
    });

    describe('Redis is away', () => {
        let dead;
        const warnings = [];
        before(async () => {
            dead = new Redis({ host: '127.0.0.1', port: 9, lazyConnect: true, maxRetriesPerRequest: 0, enableOfflineQueue: false, retryStrategy: () => null });
            dead.on('error', () => {});
            await start({ events: { redis: dead, warn: (m) => warnings.push(m) } });
        });
        after(async () => { await stop(); dead.disconnect(); });

        it('the write still succeeds; version and events answer 503', async () => {
            const r = await t.api('PATCH', `${base}/metadata`, { title: 'без Redis' }, USER);
            expect(r.status).to.equal(200);
            expect(JSON.parse(fs.readFileSync(path.join(t.bookDir(B), 'book.json'), 'utf8')).title).to.equal('без Redis');
            await until(() => warnings.some((m) => /not published/.test(m)), 'a warning');
            for (const sub of ['version', 'events']) expect((await t.api('GET', `${base}/${sub}`, undefined, USER)).status, sub).to.equal(503);
        });
    });

    it('changedTargets: nothing changed → []; no book to compare, or too much changed → the whole book', () => {
        const mk = (n) => ({ manifest: { book_id: 'x' }, chapters: [{ chapter_id: 'c', scenes: Array.from({ length: 150 }, (_, i) => ({ scene_id: `s${i}`, n })) }] });
        const whole = [{ kind: 'book', id: 'x', rev: null }];
        expect(changedTargets('x', mk(1), mk(1))).to.deep.equal([]);
        expect(changedTargets('x', mk(1), mk(2))).to.deep.equal(whole);
        expect(changedTargets('x', null, mk(2))).to.deep.equal(whole);
    });
});
