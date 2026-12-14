import { bodyLimit } from 'hono/body-limit';
import type { Transaction } from '../database.ts';
import { acceptFollow } from '../activityPub.ts';
import { peerUrl, verifySignature } from '../signatures.ts';
import type { Routes } from './shared.ts';

export function registerInbox({ app, db, accounts, origin, transport }: Routes, transaction: Transaction) {
    const { actorId, accountById, optedOut } = accounts;

    app.post('/users/:id/inbox', bodyLimit({ maxSize: 128 * 1024 }), async c => {
        const account = accountById(c.req.param('id'));
        if (!account) return c.notFound();
        if (!/^application\/(activity|ld)\+json(?:;|$)/i.test(c.req.header('content-type') ?? '')) {
            return c.body(null, 415);
        }
        const actor = actorId(account.id);
        const body = await c.req.text();
        let activity;
        try {
            activity = JSON.parse(body);
        } catch {
            return c.body(null, 400);
        }
        const sender = peerUrl(activity?.actor);
        if (!sender || sender.origin === origin) return c.body(null, 403);
        const inbox = await verifySignature(c.req.raw, body, sender, actor, account.privateKey, transport);
        if (!inbox) return c.body(null, 401);
        if (optedOut(account.id)) return c.notFound();
        if (activity.type !== 'Follow' && activity.type !== 'Undo') return c.body(null, 202);
        const follow = activity.type === 'Undo' ? activity.object : activity;
        const followId = typeof follow === 'string' ? follow : follow?.id;
        if (!peerUrl(followId, sender.origin)) return c.body(null, 400);
        if (typeof follow !== 'string' && (follow.type !== 'Follow' || follow.actor !== sender.href || follow.object !== actor)) {
            return c.body(null, 400);
        }

        transaction(() => {
            const now = Date.now();
            db.prepare('DELETE FROM receipts WHERE expires < ?').run(now);
            const rfc9421 = c.req.raw.headers.has('signature-input');
            const signature = rfc9421 ? c.req.header('signature')
                : /(?:^|,)\s*signature="([^"]+)"/.exec(c.req.header('signature') ?? '')?.[1];
            const receipt = db.prepare('INSERT OR IGNORE INTO receipts VALUES(?,?)')
                .run(signature ?? activity.proof.proofValue, now + 600_000);
            if (!receipt.changes) return;

            if (activity.type === 'Undo') {
                db.prepare('DELETE FROM follows WHERE account=? AND sender=? AND followId=?')
                    .run(account.id, sender.href, followId);
                db.prepare('DELETE FROM polling WHERE account=? AND NOT EXISTS (SELECT 1 FROM follows WHERE account=?)')
                    .run(account.id, account.id);
                return;
            }
            const active = db.prepare('SELECT 1 FROM follows WHERE account=?').get(account.id);
            if (!active) {
                db.prepare('UPDATE accounts SET checked=? WHERE id=?').run(now, account.id);
                db.prepare('INSERT OR REPLACE INTO polling(account,due,lastActive) VALUES(?,0,?)').run(account.id, now);
            }
            db.prepare(`INSERT INTO follows VALUES(?,?,?,?,?,?)
                ON CONFLICT(account,sender) DO UPDATE SET inbox=excluded.inbox,
                followId=excluded.followId, rfc9421=excluded.rfc9421`)
                .run(account.id, sender.href, followId, inbox.href, now, Number(rfc9421));
            const accept = JSON.stringify(acceptFollow(actor, activity));
            db.prepare(`INSERT INTO deliveries(account,sender,body) SELECT ?,?,?
                WHERE NOT EXISTS (SELECT 1 FROM deliveries WHERE account=? AND sender=? AND body=?)`)
                .run(account.id, sender.href, accept, account.id, sender.href, accept);
        });
        return c.body(null, 202);
    });
}
