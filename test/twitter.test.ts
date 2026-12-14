import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { optOutCode, requestsOptOut } from '../src/twitter.ts';
import { publicTwitter } from '../src/twitter/public.ts';
import { twitterProvider } from '../src/twitter/graphql.ts';
import { withFallback, xOnlyFetch } from '../src/twitter/provider.ts';
import type { APITwitterStatus } from '@fxembed/atmosphere/types/api-schemas';
import { createActivity } from '../src/activityPub.ts';

test('only a standalone opt-out by the matching X account counts', () => {
    const profile = { id: '42', name: 'Alice', handle: 'alice', avatar: null };
    const post = { author: { id: '42' }, text: optOutCode } as APITwitterStatus;
    assert.ok(requestsOptOut(profile, post));
    for (const fields of [
        { text: `Example: ${optOutCode}` }, { author: { id: '43' } },
        { reposted_by: {} }, { quote: {} }, { replying_to: {} },
    ]) {
        assert.equal(requestsOptOut(profile, { ...post, ...fields } as APITwitterStatus), false);
    }
});

function fixture(path: string) {
    return JSON.parse(readFileSync(`fxembed/test/mocks/${path}.json`, 'utf8'));
}

test('public X snapshots preserve author, text and date and detect opt-out without a second request', async () => {
    const user = fixture('UserByScreenName/x').data.user.result;
    user.core = { screen_name: 'x', name: 'X' };
    user.privacy = { protected: false };
    const timeline = fixture('UserTweets/783214').data.user.result.timeline.timeline;
    const tweet = timeline.instructions[1].entries[0].content.itemContent.tweet_results.result;
    tweet.core.user_results.result = user;
    tweet.legacy.entities = { urls: [{ expanded_url: 'https://example.org/' }], media: [{ expanded_url: 'https://example.org/image' }] };
    tweet.details = { full_text: 'hello "X"', created_at_ms: 1797252433000 };
    const embed = (result: object) => 'value:' + JSON.stringify(JSON.stringify({
        data: { user_result_by_screen_name: { result } },
    }));
    let calls = 0;
    const revoked = new Set<string>();
    const source = publicTwitter(async url => {
        assert.equal(url, 'https://x.com/x');
        calls++;
        return new Response(embed(user) + embed({ id: user.id, profile_user_originals_timeline: { timeline } }));
    }, (account, post) => revoked.has(`${account}/${post}`));
    const posts = await source.timeline((await source.profile('x'))!, 0);
    assert.ok(Array.isArray(posts));
    assert.equal(posts[0].text, tweet.details.full_text);
    assert.equal(posts[0].published, tweet.details.created_at_ms);
    tweet.quoted_tweet_results = { result: {
        rest_id: '123', core: { user_results: { result: {
            rest_id: '456', core: { screen_name: 'quoted' }, privacy: { protected: false },
        } } },
        details: { full_text: '<quoted> & text', created_at_ms: 1797252033000 },
    } };
    const quoted = await source.timeline((await source.profile('x'))!, 0);
    assert.ok(Array.isArray(quoted));
    const content = createActivity('https://bridge.example/users/1', quoted[0]).object.content;
    assert.equal(quoted[0].quote?.authorId, '456');
    assert.match(content, /https:\/\/x.com\/i\/status\/123/);
    assert.doesNotMatch(content, /blockquote|quoted/);
    tweet.quoted_tweet_results.result.core.user_results.result.privacy.protected = true;
    const hidden = await source.timeline((await source.profile('x'))!, 0);
    assert.ok(Array.isArray(hidden));
    assert.equal(hidden[0].quote, undefined);
    delete tweet.quoted_tweet_results;
    tweet.details.full_text = optOutCode;
    assert.equal(await source.timeline((await source.profile('x'))!, Date.now()), 'opt-out');
    assert.equal(calls, 4);
    revoked.add(`${user.rest_id}/${tweet.rest_id}`);
    assert.deepEqual(await source.timeline((await source.profile('x'))!, 0), []);
    tweet.rest_id = '2132457382081122477';
    assert.equal(await source.timeline((await source.profile('x'))!, 0), 'opt-out');
    user.privacy.protected = true;
    assert.equal(await source.profile('x'), null);
});

test('only a failed lookup uses the fallback, and its timeline stays paired', async () => {
    let loads = 0;
    const provider = withFallback({
        async profile(handle) { if (handle === 'private') return null; throw new Error('missing page'); },
        async timeline() { throw new Error('wrong provider'); },
    }, async () => {
        loads++;
        return {
            async profile(handle) { return { handle, id: '42', name: 'Alice', avatar: null }; },
            async timeline() { return 'opt-out'; },
        };
    });
    assert.equal(await provider.profile('private'), null);
    assert.equal(loads, 0);
    assert.equal(await provider.timeline((await provider.profile('alice'))!, 0), 'opt-out');
    assert.equal(loads, 1);
});

test('the X provider cannot contact public relays or follow redirects to them', async () => {
    const calls: string[] = [];
    const guarded = xOnlyFetch(async (input, init) => {
        calls.push(String(input));
        assert.equal(init?.redirect, 'manual');
        return Response.redirect('https://api.fxtwitter.com/');
    });
    await assert.rejects(guarded('https://api.fxtwitter.com/'), /Unexpected/);
    await assert.rejects(guarded(new Request('https://fxtwitter.com/')), /Unexpected/);
    const response = await guarded('https://t.co/example');
    assert.equal(response.status, 302);
    assert.deepEqual(calls, ['https://t.co/example']);
});

test('only follows same-origin X GET redirects, checking each hop', async () => {
    const calls: string[] = [];
    const guarded = xOnlyFetch(async (input, init) => {
        calls.push(String(input));
        assert.equal(init?.redirect, 'manual');
        return Response.redirect(calls.length === 1 ? 'https://x.com/' : 'https://fxtwitter.com/', 307);
    });
    assert.equal((await guarded('https://x.com/home')).status, 307);
    assert.deepEqual(calls, ['https://x.com/home', 'https://x.com/']);
});

test('web requests use the X origin and stop on the first HTTP failure', async () => {
    const calls: string[] = [];
    const guarded = xOnlyFetch(async (input, init) => {
        const url = new URL(String(input));
        calls.push(url.origin);
        assert.equal(init?.redirect, 'error');
        assert.equal(url.searchParams.get('variables'), '{"screen_name":"x","withGrokTranslatedBio":true}');
        return new Response(null, { status: 404 });
    });
    const provider = twitterProvider(async url => {
        url.hostname = 'api.x.com';
        return guarded(new Request(url));
    });
    await assert.rejects(provider.profile('x'), /UserByScreenName HTTP 404/);
    assert.deepEqual(calls, ['https://x.com']);
});

test('missing data is not an explicit unavailable profile', async () => {
    const provider = twitterProvider(async () => ({ errors: [{ message: 'unavailable' }] }));
    await assert.rejects(provider.profile('x'), /Missing X profile/);
});

test('local FxEmbed handles GraphQL profiles, timeline cursors and author filtering', async t => {
    t.mock.method(globalThis, 'fetch', () => {
        throw new Error('Network disabled');
    });
    const pages: (string | null)[] = [];
    const provider = twitterProvider(async url => {
        assert.equal(url.origin, 'https://x.com');
        const operation = url.pathname.split('/').at(-1);
        if (operation === 'UserByScreenName') return fixture('UserByScreenName/x');
        assert.equal(operation, 'UserOriginalsTimeline');
        const { cursor } = JSON.parse(url.searchParams.get('variables')!);
        pages.push(cursor ?? null);
        const timeline = fixture('UserTweets/783214').data.user.result.timeline;
        if (cursor) timeline.timeline.instructions = [];
        return { data: { user: { result: { timeline } } } };
    });
    const profile = await provider.profile('x');
    assert.equal(profile?.id, '783214');
    assert.deepEqual(await provider.timeline(profile!, 0), []);
    assert.equal(pages.length, 2);
    const posts = await provider.timeline({ ...profile!, id: '2924333576', handle: 'rtwlz' }, 0);
    assert.ok(Array.isArray(posts));
    assert.equal(posts.length, 1);
    assert.equal(posts[0].id, '2036082537949434164');
    assert.match(posts[0].text, /BBC news/);
});
