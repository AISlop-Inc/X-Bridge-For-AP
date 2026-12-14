import { createHmac, generateKeyPairSync } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import {
    acceptFollow, actorDocument, contentType, createActivity, linkedData, peerUrl, publicAudience, quotedNote, signEdHeaders, signHeaders, verifySignature,
} from './activityPub.ts';
import { optOutCode, type Profile, type Twitter } from './twitter.ts';
import { edKeys, signActivity } from './proof.ts';
import { allowedMedia, avatarSource, mediaKey, proxyMedia } from './media.ts';

type Account = Profile & ReturnType<typeof edKeys> & { publicKey: string; privateKey: string; checked: number };
type Settings = { origin: string };
type Delivery = { seq: number; account: string; inbox: string; body: string; attempts: number; rfc9421: number };

const minute = 60_000;
const retention = 7 * 86400_000;

export function pollInterval(idle: number) {
    if (idle < 60 * minute) return 5 * minute;
    if (idle < 24 * 60 * minute) return 15 * minute;
    if (idle < 30 * 24 * 60 * minute) return 60 * minute;
    return 360 * minute;
}

export function createBridge(db: Pick<DatabaseSync, 'exec' | 'prepare'>, settings: Settings, twitter: Twitter, transport = fetch,
    transactionSync?: (fn: () => void) => void) {
    const { origin } = settings;
    const host = new URL(origin).host;
    const actorId = (id: string) => `${origin}/users/${id}`;
    if (!transactionSync) db.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL;');
    db.exec(`
        CREATE TABLE IF NOT EXISTS accounts (
            id TEXT PRIMARY KEY, handle TEXT UNIQUE NOT NULL, name TEXT NOT NULL, avatar TEXT,
            publicKey TEXT NOT NULL, privateKey TEXT NOT NULL, multibase TEXT NOT NULL,
            signingKey TEXT NOT NULL, checked INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS follows (
            account TEXT REFERENCES accounts(id), sender TEXT, followId TEXT, inbox TEXT, start INTEGER, rfc9421 INTEGER,
            PRIMARY KEY(account, sender)
        );
        CREATE TABLE IF NOT EXISTS deliveries (
            seq INTEGER PRIMARY KEY AUTOINCREMENT, account TEXT, sender TEXT, body TEXT,
            attempts INTEGER NOT NULL DEFAULT 0, due INTEGER NOT NULL DEFAULT 0,
            FOREIGN KEY(account, sender) REFERENCES follows(account, sender) ON DELETE CASCADE
        );
        CREATE TABLE IF NOT EXISTS posts (
            account TEXT, post TEXT, published INTEGER, body TEXT, PRIMARY KEY(account, post)
        );
        CREATE INDEX IF NOT EXISTS byPublication ON posts(account, published DESC, post DESC);
        CREATE INDEX IF NOT EXISTS byRecipient ON deliveries(account, sender, seq);
        CREATE TABLE IF NOT EXISTS receipts (signature TEXT PRIMARY KEY, expires INTEGER);
        CREATE TABLE IF NOT EXISTS optOuts (account TEXT PRIMARY KEY);
        CREATE TABLE IF NOT EXISTS withdrawnHandles (handle TEXT PRIMARY KEY, expires INTEGER);
        CREATE TABLE IF NOT EXISTS media (
            account TEXT, post TEXT, key TEXT, url TEXT, PRIMARY KEY(account, post, key),
            FOREIGN KEY(account, post) REFERENCES posts(account, post) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS mediaLookup ON media(account, key);
        CREATE TABLE IF NOT EXISTS quotedNotes (
            account TEXT, post TEXT, author TEXT, url TEXT, body TEXT, PRIMARY KEY(account, post),
            FOREIGN KEY(account, post) REFERENCES posts(account, post) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS byQuote ON quotedNotes(author, url);
        CREATE INDEX IF NOT EXISTS postExpiry ON posts(published);
        CREATE TABLE IF NOT EXISTS backfills (account TEXT PRIMARY KEY, refreshed INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS polling (
            account TEXT PRIMARY KEY, due INTEGER NOT NULL, lastActive INTEGER NOT NULL, failures INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS pollDue ON polling(due);
        INSERT OR IGNORE INTO polling(account, due, lastActive)
            SELECT id, 0, checked FROM accounts WHERE id IN (SELECT account FROM follows)
            AND id NOT IN (SELECT account FROM optOuts);
    `);

    function transaction(fn: () => void) {
        if (transactionSync) return transactionSync(fn);
        db.exec('BEGIN IMMEDIATE');
        try {
            fn();
            db.exec('COMMIT');
        } catch (error) {
            db.exec('ROLLBACK');
            throw error;
        }
    }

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

    function respond(c: Context, document: unknown) {
        const type = c.req.header('accept')?.includes('application/ld+json') ? linkedData : contentType;
        return c.body(JSON.stringify(document), 200, { 'Content-Type': type, Vary: 'Accept', 'Cache-Control': 'no-store' });
    }

    const app = new Hono();
    app.get('/', c => c.html(`<!doctype html>
<html lang="ja">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>X-Bridge-For-AP｜フォローと配信停止の方法</title>
<style>
body{font:1rem/1.8 system-ui,sans-serif;max-width:42rem;margin:8vh auto;padding:0 1.25rem;color:#202c37}
h1{font-size:1.6rem;line-height:1.45}h2{font-size:1.15rem;margin-top:2rem}
code{display:block;background:#eff6f5;color:#07594e;padding:1rem;font-size:1.05rem;border-radius:.5rem;user-select:all;overflow-wrap:anywhere}
a{color:#07594e}section{border-top:1px solid #d5dfdf;margin-top:2rem}
</style>
<main>
<h1>X-Bridge-For-AP</h1>
<p lang="en">for Educational purposes only</p>
<p>Xの公開投稿を、ActivityPubに対応したサービスのホームタイムラインで読めます。</p>
<nav><a href="#follow">フォローする</a>　<a href="#opt-out">自分の投稿の配信を止める</a></nav>
<section id="follow">
<h2>フォローする方法</h2>
<p>お使いのサービスで「@Xのユーザー名@${host}」を検索し、プロフィールからフォローしてください。</p>
</section>
<section id="opt-out">
<h2>自分の投稿の配信を止める方法（オプトアウト）</h2>
<p>対象のXアカウントから次の文字列だけを通常の公開投稿として投稿してください。</p>
<code>${optOutCode}</code>
<p>大文字と小文字を変えず、説明文やハッシュタグは付けないでください。<br>
返信、引用、リポストでは停止できません。</p>
<h2>いつ停止されますか？</h2>
<p>フォロワーがいるアカウントは、最近の投稿状況に応じて約5分〜6時間ごとに確認します。<br>
停止用の投稿を検出すると配信を停止します。<br>
初めてアカウントを検索されたときにも確認します。<br>
Xの公開ページに投稿が表示されない場合や取得に失敗した場合は、検出できないことがあります。</p>
<h2>停止後はどうなりますか？</h2>
<p>このブリッジに保存した投稿を削除し、新しいフォローを受け付けなくなります。<br>
連合先に削除を通知しますが、すでに配信した投稿が相手のサーバーに残る場合があります。<br>
停止後にXの投稿を消しても、配信は自動で再開されません。</p>
</section></main></html>`));
    app.get('/.well-known/webfinger', async c => {
        const resource = c.req.query('resource')?.toLowerCase();
        if (!resource?.startsWith('acct:') || !resource.endsWith(`@${host}`)) return c.notFound();
        const handle = resource.slice(5, -host.length - 1);
        let account;
        try {
            account = await resolve(handle);
        } catch (error) {
            const message = error instanceof Error ? error.message : '';
            console.error('X lookup failed', handle, /^(X profile HTTP \d+|Missing public X (profile|timeline))$/.test(message) ? message : 'provider error');
            return c.body(null, 502);
        }
        if (!account) return c.notFound();
        return c.body(JSON.stringify({
            subject: `acct:${handle}@${host}`,
            links: [{ rel: 'self', type: contentType, href: actorId(account.id) }],
        }), 200, { 'Content-Type': 'application/jrd+json' });
    });

    app.get('/users/:id', c => {
        const account = accountById(c.req.param('id'));
        if (!account) return c.notFound();
        const source = avatarSource(account.avatar);
        const avatar = source && allowedMedia(source)
            ? `${actorId(account.id)}/media/${mediaKey(source)}` : null;
        const document = actorDocument(actorId(account.id), { ...account, avatar }, account.publicKey, account.multibase);
        return respond(c, document);
    });

    app.get('/users/:id/media/:key', async c => {
        const account = accountById(c.req.param('id'));
        const key = c.req.param('key');
        if (!account || !/^[\w-]{43}$/.test(key)) return c.notFound();
        const source = avatarSource(account.avatar);
        const isAvatar = source && account.avatar && (mediaKey(source) === key || mediaKey(account.avatar) === key);
        const url = isAvatar ? source
            : db.prepare('SELECT url FROM media WHERE account=? AND key=? LIMIT 1').get(account.id, key)?.url;
        if (typeof url !== 'string') return c.notFound();
        try {
            const result = await proxyMedia(c.req.raw, url, transport);
            if (isAvatar && result.status === 404 && account.avatar && url !== account.avatar) {
                return await proxyMedia(c.req.raw, account.avatar, transport);
            }
            return result;
        } catch {
            return c.body(null, 502);
        }
    });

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

    const backfills = new Map<string, Promise<void>>();
    async function backfill(account: Account) {
        if (backfills.has(account.id)) return backfills.get(account.id);
        const now = Date.now();
        const previous = db.prepare('SELECT refreshed FROM backfills WHERE account=?').get(account.id);
        if (previous && (now - Number(previous.refreshed) < 15 * minute ||
            db.prepare('SELECT 1 FROM polling WHERE account=?').get(account.id))) return;
        const task = syncAccount(account, now, null).finally(() => backfills.delete(account.id));
        backfills.set(account.id, task);
        await task;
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
            const accept = acceptFollow(actor, activity);
            db.prepare(`INSERT INTO deliveries(account,sender,body) SELECT ?,?,?
                WHERE NOT EXISTS (SELECT 1 FROM deliveries WHERE account=? AND sender=? AND body=?)`)
                .run(account.id, sender.href, JSON.stringify(accept), account.id, sender.href, JSON.stringify(accept));
        });
        return c.body(null, 202);
    });

    function nextWake() {
        const row = db.prepare(`SELECT min(wake) AS wake FROM (
            SELECT min(due) AS wake FROM polling
            UNION ALL SELECT min(due) FROM deliveries d WHERE NOT EXISTS (
                SELECT 1 FROM deliveries p WHERE p.account=d.account AND p.sender=d.sender AND p.seq<d.seq
            )
            UNION ALL SELECT min(published)+604800000 FROM posts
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
                await syncAccount(account, now, Number(row.lastActive));
            } catch (error) {
                const delay = Math.min(360, 10 * 2 ** Number(row.failures));
                db.prepare('UPDATE polling SET due=?, failures=failures+1 WHERE account=?')
                    .run(now + delay * minute, account.id);
                console.error('X poll failed', account.handle, error);
            }
        }
    }

    async function syncAccount(account: Account, started: number, lastPollActivity: number | null) {
        const history = lastPollActivity === null;
        const profile = await twitter.profile(account.handle);
        if (profile?.id !== account.id) {
            db.prepare("DELETE FROM deliveries WHERE account=? AND json_extract(body, '$.type')='Create'").run(account.id);
            db.prepare('DELETE FROM posts WHERE account=?').run(account.id);
            db.prepare('UPDATE polling SET due=? WHERE account=?').run(started + 360 * minute, account.id);
            return;
        }
        const first = db.prepare('SELECT min(start) AS start FROM follows WHERE account=?').get(account.id);
        if (!history && first?.start == null) return;
        const since = history ? started - retention : Math.max(account.checked - 3600_000, Number(first?.start));
        const result = await twitter.timeline(profile, since);
        if (result === 'opt-out') {
            optOut(account.id);
            return;
        }
        const posts = history ? result.slice(-20) : result;
        const quotes = new Map<string, ReturnType<typeof quotedNote>>();
        for (const post of posts) {
            const quote = post.quote;
            if (!quote || post.published < since || post.published > started || optedOut(quote.authorId)) continue;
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
        transaction(() => {
            if (optedOut(account.id)) return;
            if (!history && !db.prepare('SELECT 1 FROM polling WHERE account=?').get(account.id)) return;
            let lastActive = lastPollActivity ?? 0;
            for (const post of posts) {
                if (post.published < since || post.published > started) continue;
                lastActive = Math.max(lastActive, post.published);
                const actor = actorId(account.id);
                const sources = post.media.filter(item => allowedMedia(item.url));
                const media = sources.map(item => ({ ...item, url: `${actor}/media/${mediaKey(item.url)}` }));
                const quote = post.quote && !optedOut(post.quote.authorId) ? post.quote : undefined;
                const note = quote && quotes.get(post.id);
                const body = JSON.stringify(createActivity(actor, { ...post, media, quote }, note?.id));
                const inserted = db.prepare('INSERT OR IGNORE INTO posts VALUES(?,?,?,?)')
                    .run(account.id, post.id, post.published, body);
                if (!inserted.changes) continue;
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
            if (history) {
                db.prepare('INSERT OR REPLACE INTO backfills VALUES(?,?)').run(account.id, started);
                return;
            }
            db.prepare('UPDATE accounts SET checked=?, name=?, avatar=? WHERE id=? AND checked=?')
                .run(started, profile.name, profile.avatar, account.id, account.checked);
            db.prepare('UPDATE polling SET due=?, lastActive=?, failures=0 WHERE account=?')
                .run(started + pollInterval(started - lastActive), lastActive, account.id);
        });
    }

    async function deliver() {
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
    }

    return { app, poll, deliver, nextWake };
}
