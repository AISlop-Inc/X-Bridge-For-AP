import type { Database } from './database.ts';
import type { Account, Accounts } from './accounts.ts';
import { signActivity } from './proof.ts';
import { peerUrl, signEdHeaders, signHeaders } from './signatures.ts';

type Delivery = { seq: number; account: string; inbox: string; body: string; attempts: number; rfc9421: number };

export function createDelivery(db: Database, accounts: Accounts, transport: typeof fetch) {
    const { actorId, optedOut, accountById } = accounts;

    return async function deliver() {
        const queue = db.prepare(`SELECT d.seq, d.account, d.body, d.attempts, f.inbox, f.rfc9421
            FROM deliveries d JOIN follows f USING(account,sender)
            WHERE d.due<=? AND NOT EXISTS (
                SELECT 1 FROM deliveries p WHERE p.account=d.account AND p.sender=d.sender AND p.seq<d.seq
            ) ORDER BY d.seq LIMIT 50`).all(Date.now()) as Delivery[];
        for (const item of queue) {
            const withdrawing = optedOut(item.account);
            const account = withdrawing
                ? db.prepare('SELECT * FROM accounts WHERE id=?').get(item.account) as Account | undefined
                : accountById(item.account);
            const inbox = peerUrl(item.inbox);
            if (!account || !inbox || !db.prepare('SELECT 1 FROM deliveries WHERE seq=?').get(item.seq)) {
                db.prepare('DELETE FROM deliveries WHERE seq=?').run(item.seq);
                continue;
            }
            try {
                const body = signActivity(item.body, actorId(item.account), account.signingKey);
                const headers = item.rfc9421
                    ? await signEdHeaders(actorId(item.account), account.signingKey, inbox, body)
                    : signHeaders(actorId(item.account), account.privateKey, inbox, body);
                if (!withdrawing && optedOut(item.account)) continue;
                const response = await transport(inbox, {
                    method: 'POST',
                    headers,
                    body,
                    redirect: 'error',
                    signal: AbortSignal.timeout(10_000),
                });
                await response.body?.cancel();
                if (!response.ok) throw new Error(`HTTP ${response.status}`);
                if (withdrawing) {
                    db.prepare('DELETE FROM follows WHERE account=? AND sender=(SELECT sender FROM deliveries WHERE seq=?)')
                        .run(item.account, item.seq);
                } else {
                    db.prepare('DELETE FROM deliveries WHERE seq=?').run(item.seq);
                }
            } catch (error) {
                console.error('AP delivery failed', item.seq, error);
                const delay = Math.min(3600, 10 * 2 ** item.attempts);
                db.prepare('UPDATE deliveries SET attempts=attempts+1, due=? WHERE seq=?')
                    .run(Date.now() + delay * 1000, item.seq);
            }
        }
    };
}
