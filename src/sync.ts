import { createHmac } from 'node:crypto';
import type { Account, Accounts } from './accounts.ts';
import type { Database, Transaction } from './database.ts';
import type { Twitter, Post } from './twitter.ts';
import { createActivity, quotedNote } from './activityPub.ts';
import { allowedMedia, mediaKey } from './media.ts';

const minute = 60_000;
export const retention = 7 * 86400_000;

export function pollInterval(idle: number) {
    if (idle < 60 * minute) return 5 * minute;
    if (idle < 24 * 60 * minute) return 15 * minute;
    if (idle < 30 * 24 * 60 * minute) return 60 * minute;
    return 360 * minute;
}

type Quote = ReturnType<typeof quotedNote>;
type SyncMode = { kind: 'backfill' } | { kind: 'poll'; lastActive: number };

export function createSync(db: Database, transaction: Transaction, accounts: Accounts, twitter: Twitter) {
    const { actorId, resolve, optedOut, optOut, accountById } = accounts;

    const backfills = new Map<string, Promise<void>>();

    async function backfill(account: Account) {
        const pending = backfills.get(account.id);
        if (pending) return pending;

        const now = Date.now();
        const previous = db.prepare('SELECT refreshed FROM backfills WHERE account=?').get(account.id);
        if (previous) {
            if (now - Number(previous.refreshed) < 15 * minute) return;
            if (db.prepare('SELECT 1 FROM polling WHERE account=?').get(account.id)) return;
        }

        const task = syncAccount(account, now, { kind: 'backfill' })
            .finally(() => backfills.delete(account.id));
        backfills.set(account.id, task);
        await task;
    }

    function nextWake() {
        const row = db.prepare(`SELECT min(wake) AS wake FROM (
            SELECT min(due) AS wake FROM polling
            UNION ALL SELECT min(due) FROM deliveries d WHERE NOT EXISTS (
                SELECT 1 FROM deliveries p WHERE p.account=d.account AND p.sender=d.sender AND p.seq<d.seq
            )
            UNION ALL SELECT min(published)+${retention} FROM posts
        )`).get();
        return row?.wake == null ? null : Number(row.wake);
    }

    async function poll(now = Date.now()) {
        db.prepare('DELETE FROM posts WHERE published<=?').run(now - retention);
        const active = db.prepare('SELECT * FROM polling WHERE due<=? ORDER BY due LIMIT 12').all(now);
        for (const row of active) {
            const account = accountById(String(row.account));
            if (!account) continue;
            try {
                await syncAccount(account, now, { kind: 'poll', lastActive: Number(row.lastActive) });
            } catch (error) {
                const delay = Math.min(360, 10 * 2 ** Number(row.failures));
                db.prepare('UPDATE polling SET due=?, failures=failures+1 WHERE account=?')
                    .run(now + delay * minute, account.id);
                console.error('X poll failed', account.handle, error);
            }
        }
    }

    async function resolveQuotes(account: Account, posts: Post[]) {
        const quotes = new Map<string, Quote>();
        for (const post of posts) {
            const quote = post.quote;
            if (!quote || optedOut(quote.authorId)) continue;
            if (db.prepare('SELECT 1 FROM posts WHERE account=? AND post=?').get(account.id, post.id)) continue;
            try {
                const source = await resolve(quote.handle.toLowerCase());
                if (source?.id !== quote.authorId) continue;
                const author = accountById(source.id);
                if (!author) continue;
                const key = createHmac('sha256', author.signingKey).update(`quote:${quote.id}`).digest('base64url');
                const actor = actorId(author.id);
                quotes.set(post.id, quotedNote(actor, `${actor}/quotes/${key}`, quote));
            } catch {
                console.warn('Quote source unavailable', quote.id);
            }
        }
        return quotes;
    }

    function storePost(account: Account, post: Post, deliveryStart: number, resolvedQuote?: Quote) {
        const actor = actorId(account.id);
        const sources = post.media.filter(item => allowedMedia(item.url));
        const media = sources.map(item => ({ ...item, url: `${actor}/media/${mediaKey(item.url)}` }));
        const quote = post.quote && !optedOut(post.quote.authorId) ? post.quote : undefined;
        const note = quote && resolvedQuote;
        // Stamp live Notes once, before fan-out. Keep X time for history, retention and follow eligibility.
        const published = post.published >= deliveryStart ? Date.now() : post.published;
        const body = JSON.stringify(createActivity(actor, { ...post, published, media, quote }, note?.id));
        const inserted = db.prepare('INSERT OR IGNORE INTO posts VALUES(?,?,?,?)')
            .run(account.id, post.id, post.published, body);
        if (!inserted.changes) return;
        if (note && quote) {
            db.prepare('INSERT INTO quotedNotes VALUES(?,?,?,?,?)')
                .run(account.id, post.id, quote.authorId, note.id, JSON.stringify(note));
        }
        for (const { url } of sources) {
            db.prepare('INSERT OR IGNORE INTO media VALUES(?,?,?,?)')
                .run(account.id, post.id, mediaKey(url), url);
        }
        db.prepare(`INSERT INTO deliveries(account,sender,body)
            SELECT account,sender,? FROM follows WHERE account=? AND start<=?`)
            .run(body, account.id, post.published);
    }

    async function syncAccount(account: Account, started: number, mode: SyncMode) {
        const profile = await twitter.profile(account.handle);
        if (profile?.id !== account.id) {
            db.prepare("DELETE FROM deliveries WHERE account=? AND json_extract(body, '$.type')='Create'").run(account.id);
            db.prepare('DELETE FROM posts WHERE account=?').run(account.id);
            db.prepare('UPDATE polling SET due=? WHERE account=?').run(started + 360 * minute, account.id);
            return;
        }

        let since = started - retention;
        if (mode.kind === 'poll') {
            const first = db.prepare('SELECT min(start) AS start FROM follows WHERE account=?').get(account.id);
            if (first?.start == null) return;
            since = Math.max(account.checked - 3600_000, Number(first.start));
        }

        const result = await twitter.timeline(profile, since);
        if (result === 'opt-out') {
            optOut(account.id);
            return;
        }

        const candidates = mode.kind === 'backfill' ? result.slice(-20) : result;
        const posts = candidates.filter(post => post.published >= since && post.published <= started);
        const quotes = await resolveQuotes(account, posts);

        // Network lookups can race an Undo or an opt-out. Recheck before writing.
        transaction(() => {
            if (optedOut(account.id)) return;
            if (mode.kind === 'poll' && !db.prepare('SELECT 1 FROM polling WHERE account=?').get(account.id)) return;

            const first = db.prepare('SELECT min(start) AS start FROM follows WHERE account=?').get(account.id);
            const deliveryStart = Number(first?.start ?? Infinity);
            let lastActive = mode.kind === 'poll' ? mode.lastActive : 0;
            for (const post of posts) {
                lastActive = Math.max(lastActive, post.published);
                storePost(account, post, deliveryStart, quotes.get(post.id));
            }

            if (mode.kind === 'backfill') {
                db.prepare('INSERT OR REPLACE INTO backfills VALUES(?,?)').run(account.id, started);
                return;
            }

            db.prepare('UPDATE accounts SET checked=?, name=?, avatar=? WHERE id=? AND checked=?')
                .run(started, profile.name, profile.avatar, account.id, account.checked);
            db.prepare('UPDATE polling SET due=?, lastActive=?, failures=0 WHERE account=?')
                .run(started + pollInterval(started - lastActive), lastActive, account.id);
        });
    }

    return { poll, backfill, nextWake };
}
