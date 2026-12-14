import { createHash, sign, verify } from 'node:crypto';
import type { Post, Profile } from './twitter.ts';
import { createSigner, createVerifier, httpbis } from 'http-message-signatures';
import { assertionKey, integrityContext, multikeyContext, verifyActivity } from './proof.ts';

const context = 'https://www.w3.org/ns/activitystreams';
export const publicAudience = `${context}#Public`;
export const contentType = 'application/activity+json';
export const linkedData = `application/ld+json; profile="${context}"`;

export function actorDocument(actor: string, profile: Profile, publicKeyPem: string, publicKeyMultibase: string) {
    const url = `https://x.com/${profile.handle}`;
    return {
        '@context': [context, 'https://w3id.org/security/v1', integrityContext, 'https://www.w3.org/ns/did/v1', multikeyContext],
        id: actor,
        type: 'Service',
        preferredUsername: profile.handle,
        name: profile.name,
        url,
        icon: profile.avatar?.startsWith(`${actor}/media/`)
            ? { type: 'Image', url: profile.avatar } : undefined,
        inbox: `${actor}/inbox`,
        outbox: `${actor}/outbox`,
        followers: `${actor}/followers`,
        following: `${actor}/following`,
        publicKey: { id: `${actor}#main-key`, owner: actor, publicKeyPem },
        assertionMethod: [{
            id: `${actor}#ed25519`, type: 'Multikey', controller: actor, publicKeyMultibase,
        }],
    };
}

function htmlText(text: string) {
    return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;').replaceAll('\n', '<br>');
}

export function quotedNote(actor: string, id: string, quote: NonNullable<Post['quote']>) {
    return {
        '@context': context,
        id, type: 'Note', attributedTo: actor,
        published: new Date(quote.published).toISOString(),
        url: `https://x.com/i/status/${quote.id}`,
        content: `<p>${htmlText(quote.text)}</p>`,
        to: [`${actor}/followers`],
        cc: [publicAudience],
    };
}

export function createActivity(actor: string, post: Post, quoteUrl?: string) {
    const id = `${actor}/notes/${post.id}`;
    const published = new Date(post.published).toISOString();
    const to = [`${actor}/followers`];
    const cc = [publicAudience];
    const url = `https://x.com/i/status/${post.id}`;
    let content = `<p>${htmlText(post.text)}</p>`;
    if (post.quote && !quoteUrl) {
        content += `<p><a href="https://x.com/i/status/${encodeURIComponent(post.quote.id)}">引用元をXで見る</a></p>`;
    }
    return {
        '@context': quoteUrl ? [context, {
            quoteUrl: { '@id': `${context}#quoteUrl`, '@type': '@id' },
            _misskey_quote: { '@id': 'https://misskey-hub.net/ns#_misskey_quote', '@type': '@id' },
        }] : context,
        id: `${id}/activity`,
        type: 'Create',
        actor,
        published,
        to,
        cc,
        object: {
            id,
            type: 'Note',
            attributedTo: actor,
            published,
            to,
            cc,
            url,
            content,
            ...(quoteUrl ? { quoteUrl, _misskey_quote: quoteUrl } : {}),
            sensitive: post.sensitive,
            attachment: post.media,
        },
    };
}

export function acceptFollow(actor: string, follow: { id: string; actor: string }) {
    const hash = createHash('sha256').update(follow.id).digest('hex');
    return {
        '@context': context,
        id: `${actor}/accept/${hash}`,
        type: 'Accept',
        actor,
        to: [follow.actor],
        object: { type: 'Follow', id: follow.id, actor: follow.actor, object: actor },
    };
}

function digest(body: string) {
    return `SHA-256=${createHash('sha256').update(body).digest('base64')}`;
}

function signingString(url: URL, method: string, headers: Headers, names: string[]) {
    return names.map(name => {
        if (name === '(request-target)') return `${name}: ${method.toLowerCase()} ${url.pathname}${url.search}`;
        if (!headers.has(name)) throw new Error('Missing signed header');
        return `${name}: ${headers.get(name)}`;
    }).join('\n');
}

export function signHeaders(actor: string, key: string, url: URL, body?: string) {
    const headers = new Headers({ host: url.host, date: new Date().toUTCString(), accept: `${linkedData}, ${contentType}` });
    const names = ['(request-target)', 'date', 'host'];
    if (body !== undefined) {
        headers.set('digest', digest(body));
        headers.set('content-type', linkedData);
        names.push('digest');
    }
    const input = signingString(url, body === undefined ? 'GET' : 'POST', headers, names);
    const signature = sign('RSA-SHA256', Buffer.from(input), key).toString('base64');
    headers.set('signature', `keyId="${actor}#main-key",algorithm="rsa-sha256",headers="${names.join(' ')}",signature="${signature}"`);
    return headers;
}

function contentDigest(body: string) {
    return `sha-256=:${createHash('sha256').update(body).digest('base64')}:`;
}

export async function signEdHeaders(actor: string, key: string, url: URL, body?: string) {
    const headers: Record<string, string> = { accept: `${linkedData}, ${contentType}` };
    const fields = ['@method', '@target-uri'];
    if (body !== undefined) {
        headers['content-digest'] = contentDigest(body);
        headers['content-type'] = linkedData;
        fields.push('content-digest', 'content-type');
    }
    const signed = await httpbis.signMessage({
        key: createSigner(key, 'ed25519', `${actor}#ed25519`),
        params: ['created', 'keyid', 'alg'],
        fields,
    }, { method: body === undefined ? 'GET' : 'POST', url, headers });
    return new Headers(signed.headers);
}

export function peerUrl(value: unknown, expectedOrigin?: string): URL | null {
    if (typeof value !== 'string' || !URL.canParse(value)) return null;
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || url.hash) return null;
    if (url.port || !/^[a-z0-9.-]+\.[a-z]{2,63}$/.test(url.hostname) || url.hostname.endsWith('.local')) return null;
    return (!expectedOrigin || url.origin === expectedOrigin) && url.href === value ? url : null;
}

export async function verifySignature(
    request: Request, body: string, sender: URL, actor: string, key: string, transport: typeof fetch,
) {
    const headers = request.headers;
    const url = new URL(request.url);
    if (headers.has('signature-input')) {
        if (!headers.has('signature')) return null;
        const requiredFields = ['@method', '@target-uri'];
        if (request.method === 'POST') {
            if (headers.get('content-digest') !== contentDigest(body)) return null;
            requiredFields.push('content-digest');
        }
        const remote = await fetchActor(sender, actor, key, transport);
        if (!remote) return null;
        try {
            const verified = await httpbis.verifyMessage({
                requiredFields,
                requiredParams: ['created', 'keyid', 'alg'],
                maxAge: 300,
                all: true,
                async keyLookup({ keyid, alg }) {
                    if (alg !== 'ed25519' || !keyid) return null;
                    const publicKey = assertionKey(remote.assertionMethod, sender.href, keyid);
                    return publicKey ? { id: keyid, algs: ['ed25519'], verify: createVerifier(publicKey, alg) } : null;
                },
            }, {
                url: new URL(actor).origin + url.pathname + url.search,
                method: request.method,
                headers: Object.fromEntries(headers),
            });
            return verified ? peerUrl(remote.inbox, sender.origin) : null;
        } catch {
            return null;
        }
    }
    if (request.method === 'POST' && !headers.has('signature')) {
        if (!JSON.parse(body)?.proof?.proofValue) return null;
        const remote = await fetchActor(sender, actor, key, transport);
        if (!remote || !verifyActivity(body, sender.href, remote.assertionMethod)) return null;
        return peerUrl(remote.inbox, sender.origin);
    }
    const date = Date.parse(headers.get('date') ?? '');
    if (!Number.isFinite(date) || Math.abs(Date.now() - date) > 300_000) return null;
    if (request.method === 'POST' && headers.get('digest') !== digest(body)) return null;
    if (headers.get('host') !== new URL(actor).host) return null;

    const params = new Map<string, string>();
    for (const field of (headers.get('signature') ?? '').split(',')) {
        const pair = /^(\w+)="([^"]+)"$/.exec(field.trim());
        if (!pair || params.has(pair[1])) return null;
        params.set(pair[1], pair[2]);
    }
    const names = params.get('headers')?.split(' ') ?? [];
    if (!['(request-target)', 'host', 'date'].every(name => names.includes(name))) return null;
    if (request.method === 'POST' && !names.includes('digest')) return null;
    if (!params.get('keyId')?.startsWith(`${sender.href}#`) || params.get('algorithm') !== 'rsa-sha256') return null;
    if (!names.every(name => name === '(request-target)' || (/^[\w-]+$/.test(name) && headers.has(name)))) return null;

    const remote = await fetchActor(sender, actor, key, transport);
    if (!remote || remote.publicKey?.owner !== sender.href || remote.publicKey.id !== params.get('keyId')) return null;
    const inbox = peerUrl(remote.inbox, sender.origin);
    if (!inbox) return null;

    const input = signingString(url, request.method, headers, names);
    const signature = Buffer.from(params.get('signature') ?? '', 'base64');
    return verify('RSA-SHA256', Buffer.from(input), remote.publicKey.publicKeyPem, signature) ? inbox : null;
}

async function fetchActor(sender: URL, actor: string, key: string, transport: typeof fetch) {
    const response = await transport(sender, {
        headers: signHeaders(actor, key, sender),
        signal: AbortSignal.timeout(10_000),
        redirect: 'error',
    });
    if (!response.ok) return null;
    const remote = await response.json() as {
        id: string; inbox: string; publicKey: { id: string; owner: string; publicKeyPem: string };
        assertionMethod: Parameters<typeof verifyActivity>[2];
    };
    return remote.id === sender.href ? remote : null;
}
