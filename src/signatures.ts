import { createHash, sign, verify } from 'node:crypto';
import { createSigner, createVerifier, httpbis } from 'http-message-signatures';
import { assertionKey, verifyActivity } from './proof.ts';
import { contentType, linkedData } from './activityPub.ts';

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
