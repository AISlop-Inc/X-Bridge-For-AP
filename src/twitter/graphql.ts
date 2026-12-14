import { readFileSync } from 'node:fs';
import { setTwitterProviderEnv, setTwitterProxyRuntime } from '@fxembed/atmosphere/providers/twitter-runtime';
import { convertToApiUser, extractUserResultNode, isUserUnavailableResult } from '@fxembed/atmosphere/providers/twitter/profile';
import { pickTwitterGqlFeatures } from '@fxembed/atmosphere/providers/twitter/graphql/features';
import { UserByScreenNameQuery, UserTweetsQuery } from '@fxembed/atmosphere/providers/twitter/graphql/queries';
import { getProfileStatusesTimelineInstructions } from '@fxembed/atmosphere/providers/twitter/graphql/validators';
import { proxyTwitterJson } from '@fxembed/atmosphere/providers/twitter/proxy/handler';
import { processTimelineInstructions } from '@fxembed/atmosphere/providers/twitter/search';
import { buildAPITwitterStatus } from '@fxembed/atmosphere/providers/twitter/processor';
import { Constants } from '../../fxembed/src/constants.ts';
import * as credentials from '../../fxembed/src/providers/twitter/proxy/credentials.ts';
import { requestsOptOut, toPost, type Twitter, type Post } from '../twitter.ts';

export const profilePath = `/i/api/graphql/${UserByScreenNameQuery.queryId}/UserByScreenName`;
export const timelinePath = '/i/api/graphql/Rf7jALCjMzGchW8lPvEIEw/UserOriginalsTimeline';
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

export async function authenticatedTwitter(): Promise<Twitter> {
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
