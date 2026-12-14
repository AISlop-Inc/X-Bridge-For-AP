import { createHash } from 'node:crypto';
import type { Post, Profile } from './twitter.ts';
import { integrityContext, multikeyContext } from './proof.ts';

const context = 'https://www.w3.org/ns/activitystreams';
export const publicAudience = `${context}#Public`;
export const contentType = 'application/activity+json';
export const linkedData = `application/ld+json; profile="${context}"`;

export function xProfileUrl(handle: string) {
    return `https://x.com/${encodeURIComponent(handle)}`;
}

export function actorDocument(actor: string, profile: Profile, publicKeyPem: string, publicKeyMultibase: string) {
    const profileUrl = xProfileUrl(profile.handle);
    return {
        '@context': [
            context,
            'https://w3id.org/security/v1',
            integrityContext,
            'https://www.w3.org/ns/did/v1',
            multikeyContext,
            { PropertyValue: 'http://schema.org#PropertyValue', value: 'http://schema.org#value' },
        ],
        id: actor,
        type: 'Service',
        preferredUsername: profile.handle,
        name: profile.name,
        // Misskey requires the profile URL and Actor ID to share a host on refresh.
        url: actor,
        attachment: [{
            type: 'PropertyValue',
            name: 'X',
            value: `<a href="${profileUrl}">${profileUrl}</a>`,
        }],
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
