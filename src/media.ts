import { createHash } from 'node:crypto';

export function mediaKey(url: string) {
    return createHash('sha256').update(url).digest('base64url');
}

export function allowedMedia(url: string) {
    return /^https:\/\/(pbs|video)\.twimg\.com\//.test(url) && URL.canParse(url);
}

export function avatarSource(url: string | null) {
    if (!url?.startsWith('https://pbs.twimg.com/profile_images/')) return url;
    return url.replace(/_(normal|bigger|mini|200x200)(?=\.[a-z0-9]+(?:\?|$))/i, '_400x400');
}

export async function proxyMedia(request: Request, url: string, transport: typeof fetch) {
    if (!allowedMedia(url)) return new Response(null, { status: 404 });
    const range = request.headers.get('range');
    if (range && !/^bytes=(?:\d{1,16}-\d{0,16}|-\d{1,16})$/.test(range)) {
        return new Response(null, { status: 416 });
    }
    const headers = new Headers();
    if (range) headers.set('range', range);
    const etag = request.headers.get('if-none-match');
    if (etag) headers.set('if-none-match', etag);
    const upstream = await transport(url, {
        method: request.method, headers, redirect: 'error', signal: AbortSignal.timeout(60_000),
    });
    const type = upstream.headers.get('content-type')?.split(';')[0].toLowerCase();
    const valid = type && /^(image\/(jpeg|png|gif|webp|avif)|video\/(mp4|webm))$/.test(type);
    const passthrough = [304, 416].includes(upstream.status);
    if (!passthrough && (!valid || ![200, 206].includes(upstream.status))) {
        await upstream.body?.cancel();
        return new Response(null, { status: upstream.status === 404 ? 404 : 502 });
    }
    const output = new Headers({
        'cache-control': 'private, max-age=300',
        'x-content-type-options': 'nosniff',
        'content-security-policy': "default-src 'none'; sandbox",
    });
    for (const name of ['content-range', 'accept-ranges', 'etag', 'last-modified']) {
        const value = upstream.headers.get(name);
        if (value) output.set(name, value);
    }
    if (passthrough) await upstream.body?.cancel();
    else {
        output.set('content-type', type!);
        const length = upstream.headers.get('content-length');
        if (length && !upstream.headers.has('content-encoding')) output.set('content-length', length);
    }
    return new Response(passthrough ? null : upstream.body, { status: upstream.status, headers: output });
}
