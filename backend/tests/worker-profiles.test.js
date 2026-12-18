// IMAGE_REFERENCES §8.1 (Р1, Р4 изменено 18.12.2026): the install profiles a worker reports
// (worker 3.1.0 → gpu-hub v0.4.12 → claim / beacon) and «is there a node for references» of a
// book's lane. PG of the TEST stack (test-db-safety).

'use strict';

const { expect } = require('chai');
const crypto = require('crypto');

const EDIT = 'image/qwen-image-edit';

describe('workers.capabilities — reported profiles (IMAGE_REFERENCES §8.1)', function () {
    this.timeout(30000);
    const { query } = require('../src/storage/postgres/database');
    const { runMigrations } = require('../src/storage/postgres/schema');
    const repo = require('../src/storage/postgres/repositories/worker-repo');
    const stamp = `wp${Date.now().toString(36)}`;
    let userId; let ws; let otherWs;
    const workers = [];

    async function worker(over = {}) {
        const o = { workspaceId: ws, type: 'image', mode: 'private', ...over };
        const id = (await query(`INSERT INTO workers (workspace_id, name, worker_type, mode, token_hash, created_by)
                                 VALUES ($1, $2, $3, $4, $5, $6) RETURNING worker_id`,
        [o.mode === 'system' ? null : o.workspaceId, `w-${workers.length}`, o.type, o.mode, `th-${stamp}-${workers.length}`, userId])).rows[0].worker_id;
        workers.push(id);
        return id;
    }
    const caps = async (id) => (await query('SELECT capabilities FROM workers WHERE worker_id = $1', [id])).rows[0].capabilities;

    before(async () => {
        await runMigrations();
        userId = (await query(`INSERT INTO users (username, password_hash) VALUES ($1, 'x') RETURNING user_id`, [`u-${stamp}`])).rows[0].user_id;
        ws = (await query(`INSERT INTO workspaces (name, type, owner_user_id) VALUES ($1, 'personal', $2) RETURNING id`, [`w-${stamp}`, userId])).rows[0].id;
        otherWs = (await query(`INSERT INTO workspaces (name, type, owner_user_id) VALUES ($1, 'personal', $2) RETURNING id`, [`o-${stamp}`, userId])).rows[0].id;
    });
    after(async () => {
        await query('DELETE FROM share_policies WHERE worker_id = ANY($1::uuid[])', [workers]);
        await query('DELETE FROM workers WHERE worker_id = ANY($1::uuid[])', [workers]);
        await query('DELETE FROM workspaces WHERE id = ANY($1::uuid[])', [[ws, otherWs]]);
        await query('DELETE FROM users WHERE user_id = $1', [userId]);
    });

    it('recordProfiles: the last list + every profile ever seen; written only on a change', async () => {
        const id = await worker();
        expect(await repo.recordProfiles(id, [EDIT, 'image/qwen-image', EDIT])).to.equal(true);
        expect(await caps(id)).to.deep.include({ profiles: ['image/qwen-image', EDIT], profiles_seen: ['image/qwen-image', EDIT] });
        expect(await repo.recordProfiles(id, ['image/qwen-image', EDIT]), 'the same list → no write').to.equal(false);
        expect(await repo.recordProfiles(id, ['image/qwen-image'])).to.equal(true);
        const c = await caps(id);
        expect(c.profiles).to.deep.equal(['image/qwen-image']);
        expect(c.profiles_seen, 'once seen stays seen').to.deep.equal(['image/qwen-image', EDIT]);
        expect(await repo.recordProfiles(id, [])).to.equal(true);
        expect((await caps(id)).profiles).to.deep.equal([]);
    });

    it('hasProfileWorkerForLane — private: a worker of THIS workspace that once reported it, online or not; not revoked', async () => {
        const lane = { kind: 'private', workspace_id: otherWs };
        expect(await repo.hasProfileWorkerForLane(lane, 'image', EDIT)).to.equal(false);
        const plain = await worker({ workspaceId: otherWs });
        await repo.recordProfiles(plain, ['image/qwen-image']);
        expect(await repo.hasProfileWorkerForLane(lane, 'image', EDIT), 'only qwen-image').to.equal(false);
        const edit = await worker({ workspaceId: otherWs });
        await repo.recordProfiles(edit, [EDIT]);
        await repo.recordProfiles(edit, []);                     // dropped it later: still seen
        await query(`UPDATE workers SET status = 'offline', last_seen = 0 WHERE worker_id = $1`, [edit]);
        expect(await repo.hasProfileWorkerForLane(lane, 'image', EDIT), 'offline counts').to.equal(true);
        expect(await repo.hasProfileWorkerForLane({ kind: 'private', workspace_id: crypto.randomUUID() }, 'image', EDIT), 'another workspace').to.equal(false);
        expect(await repo.hasProfileWorkerForLane(lane, 'video', EDIT), 'another type').to.equal(false);
        await query('UPDATE workers SET revoked_at = 1 WHERE worker_id = $1', [edit]);
        expect(await repo.hasProfileWorkerForLane(lane, 'image', EDIT), 'revoked').to.equal(false);
    });

    it('hasProfileWorkerForLane — system: system / share workers; a private one only with an active public share and sharing on', async () => {
        const lane = { kind: 'system' };
        const before = await repo.hasProfileWorkerForLane(lane, 'image', EDIT);
        const priv = await worker();
        await repo.recordProfiles(priv, [EDIT]);
        await query(`INSERT INTO share_policies (worker_id, workspace_id, scope_kind, starts_at) VALUES ($1, $2, 'public', 0)`, [priv, ws]);
        expect(await repo.hasProfileWorkerForLane(lane, 'image', EDIT, { shareEnabled: true })).to.equal(true);
        if (!before) expect(await repo.hasProfileWorkerForLane(lane, 'image', EDIT, { shareEnabled: false }), 'sharing off').to.equal(false);
        const sys = await worker({ mode: 'system' });
        await repo.recordProfiles(sys, [EDIT]);
        expect(await repo.hasProfileWorkerForLane(lane, 'image', EDIT, { shareEnabled: false })).to.equal(true);
    });

    it('hasProfileWorkerForLane — policy: the worker of that share policy, sharing on', async () => {
        const w = await worker();
        await repo.recordProfiles(w, [EDIT]);
        const pol = (await query(`INSERT INTO share_policies (worker_id, workspace_id, scope_kind, starts_at) VALUES ($1, $2, 'users', 0) RETURNING policy_id`, [w, ws])).rows[0].policy_id;
        expect(await repo.hasProfileWorkerForLane({ kind: 'policy', policy_id: pol }, 'image', EDIT, { shareEnabled: true })).to.equal(true);
        expect(await repo.hasProfileWorkerForLane({ kind: 'policy', policy_id: pol }, 'image', EDIT, { shareEnabled: false })).to.equal(false);
        expect(await repo.hasProfileWorkerForLane({ kind: 'policy', policy_id: crypto.randomUUID() }, 'image', EDIT, { shareEnabled: true })).to.equal(false);
    });
});

describe('image/image-path — the actual path of a book (no PG)', () => {
    const { createImagePath, REFERENCE_PROFILE, NO_REFERENCE_WORKER } = require('../src/image/image-path');
    const make = (has, o = {}) => {
        const calls = [];
        const p = createImagePath({
            mode: async () => o.mode || 'draft',
            workspaceOf: async () => 'ws-1',
            laneFor: async (wsId, type) => { calls.push(['lane', wsId, type]); return { kind: 'private', workspace_id: wsId }; },
            hasProfileWorker: async (lane, type, profile, opts) => { calls.push(['has', lane.kind, type, profile, opts.shareEnabled]); return has(); },
            shareEnabled: () => true,
            cacheMs: o.cacheMs,
        });
        return { p, calls };
    };

    it('a node for references → reference + the mode; none → passport + no_reference_worker', async () => {
        expect(await make(() => true).p.imagePath('b')).to.deep.equal({ image_profile: 'reference', image_reference_mode: 'draft', reason: null });
        const { p, calls } = make(() => false);
        expect(await p.imagePath('b')).to.deep.equal({ image_profile: 'passport', image_reference_mode: 'draft', reason: NO_REFERENCE_WORKER });
        expect(calls).to.deep.equal([['lane', 'ws-1', 'image'], ['has', 'private', 'image', REFERENCE_PROFILE, true]]);
    });

    it('cached per book for a few seconds; clear() drops it', async () => {
        let has = false;
        const { p, calls } = make(() => has);
        await p.imagePath('b'); has = true;
        expect((await p.imagePath('b')).reason).to.equal(NO_REFERENCE_WORKER);
        expect(calls.filter((c) => c[0] === 'has')).to.have.length(1);
        p.clear();
        expect((await p.imagePath('b')).image_profile).to.equal('reference');
    });
});
