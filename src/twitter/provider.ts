import type { Profile, Twitter } from '../twitter.ts';
import { authenticatedTwitter, profilePath, timelinePath } from './graphql.ts';
import { publicTwitter } from './public.ts';

export async function createTwitter(): Promise<Twitter> {
    const source = process.env.X_SOURCE || 'auto';
    if (source === 'public') return publicTwitter();
    if (source === 'auto') {
        if (!process.env.CREDENTIAL_KEY) return publicTwitter();
        return withFallback(publicTwitter(), authenticatedTwitter);
    }
    if (source !== 'fxembed') throw new Error('Invalid X_SOURCE');
    return authenticatedTwitter();
}

export function withFallback(primary: Twitter, load: () => Promise<Twitter>): Twitter {
    let secondary: Promise<Twitter> | undefined;
    const sources = new WeakMap<Profile, Twitter>();
    return {
        async profile(handle) {
            let source = primary;
            let profile;
            try {
                profile = await primary.profile(handle);
            } catch {
                source = await (secondary ??= load());
                profile = await source.profile(handle);
            }
            if (profile) sources.set(profile, source);
            return profile;
        },
        async timeline(profile, since) {
            const source = sources.get(profile);
            if (!source) throw new Error('Unknown X profile source');
            return source.timeline(profile, since);
        },
    };
}

// The provider uses global fetch, including for links in posts. Never relay through a public FxEmbed instance.
export function xOnlyFetch(transport: typeof fetch): typeof fetch {
    const allowed = new Set(['https://x.com', 'https://api.x.com', 'https://abs.twimg.com', 'https://t.co']);
    return async (input, init) => {
        const url = new URL(input instanceof Request ? input.url : input);
        if (!allowed.has(url.origin)) throw new Error(`Unexpected X provider origin: ${url.origin}`);
        const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
        // FxEmbed's in-process proxy always replaces the origin with api.x.com.
        if (method === 'GET' && url.origin === 'https://api.x.com' && [profilePath, timelinePath].includes(url.pathname)) {
            url.hostname = 'x.com';
            const request = new Request(input, init);
            const result = await transport(url, {
                headers: request.headers, signal: request.signal, redirect: 'error',
            });
            if (!result.ok) {
                await result.body?.cancel();
                throw new Error(`X ${url.pathname.split('/').at(-1)} HTTP ${result.status}`);
            }
            return result;
        }
        const request = url.origin === 'https://x.com' && method === 'GET' ? new Request(input, init) : null;
        let response = await transport(input, { ...init, redirect: 'manual' });
        if (!request) return response;
        let current = url;
        for (let hop = 0; hop < 3 && [301, 302, 303, 307, 308].includes(response.status); hop++) {
            const location = response.headers.get('location');
            if (!location) break;
            const next = new URL(location, current);
            if (next.origin !== url.origin || next.username || next.password) break;
            await response.body?.cancel();
            current = next;
            response = await transport(next, { headers: request.headers, signal: request.signal, redirect: 'manual' });
        }
        return response;
    };
}
