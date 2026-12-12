// ======================================================
// ai_chat_sessions — session list for the history dialog
// ======================================================
// reports/2026-12-12/assistant-chat-history-fix.md §3, §6:
//   - order by updated_at DESC (the chat the user just used comes first);
//   - hide sessions with 0 messages (a session created before its first turn
//     must not shadow the real history; the row stays in the DB);
//   - preview = first ~40 chars of the first user message;
//   - mode follows the last turn.

const { expect } = require('chai');
const { query } = require('../src/storage/postgres/database');
const { runMigrations } = require('../src/storage/postgres/schema');
const sessionRepo = require('../src/storage/postgres/repositories/chat-session-repo');

describe('ai_chat_sessions — history list', () => {
    const bookId = `chat-list-book-${Date.now()}`;
    const ids = ['old', 'empty', 'last'].map((tag) => `chat-list-${tag}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    const [oldId, emptyId, lastId] = ids;
    const longFirst = 'Please rename the hero and check every scene of chapter one.';

    before(async () => {
        await runMigrations();
        // old non-empty session (2 messages)
        await sessionRepo.createSession({
            id: oldId, book_id: bookId, mode: 'conversation', topic_id: 'book',
            messages: [
                { role: 'user', content: 'Who is Yura?', timestamp: 1 },
                { role: 'assistant', content: 'The hero.', timestamp: 2 },
            ],
            created_at: 1000, updated_at: 1000,
        });
        // empty session created later (old client: created on page open / "+")
        await sessionRepo.createSession({
            id: emptyId, book_id: bookId, mode: 'conversation', topic_id: 'book',
            messages: [], created_at: 2000, updated_at: 2000,
        });
        // the session the user actually talked in last
        await sessionRepo.createSession({
            id: lastId, book_id: bookId, mode: 'conversation', topic_id: 'book',
            messages: [
                { role: 'assistant', content: 'Hi.', timestamp: 3 },
                { role: 'user', content: longFirst, timestamp: 4 },
                { role: 'assistant', content: 'Done.', timestamp: 5 },
            ],
            created_at: 1500, updated_at: 3000,
        });
    });

    after(async () => {
        await query('DELETE FROM ai_chat_sessions WHERE id = ANY($1)', [ids]);
    });

    it('hides empty sessions and orders by updated_at DESC', async () => {
        const rows = await sessionRepo.listSessionsForBook(bookId);
        expect(rows.map((r) => r.id)).to.deep.equal([lastId, oldId]);
        expect(rows.every((r) => r.message_count > 0)).to.equal(true);
    });

    it('preview is the first user message, cut to 40 chars', async () => {
        const rows = await sessionRepo.listSessionsForBook(bookId);
        const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
        expect(byId[oldId].preview).to.equal('Who is Yura?');
        expect(byId[lastId].preview).to.equal(longFirst.slice(0, 40));
        expect(byId[lastId].preview.length).to.equal(40);
    });

    it('an empty session does not hide an older non-empty one (repeat entry)', async () => {
        // Simulates a second entry: the client gets the same non-empty list,
        // so it opens the real history instead of showing an empty chat.
        const rows = await sessionRepo.listSessionsForBook(bookId);
        expect(rows[0].id).to.equal(lastId);
        expect(rows[0].message_count).to.equal(3);
    });

    it('setMessages updates updated_at and follows the last turn mode', async () => {
        const msgs = [{ role: 'user', content: 'Edit the passport', timestamp: 6 }];
        await sessionRepo.setMessages(oldId, msgs, 5000, 'edit');
        const row = await sessionRepo.getSession(oldId);
        expect(Number(row.updated_at)).to.equal(5000);
        expect(row.mode).to.equal('edit');
        // a call without a mode keeps the stored one
        await sessionRepo.setMessages(oldId, msgs, 6000);
        expect((await sessionRepo.getSession(oldId)).mode).to.equal('edit');
        // and the edited session is now first
        const rows = await sessionRepo.listSessionsForBook(bookId);
        expect(rows[0].id).to.equal(oldId);
    });
});
