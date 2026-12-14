import type { APITwitterStatus } from '@fxembed/atmosphere/types/api-schemas';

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

export type Twitter = {
    profile(handle: string): Promise<Profile | null>;
    timeline(profile: Profile, since: number): Promise<Post[] | 'opt-out'>;
};

function readStatusQuote(quote: APITwitterStatus['quote']): Post['quote'] {
    if (quote?.type !== 'status' || quote.author.protected !== false || quote.possibly_sensitive) return;
    if (!/^\d+$/.test(quote.id) || !/^\d+$/.test(quote.author.id)) return;
    if (!Number.isSafeInteger(quote.created_timestamp) || quote.text.trim() === optOutCode) return;

    return {
        id: quote.id,
        authorId: quote.author.id,
        handle: quote.author.screen_name,
        text: quote.text,
        published: quote.created_timestamp * 1000,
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

    return {
        id: status.id,
        quote: readStatusQuote(status.quote),
        text: status.text,
        published: status.created_timestamp * 1000,
        sensitive: status.possibly_sensitive ?? false,
        media,
    };
}
