import { readFileSync } from 'node:fs';
import { setTwitterProviderEnv, setTwitterProxyRuntime } from '@fxembed/atmosphere/providers/twitter-runtime';
import { convertToApiUser, extractUserResultNode, isUserUnavailableResult } from '@fxembed/atmosphere/providers/twitter/profile';
import { pickTwitterGqlFeatures } from '@fxembed/atmosphere/providers/twitter/graphql/features';
import { UserByScreenNameQuery, UserTweetsQuery } from '@fxembed/atmosphere/providers/twitter/graphql/queries';
import { getProfileStatusesTimelineInstructions } from '@fxembed/atmosphere/providers/twitter/graphql/validators';
import { proxyTwitterJson } from '@fxembed/atmosphere/providers/twitter/proxy/handler';
import { processTimelineInstructions } from '@fxembed/atmosphere/providers/twitter/search';
import { buildAPITwitterStatus } from '@fxembed/atmosphere/providers/twitter/processor';
import type { APITwitterStatus } from '@fxembed/atmosphere/types/api-schemas';
import { Constants } from '../fxembed/src/constants.ts';
import * as credentials from '../fxembed/src/providers/twitter/proxy/credentials.ts';

export type Profile = { id: string; handle: string; name: string; avatar: string | null };
export const optOutCode = 'OptOutC401439B8CA634';

export function requestsOptOut(profile: Profile, status: APITwitterStatus) {
    return status.author.id === profile.id && !status.reposted_by
        && !status.replying_to && !status.quote && status.text.trim() === optOutCode;
}
export type Post = {
    id: string;
    text: string;
    published: number;
    sensitive: boolean;
    quote?: { id: string; authorId: string; handle: string; text: string; published: number };
    media: { type: string; url: string; name?: string }[];
};

type PublicQuote = {
    rest_id?: string;
    details?: { full_text?: string; created_at_ms?: number };
    legacy?: { possibly_sensitive?: boolean };
    core?: { user_results?: { result?: {
        rest_id?: string;
        privacy?: { protected?: boolean };
        core?: { screen_name?: string };
    } } };
};

function readQuote(quote?: PublicQuote): Post['quote'] {
    const author = quote?.core?.user_results?.result;
    const handle = author?.core?.screen_name;
    const text = quote?.details?.full_text;
    if (!quote?.rest_id || !/^\d+$/.test(quote.rest_id) || !author?.rest_id || !/^\d+$/.test(author.rest_id)) return;
    if (author.privacy?.protected !== false || !handle || !/^[a-z0-9_]{1,15}$/i.test(handle)) return;
    if (typeof text !== 'string' || text.trim() === optOutCode || quote.legacy?.possibly_sensitive) return;
    const published = quote.details?.created_at_ms;
    if (!published || !Number.isSafeInteger(published) || published < 0 || published > 8640000000000000) return;
    return { id: quote.rest_id, authorId: author.rest_id, handle, text, published };
}

export type Twitter = {
    profile(handle: string): Promise<Profile | null>;
    timeline(profile: Profile, since: number): Promise<Post[] | 'opt-out'>;
};

const profilePath = `/i/api/graphql/${UserByScreenNameQuery.queryId}/UserByScreenName`;
const timelinePath = '/i/api/graphql/Rf7jALCjMzGchW8lPvEIEw/UserOriginalsTimeline';
const profileFeatures = {
    ...pickTwitterGqlFeatures(UserByScreenNameQuery.featureKeys ?? []),
    responsive_web_profile_redirect_enabled: true,
    subscriptions_feature_can_gift_premium: false,
};
const timelineFeatures = {
    ...pickTwitterGqlFeatures(UserTweetsQuery.featureKeys ?? []),
    responsive_web_profile_redirect_enabled: true,
    rweb_cashtags_enabled: true,
    rweb_cashtags_composer_attachment_enabled: true,
    x_elections_post_context_enabled: true,
    post_ctas_fetch_enabled: false,
    longform_notetweets_inline_media_enabled: false,
    responsive_web_nested_quote_preview_enabled: true,
};

function queryUrl(path: string, variables: object, features: object, fieldToggles: object) {
    const url = new URL(path, 'https://x.com');
    url.searchParams.set('variables', JSON.stringify(variables));
    url.searchParams.set('features', JSON.stringify(features));
    url.searchParams.set('fieldToggles', JSON.stringify(fieldToggles));
    return url;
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

export function toPost(profile: Profile, status: APITwitterStatus): Post | null {
    if (status.author.id !== profile.id || status.author.protected !== false) return null;
    if (status.reposted_by || status.replying_to || !/^\d+$/.test(status.id)) return null;
    if (!Number.isSafeInteger(status.created_timestamp) || status.created_timestamp <= 0) return null;

    const media = [];
    for (const item of status.media?.all ?? []) {
        if (item.type !== 'photo' && item.type !== 'video' && item.type !== 'gif') continue;
        if (!/^https:\/\/(pbs|video)\.twimg\.com\//.test(item.url)) continue;
        media.push({
            type: item.type === 'photo' ? 'Image' : 'Video',
            url: item.url,
            name: 'altText' in item && typeof item.altText === 'string' ? item.altText : undefined,
        });
    }
    const quote = status.quote;
    return {
        id: status.id,
        quote: quote?.type === 'status' && quote.author.protected === false && !quote.possibly_sensitive &&
            /^\d+$/.test(quote.id) && /^\d+$/.test(quote.author.id) && Number.isSafeInteger(quote.created_timestamp) &&
            quote.text.trim() !== optOutCode ? {
                id: quote.id, authorId: quote.author.id, handle: quote.author.screen_name,
                text: quote.text, published: quote.created_timestamp * 1000,
            } : undefined,
        text: status.text,
        published: status.created_timestamp * 1000,
        sensitive: status.possibly_sensitive ?? false,
        media,
    };
}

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

async function authenticatedTwitter(): Promise<Twitter> {
    const credentialKey = process.env.CREDENTIAL_KEY;
    if (!credentialKey) throw new Error('CREDENTIAL_KEY is required');

    const bundle = JSON.parse(readFileSync(process.env.CREDENTIAL_FILE ?? 'fxembed/credentials.enc.json', 'utf8'));
    process.env.ENCRYPTED_CREDENTIALS = bundle.ciphertext;
    process.env.CREDENTIALS_IV = bundle.iv;
    await credentials.initCredentials(credentialKey);
    if (!credentials.hasDecryptedCredentials()) throw new Error('Missing X credentials');

    setTwitterProxyRuntime(credentials);
    setTwitterProviderEnv({
        guestBearerToken: Constants.GUEST_BEARER_TOKEN,
        baseHeaders: Constants.BASE_HEADERS,
        guestTokenMaxAge: Constants.GUEST_TOKEN_MAX_AGE,
    });
    return twitterProvider(async url => {
        const result = await proxyTwitterJson(new Request(url, {
            headers: {
                ...Constants.BASE_HEADERS,
                Authorization: Constants.GUEST_BEARER_TOKEN,
                'x-twitter-auth-type': 'OAuth2Session',
            },
            signal: AbortSignal.timeout(20_000),
        }), { CREDENTIAL_KEY: credentialKey });
        if (!result.ok) throw new Error(`X provider returned ${result.response.status}`);
        if (result.status !== 200) throw new Error(`X returned ${result.status}`);
        return result.json;
    });
}

// Public profiles include Relay payloads as JSON strings. Never execute the surrounding scripts.
export function publicTwitter(transport = fetch, revoked = (_account: string, _post: string) => false): Twitter {
    type Instructions = Parameters<typeof processTimelineInstructions>[0];
    const snapshots = new WeakMap<Profile, Instructions>();
    return {
        async profile(handle) {
            if (!/^[a-z0-9_]{1,15}$/.test(handle)) throw new Error('Invalid X handle');
            const response = await transport(`https://x.com/${handle}`, {
                redirect: 'error', signal: AbortSignal.timeout(20_000),
            });
            if (response.status !== 200) throw new Error(`X profile HTTP ${response.status}`);
            const html = await response.text();
            const timelines = new Map<string, Instructions>();
            let profile: Profile | undefined;
            for (const match of html.matchAll(/value:("(?:[^"\\]|\\.)*")/g)) {
                if (!match[1].includes('user_result_by_screen_name')) continue;
                const user = JSON.parse(JSON.parse(match[1]))?.data?.user_result_by_screen_name?.result;
                if (!user || typeof user.id !== 'string') continue;
                const instructions = user.profile_user_originals_timeline?.timeline?.instructions;
                if (Array.isArray(instructions)) timelines.set(user.id, instructions);
                if (user.core?.screen_name?.toLowerCase() !== handle || !user.privacy) continue;
                if (user.privacy.protected === true) return null;
                if (user.privacy.protected !== false || !/^\d+$/.test(user.rest_id)) continue;
                if (Buffer.from(user.id, 'base64').toString() !== `User:${user.rest_id}`) continue;
                const account = convertToApiUser(user);
                profile = { id: account.id, handle, name: account.name, avatar: account.avatar_url };
            }
            if (!profile) throw new Error('Missing public X profile');
            const instructions = timelines.get(Buffer.from(`User:${profile.id}`).toString('base64'));
            if (!instructions) throw new Error('Missing public X timeline');
            snapshots.set(profile, instructions);
            return profile;
        },
        async timeline(profile, since) {
            const instructions = snapshots.get(profile);
            if (!instructions) throw new Error('Missing X profile snapshot');
            const { statuses } = processTimelineInstructions(instructions);
            const posts = new Map<string, Post>();
            for (const raw of statuses) {
                const data = raw as typeof raw & {
                    details?: { full_text: string; created_at_ms: number };
                    quoted_tweet_results?: { result?: PublicQuote };
                    media_entities2?: unknown[];
                    url_entities?: unknown[];
                };
                if (data.details) {
                    const { full_text, created_at_ms } = data.details;
                    if (typeof full_text !== 'string' || !Number.isSafeInteger(created_at_ms)) {
                        throw new Error('Invalid public X post');
                    }
                    Object.assign(data.legacy, {
                        full_text, created_at: new Date(created_at_ms).toISOString(),
                        // Public Relay's legacy entities only contain expanded_url, without indices.
                        entities: { urls: data.url_entities ?? [], media: data.media_entities2 ?? [] },
                        extended_entities: { media: data.media_entities2 ?? [] },
                    });
                }
                const { quoted_tweet_results: quoted, ...original } = data;
                const status = await buildAPITwitterStatus({ t: key => key }, original, undefined, null, false, false);
                if (!status || !('type' in status) || status.type !== 'status') continue;
                if (!data.quoted_tweet_results && requestsOptOut(profile, status)) {
                    if (revoked(profile.id, status.id)) continue;
                    return 'opt-out';
                }
                const post = toPost(profile, status);
                if (post && post.published >= since) {
                    post.quote = readQuote(quoted?.result);
                    posts.set(post.id, post);
                }
            }
            return [...posts.values()].sort((a, b) => a.published - b.published);
        },
    };
}

export function twitterProvider(query: (url: URL) => Promise<unknown>): Twitter {
    const host = { t: (key: string) => key };
    return {
        async profile(handle) {
            const response = await query(queryUrl(profilePath, {
                screen_name: handle, withGrokTranslatedBio: true,
            }, profileFeatures, { withPayments: false, withAuxiliaryUserLabels: true }));
            const node = extractUserResultNode(response as Parameters<typeof extractUserResultNode>[0]);
            if (!node?.result) throw new Error('Missing X profile result');
            if (isUserUnavailableResult(node.result)) return null;
            const user = convertToApiUser(node.result as Parameters<typeof convertToApiUser>[0]);
            if (user.screen_name.toLowerCase() !== handle || !/^\d+$/.test(user.id)) {
                throw new Error('Unexpected X profile identity');
            }
            if (user.protected !== false) return null;
            return { id: user.id, handle, name: user.name, avatar: user.avatar_url };
        },
        async timeline(profile, since) {
            const posts = new Map<string, Post>();
            let cursor: string | null = null;
            const cursors = new Set<string>();
            for (let page = 0; page < 10; page++) {
                const response = await query(queryUrl(timelinePath, {
                    userId: profile.id,
                    count: 20,
                    cursor: cursor ?? undefined,
                    includePromotedContent: true,
                    withQuickPromoteEligibilityTweetFields: true,
                    withVoice: true,
                }, timelineFeatures, { withPayments: false, withArticlePlainText: false }));
                const instructions = getProfileStatusesTimelineInstructions(response);
                if (!instructions) throw new Error('Missing X timeline instructions');
                const { statuses, cursors: pageCursors } = processTimelineInstructions(instructions);

                let olderPosts = 0;
                for (const raw of statuses) {
                    const status = await buildAPITwitterStatus(host, raw, undefined, null, false, false);
                    if (!status || !('type' in status) || status.type !== 'status') continue;
                    if (requestsOptOut(profile, status)) return 'opt-out';
                    if (status.author.id === profile.id && status.created_timestamp * 1000 < since) olderPosts++;
                    const post = toPost(profile, status);
                    if (!post) continue;
                    if (post.published >= since) posts.set(post.id, post);
                }
                cursor = pageCursors.find(item => item.cursorType === 'Bottom')?.value ?? null;
                // 固定投稿だけで巡回を打ち切らない。
                if (!cursor || olderPosts >= 2 || !statuses.length) {
                    return [...posts.values()].sort((a, b) => a.published - b.published);
                }
                if (cursors.has(cursor)) throw new Error('Repeated timeline cursor');
                cursors.add(cursor);
            }
            throw new Error('Timeline exceeded the page limit');
        },
    };
}
