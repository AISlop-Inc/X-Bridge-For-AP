import { convertToApiUser } from '@fxembed/atmosphere/providers/twitter/profile';
import { processTimelineInstructions } from '@fxembed/atmosphere/providers/twitter/search';
import { buildAPITwitterStatus } from '@fxembed/atmosphere/providers/twitter/processor';
import { optOutCode, requestsOptOut, toPost, type Post, type Profile, type Twitter } from '../twitter.ts';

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

type Instructions = Parameters<typeof processTimelineInstructions>[0];
type RawStatus = ReturnType<typeof processTimelineInstructions>['statuses'][number];

// Public profiles include Relay payloads as JSON strings. Never execute the surrounding scripts.
function parseSnapshot(html: string, handle: string) {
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
    return { profile, instructions };
}

function normalizeStatus(raw: RawStatus) {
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
    return { original, quoted };
}

export function publicTwitter(transport = fetch, revoked = (_account: string, _post: string) => false): Twitter {
    const snapshots = new WeakMap<Profile, Instructions>();
    return {
        async profile(handle) {
            if (!/^[a-z0-9_]{1,15}$/.test(handle)) throw new Error('Invalid X handle');
            const response = await transport(`https://x.com/${handle}`, {
                redirect: 'error', signal: AbortSignal.timeout(20_000),
            });
            if (response.status !== 200) throw new Error(`X profile HTTP ${response.status}`);
            const snapshot = parseSnapshot(await response.text(), handle);
            if (!snapshot) return null;
            const { profile, instructions } = snapshot;
            snapshots.set(profile, instructions);
            return profile;
        },
        async timeline(profile, since) {
            const instructions = snapshots.get(profile);
            if (!instructions) throw new Error('Missing X profile snapshot');
            const { statuses } = processTimelineInstructions(instructions);
            const posts = new Map<string, Post>();
            for (const raw of statuses) {
                const { original, quoted } = normalizeStatus(raw);
                const status = await buildAPITwitterStatus({ t: key => key }, original, undefined, null, false, false);
                if (!status || !('type' in status) || status.type !== 'status') continue;
                if (!quoted && requestsOptOut(profile, status)) {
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
