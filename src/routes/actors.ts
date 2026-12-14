import { accepts } from 'hono/accepts';
import { actorDocument, contentType, xProfileUrl } from '../activityPub.ts';
import { allowedMedia, avatarSource, mediaKey, proxyMedia } from '../media.ts';
import { respond, type Routes } from './shared.ts';

export function registerActors({ app, db, accounts, transport, origin }: Routes) {
    const { resolve, actorId, accountById } = accounts;
    const host = new URL(origin).host;

    app.get('/.well-known/webfinger', async c => {
        const resource = c.req.query('resource')?.toLowerCase();
        if (!resource?.startsWith('acct:') || !resource.endsWith(`@${host}`)) return c.notFound();
        const handle = resource.slice(5, -host.length - 1);
        let account;
        try {
            account = await resolve(handle);
        } catch (error) {
            const message = error instanceof Error ? error.message : '';
            const safeMessage = /^(X profile HTTP \d+|Missing public X (profile|timeline))$/.test(message);
            console.error('X lookup failed', handle, safeMessage ? message : 'provider error');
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

        const format = accepts(c, {
            header: 'Accept',
            supports: [contentType, 'application/ld+json', 'application/json', 'text/html'],
            default: contentType,
        });
        if (format === 'text/html') {
            c.header('Vary', 'Accept');
            c.header('Cache-Control', 'no-store');
            return c.redirect(xProfileUrl(account.handle), 302);
        }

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
}
