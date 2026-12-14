import type { Context } from 'hono';
import type { Account } from '../accounts.ts';
import { peerUrl, verifySignature } from '../signatures.ts';
import { publicAudience } from '../activityPub.ts';
import { retention } from '../sync.ts';
import { respond, type Routes } from './shared.ts';

export function registerOutbox({ app, db, accounts, transport }: Routes, backfill: (account: Account) => Promise<void>) {
    const { actorId, accountById, optedOut } = accounts;

    async function signedFollower(c: Context, account: Account) {
        const signer = /(?:^|,)\s*keyId="([^"#]+)#/.exec(c.req.header('signature') ?? '')?.[1]
            ?? /;keyid="([^"#]+)#/.exec(c.req.header('signature-input') ?? '')?.[1];
        const sender = peerUrl(signer);
        if (!sender) return null;
        const find = db.prepare('SELECT start FROM follows WHERE account=? AND sender=?');
        if (!find.get(account.id, sender.href)) return null;
        const actor = actorId(account.id);
        if (!await verifySignature(c.req.raw, '', sender, actor, account.privateKey, transport)) return null;
        const follow = find.get(account.id, sender.href);
        return follow ? Number(follow.start) : null;
    }

    app.get('/users/:id/:collection{followers|following|inbox|outbox}', async c => {
        const account = accountById(c.req.param('id'));
        if (!account) return c.notFound();
        const collection = c.req.param('collection');
        const root = {
            '@context': 'https://www.w3.org/ns/activitystreams',
            id: `${actorId(account.id)}/${collection}`,
            type: 'OrderedCollection',
        };
        if (collection !== 'outbox') return respond(c, { ...root, orderedItems: [] });

        const page = c.req.query('page');
        const before = c.req.query('before');
        if (page !== undefined && page !== 'true') return c.body(null, 400);
        if (before !== undefined && (page !== 'true' || !/^\d{1,20}$/.test(before))) return c.body(null, 400);
        const cutoff = Date.now() - retention;
        if (!before) {
            try {
                await backfill(account);
            } catch {
                if (!db.prepare('SELECT 1 FROM posts WHERE account=? AND published>?').get(account.id, cutoff)) {
                    return c.body(null, 502);
                }
            }
        }
        if (optedOut(account.id)) return c.notFound();
        const start = await signedFollower(c, account) ?? Number.MAX_SAFE_INTEGER;
        // A previously followers-only Note must never become public through pagination.
        const visible = `account=? AND published>? AND (published>=? OR json_extract(body,'$.object.cc[0]')=?)`;
        const args = [account.id, cutoff, start, publicAudience];
        if (page === undefined) {
            const count = db.prepare(`SELECT count(*) AS n FROM posts WHERE ${visible}`).get(...args);
            return respond(c, { ...root, totalItems: count!.n, first: `${root.id}?page=true` });
        }
        const cursor = before === undefined ? null : db.prepare(
            `SELECT published, post FROM posts WHERE ${visible} AND post=?`,
        ).get(...args, before);
        if (before !== undefined && !cursor) return c.notFound();

        const rows = db.prepare(`SELECT post, body FROM posts WHERE ${visible}
            AND (published,post) < (?,?) ORDER BY published DESC, post DESC LIMIT 21`)
            .all(...args, cursor?.published ?? Number.MAX_SAFE_INTEGER, cursor?.post ?? '');
        const first = `${root.id}?page=true`;
        return respond(c, {
            '@context': root['@context'],
            id: before ? `${first}&before=${before}` : first,
            type: 'OrderedCollectionPage',
            partOf: root.id,
            orderedItems: rows.slice(0, 20).map(row => JSON.parse(String(row.body))),
            next: rows.length > 20 ? `${first}&before=${rows[19].post}` : undefined,
        });
    });

    // Misskey resolves quotes independently, sometimes without a user signature.
    // Only a reference carried by a live parent Note grants access to this snapshot.
    app.get('/users/:id/quotes/:key', c => {
        const author = c.req.param('id');
        const url = `${actorId(author)}/quotes/${c.req.param('key')}`;
        const row = db.prepare('SELECT body FROM quotedNotes WHERE author=? AND url=? LIMIT 1').get(author, url);
        if (!row || optedOut(author)) return c.notFound();
        return respond(c, JSON.parse(String(row.body)));
    });

    app.get('/users/:id/notes/:post/:kind{activity}?', async c => {
        const account = accountById(c.req.param('id'));
        if (!account) return c.notFound();
        const row = db.prepare('SELECT body, published FROM posts WHERE account=? AND post=?')
            .get(account.id, c.req.param('post'));
        if (!row) return c.notFound();
        const activity = JSON.parse(String(row.body));
        // Older Notes were distributed only to followers. Respect their stored audience.
        if (!activity.object.cc?.includes(publicAudience)) {
            const start = await signedFollower(c, account);
            if (start === null || Number(row.published) < start) return c.notFound();
        }
        return respond(c, c.req.param('kind') ? activity : { '@context': activity['@context'], ...activity.object });
    });
}
