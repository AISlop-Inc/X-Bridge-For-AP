import { generateKeyPairSync } from 'node:crypto';
import type { Database, Transaction } from './database.ts';
import { edKeys } from './proof.ts';
import type { Profile, Twitter } from './twitter.ts';

export type Account = Profile & ReturnType<typeof edKeys> & { publicKey: string; privateKey: string; checked: number };
export type Accounts = ReturnType<typeof createAccounts>;

export function createAccounts(db: Database, transaction: Transaction, twitter: Twitter, origin: string) {
    const actorId = (id: string) => `${origin}/users/${id}`;
    const optedOut = (id: string) => !!db.prepare('SELECT 1 FROM optOuts WHERE account=?').get(id);

    function accountById(id: string) {
        if (optedOut(id)) return null;
        const row = db.prepare('SELECT * FROM accounts WHERE id=?').get(id) as Account | undefined;
        return row ?? null;
    }

    function optOut(id: string) {
        const actor = actorId(id);
        const deletion = JSON.stringify({
            '@context': 'https://www.w3.org/ns/activitystreams',
            type: 'Delete', id: `${actor}/delete`, actor, object: actor,
            to: [`${actor}/followers`],
        });
        transaction(() => {
            db.prepare('INSERT OR IGNORE INTO optOuts VALUES(?)').run(id);
            db.prepare('DELETE FROM polling WHERE account=?').run(id);
            db.prepare('DELETE FROM backfills WHERE account=?').run(id);
            db.prepare('DELETE FROM quotedNotes WHERE author=?').run(id);
            db.prepare('DELETE FROM posts WHERE account=?').run(id);
            db.prepare('DELETE FROM deliveries WHERE account=?').run(id);
            db.prepare(`INSERT INTO deliveries(account,sender,body)
                SELECT account,sender,? FROM follows WHERE account=?`).run(deletion, id);
            db.prepare("UPDATE accounts SET avatar=NULL, name='' WHERE id=?").run(id);
        });
    }

    const pending = new Map<string, Promise<Profile | null>>();

    async function resolve(handle: string) {
        if (!/^[a-z0-9_]{1,15}$/.test(handle)) return null;
        if (db.prepare('SELECT 1 FROM withdrawnHandles WHERE handle=? AND expires>?').get(handle, Date.now())) return null;
        const existing = db.prepare('SELECT id FROM accounts WHERE handle=?').get(handle);
        if (existing) return accountById(String(existing.id));
        if (pending.has(handle)) return pending.get(handle);

        const lookup = twitter.profile(handle).then(async profile => {
            if (!profile || optedOut(profile.id)) return null;
            if (await twitter.timeline(profile, Date.now()) === 'opt-out') {
                optOut(profile.id);
                db.prepare('INSERT OR REPLACE INTO withdrawnHandles VALUES(?,?)').run(handle, Date.now() + 3600_000);
                return null;
            }
            const keys = generateKeyPairSync('rsa', {
                modulusLength: 2048,
                publicKeyEncoding: { type: 'spki', format: 'pem' },
                privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
            });
            const ed = edKeys();
            db.prepare(`INSERT INTO accounts(id, handle, name, avatar, publicKey, privateKey, multibase, signingKey)
                VALUES(?,?,?,?,?,?,?,?)`)
                .run(profile.id, handle, profile.name, profile.avatar, keys.publicKey, keys.privateKey, ed.multibase, ed.signingKey);
            return profile;
        }).finally(() => pending.delete(handle));
        pending.set(handle, lookup);
        return lookup;
    }

    return { actorId, accountById, resolve, optedOut, optOut };
}
