import 'temporal-polyfill/global';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { signObject, verifyObject } from '@fedify/fedify';
import { Accept, Create, Follow, Note } from '@fedify/fedify/vocab';
import { actorDocument } from '../src/activityPub.ts';
import { signEdHeaders, signHeaders, verifySignature } from '../src/signatures.ts';
import { createBridge } from '../src/bridge.ts';
import { edKeys, signActivity } from '../src/proof.ts';
import type { Post, Twitter } from '../src/twitter.ts';

const origin = 'https://bridge.example';
const peer = 'https://typeany.example';
const sender = `${peer}/users/123`;
const actor = `${origin}/users/42`;
const settings = { origin };
const profile = { handle: 'alice', id: '42', name: 'Alice', avatar: null };

test('Outbox backfills recent home posts before Follow without sending or starting polling', async t => {
    const db = new DatabaseSync(':memory:');
    t.after(() => db.close());
    const now = Date.now();
    const recent = { id: '99', published: now - 86400_000, text: 'yesterday', media: [], sensitive: false };
    let reads = 0;
    const { app, nextWake } = createBridge(db, settings, {
        profile: async () => profile,
        timeline: async () => {
            reads++;
            return [{ ...recent, id: '98', published: now - 8 * 86400_000 }, recent];
        },
    });
    await app.request(`${origin}/.well-known/webfinger?resource=acct:alice@bridge.example`);
    const outbox = `${actor}/outbox`;
    const root = await (await app.request(outbox)).json() as { first: string; totalItems: number };
    assert.equal(root.totalItems, 1);
    const page = await (await app.request(root.first)).json() as { orderedItems: { object: { id: string; published: string } }[] };
    assert.equal(page.orderedItems[0].object.id, `${actor}/notes/99`);
    assert.equal(page.orderedItems[0].object.published, new Date(recent.published).toISOString());
    assert.equal((await app.request(`${actor}/notes/99`)).status, 200);
    assert.equal(reads, 2);
    assert.equal(nextWake(), recent.published + 7 * 86400_000);
    assert.equal(db.prepare('SELECT 1 FROM deliveries').get(), undefined);
    assert.equal(db.prepare('SELECT 1 FROM polling').get(), undefined);
});

test('idle accounts slow down, resume on new posts and never wake early for a blocked delivery', async t => {
    const db = new DatabaseSync(':memory:');
    t.after(() => db.close());
    const posts: Post[] = [];
    const bridge = createBridge(db, settings, { profile: async () => profile, timeline: async () => posts });
    await bridge.app.request(`${origin}/.well-known/webfinger?resource=acct:alice@bridge.example`);
    const start = Date.now();
    const minute = 60_000;
    db.prepare('INSERT INTO follows VALUES(?,?,?,?,?,?)').run('42', sender, 'follow', sender + '/inbox', start, 0);
    db.prepare('UPDATE accounts SET checked=?').run(start);
    const restarted = createBridge(db, settings, { profile: async () => profile, timeline: async () => posts });
    for (const [elapsed, interval] of [[60, 15], [1440, 60], [43200, 360]]) {
        const now = start + elapsed * minute;
        await restarted.poll(now);
        assert.equal(restarted.nextWake(), now + interval * minute);
    }
    const now = start + 43560 * minute;
    posts.push({ id: '10', published: now, text: 'Back', sensitive: false, media: [] });
    await restarted.poll(now);
    db.prepare('UPDATE deliveries SET due=?').run(now + 10 * minute);
    db.prepare('INSERT INTO deliveries(account,sender,body) VALUES(?,?,?)').run('42', sender, '{}');
    assert.equal(restarted.nextWake(), now + 5 * minute);
});

test('WebFinger resolves public handles on demand and rejects invalid names before lookup', async t => {
    const db = new DatabaseSync(':memory:');
    t.after(() => db.close());
    const calls: string[] = [];
    const { app } = createBridge(db, settings, {
        async profile(handle) {
            calls.push(handle);
            return handle === 'private' ? null : { ...profile, handle };
        },
        async timeline() { return []; },
    });
    const find = (handle: string) => app.request(`${origin}/.well-known/webfinger?resource=acct:${handle}@bridge.example`);
    assert.equal((await find('bad/name')).status, 404);
    assert.equal((await find('private')).status, 404);
    assert.equal((await find('Other_User')).status, 200);
    const browser = { headers: { Accept: 'text/html,application/xhtml+xml,*/*;q=0.8' } };
    const redirect = await app.request(actor, browser);
    assert.equal(redirect.status, 302);
    assert.equal(redirect.headers.get('location'), 'https://x.com/other_user');
    assert.equal(redirect.headers.get('vary'), 'Accept');
    assert.equal(redirect.headers.get('cache-control'), 'no-store');
    assert.equal((await app.request(`${origin}/users/999`, browser)).status, 404);

    for (const Accept of ['application/activity+json', 'application/ld+json; profile="https://www.w3.org/ns/activitystreams"', '*/*', 'text/html;q=0']) {
        const response = await app.request(actor, { headers: { Accept } });
        assert.equal(response.status, 200);
        assert.equal((await response.json() as { id: string }).id, actor);
    }
    assert.deepEqual(calls, ['private', 'other_user']);
});

test('WebFinger → signed Follow → Accept → new posts only → signed Undo', async t => {
    const db = new DatabaseSync(':memory:');
    t.after(() => db.close());
    const rsa = generateKeyPairSync('rsa', {
        modulusLength: 2048,
        publicKeyEncoding: { type: 'spki', format: 'pem' },
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const ed = edKeys();
    const remote = actorDocument(sender, profile, rsa.publicKey, ed.multibase);
    const delivered: Request[] = [];
    const video = 'https://video.twimg.com/ext_tw_video/123/example.mp4';
    const transport: typeof fetch = async (input, init) => {
        if (String(input) === video) {
            const headers = new Headers(init?.headers);
            assert.equal(headers.get('range'), 'bytes=1-2');
            assert.equal(headers.has('cookie'), false);
            assert.equal(init?.redirect, 'error');
            return new Response('bc', { status: 206, headers: {
                'content-type': 'video/mp4', 'content-range': 'bytes 1-2/3', 'set-cookie': 'test=1',
            } });
        }
        if (String(input) === sender) return Response.json(remote);
        assert.equal(String(input), remote.inbox);
        delivered.push(new Request(remote.inbox, init));
        return new Response(null, { status: 202 });
    };
    let polls = 0;
    let withdraw = false;
    const posts: Post[] = [];
    const twitter: Twitter = {
        profile: async handle => handle === 'bob' ? { ...profile, id: '55', handle, name: 'Bob' } : profile,
        timeline: async user => {
            if (user.id === '55') return [];
            polls++;
            return withdraw ? 'opt-out' : posts;
        },
    };
    const { app, poll, deliver, nextWake } = createBridge(db, settings, twitter, transport);
    const finger = await app.request(`${origin}/.well-known/webfinger?resource=acct:Alice@bridge.example`);
    const descriptor = await finger.json() as { links: { href: string }[] };
    assert.equal(descriptor.links[0].href, actor);
    const document = await (await app.request(actor)).json() as ReturnType<typeof actorDocument> & { summary?: string };
    assert.equal(document.name, 'Alice');
    assert.equal(new URL(document.url).host, new URL(document.id).host);
    assert.match(document.attachment[0].value, /href="https:\/\/x\.com\/alice"/);
    assert.equal(document.summary, undefined);
    assert.match(document.assertionMethod[0].publicKeyMultibase, /^z6Mk/);
    assert.equal((await app.request(`${actor}/outbox`)).status, 200);
    const follow = { id: `${peer}/follows/1`, type: 'Follow', actor: sender, object: actor };
    const inbox = `${actor}/inbox`;
    const body = JSON.stringify(follow);
    const headers = signHeaders(sender, rsa.privateKey, new URL(inbox), body);
    assert.equal((await app.request(inbox, { method: 'POST', headers, body: body + ' ' })).status, 401);
    for (let i = 0; i < 2; i++) {
        assert.equal((await app.request(inbox, { method: 'POST', headers, body })).status, 202);
    }
    await deliver();
    const start = Date.now() - 300_000;
    db.prepare('UPDATE follows SET start=?').run(start);
    posts.push(
        { id: '1', text: 'old', published: start - 1, sensitive: false, media: [] },
        { id: '2', text: '<new>', published: start, sensitive: false, media: [{ type: 'Video', url: video }],
            quote: { id: '77', authorId: '55', handle: 'bob', text: '<quoted> & text', published: start - 60000 } },
    );
    const beforeQueue = Date.now();
    await poll(start);
    const afterQueue = Date.now();
    await poll(start + 1000);
    assert.equal(polls, 3);
    await deliver();
    await deliver();
    assert.equal(delivered.length, 2);
    assert.equal(nextWake(), start + 300_000);
    const loader = async (url: string) => {
        assert.equal(url.split('#')[0], actor);
        return { contextUrl: null, documentUrl: actor, document };
    };
    let quoteUrl = '';
    for (const [index, request] of delivered.entries()) {
        const payload = await request.text();
        const message = JSON.parse(payload);
        const target = await verifySignature(request, payload, new URL(actor), sender, rsa.privateKey, async () => Response.json(document));
        assert.equal(target?.href, inbox);
        if (index === 0) {
            assert.deepEqual(message.object, follow);
            assert.ok(await verifyObject(Accept, message, { documentLoader: loader }));
        } else {
            assert.equal(message.object.content, '<p>&lt;new&gt;</p>');
            assert.equal(message.published, message.object.published);
            const published = Date.parse(message.object.published);
            assert.ok(published >= beforeQueue && published <= afterQueue);
            const stored = await (await app.request(message.object.id)).json() as { published: string };
            assert.equal(stored.published, message.published);
            quoteUrl = message.object.quoteUrl;
            assert.equal(message.object._misskey_quote, quoteUrl);
            assert.ok(quoteUrl.startsWith(`${origin}/users/55/quotes/`));
            const parsed = await Create.fromJsonLd(message);
            const note = await parsed.getObject();
            assert.ok(note instanceof Note);
            assert.equal(note.quoteUrl?.href, quoteUrl);
            const source = await (await app.request(quoteUrl)).json() as Record<string, string>;
            assert.equal(source.type, 'Note');
            assert.equal(source.id, quoteUrl);
            assert.equal(source.attributedTo, `${origin}/users/55`);
            assert.equal(source.content, '<p>&lt;quoted&gt; &amp; text</p>');
            assert.equal(source.published, new Date(start - 60000).toISOString());
            assert.equal((await app.request(source.attributedTo)).status, 200);
            assert.equal((await app.request(`${origin}/users/55/quotes/77`)).status, 404);
            const media = message.object.attachment[0].url;
            assert.ok(media.startsWith(`${actor}/media/`));
            const stream = await app.request(media, { headers: { range: 'bytes=1-2', cookie: 'private=1' } });
            assert.equal(stream.status, 206);
            assert.equal(stream.headers.get('content-range'), 'bytes 1-2/3');
            assert.equal(stream.headers.has('set-cookie'), false);
            assert.equal(await stream.text(), 'bc');
            assert.deepEqual(message.to, [`${actor}/followers`]);
            assert.deepEqual(message.object.to, message.to);
            assert.deepEqual(message.cc, ['https://www.w3.org/ns/activitystreams#Public']);
            assert.deepEqual(message.object.cc, message.cc);
            assert.ok(await verifyObject(Create, message, { documentLoader: loader }));
        }
    }

    const undo = signActivity(JSON.stringify({
        '@context': 'https://www.w3.org/ns/activitystreams',
        type: 'Undo', actor: sender, object: follow,
    }), sender, ed.signingKey);
    const url = new URL(`${actor}/notes/2`);
    const get = { headers: signHeaders(sender, rsa.privateKey, url) };
    assert.equal((await app.request(url.href)).status, 200);
    assert.equal((await app.request(`${actor}/notes/1`)).status, 404);
    assert.equal((await app.request(`${url.href}/activity`)).status, 200);
    assert.equal((await app.request(url.href, get)).status, 200);
    const outbox = document.outbox;
    const readOutbox = async (href: string) => {
        const response = await app.request(href, {
            headers: signHeaders(sender, rsa.privateKey, new URL(href)),
        });
        assert.equal(response.status, 200);
        return await response.json() as {
            type: string; totalItems: number; first: string; next: string; partOf: string;
            orderedItems: { type: string; object: { id: string } }[];
        };
    };
    for (let id = 3; id <= 23; id++) {
        posts.push({ ...posts[1], id: String(id), quote: undefined });
    }
    await poll(start + 300_000);
    const root = await readOutbox(outbox);
    assert.equal(root.type, 'OrderedCollection');
    assert.equal(root.totalItems, 22);
    const first = await readOutbox(root.first);
    assert.equal(first.type, 'OrderedCollectionPage');
    assert.equal(first.partOf, outbox);
    assert.equal(first.orderedItems.length, 20);
    const last = await readOutbox(first.next);
    assert.equal(last.orderedItems.length, 2);
    assert.equal(last.next, undefined);
    const all = [...first.orderedItems, ...last.orderedItems];
    assert.ok(all.every(item => item.type === 'Create'));
    assert.equal(new Set(all.map(item => item.object.id)).size, 22);
    assert.ok(!all.some(item => item.object.id === `${actor}/notes/1`));
    const anonymous = await app.request(root.first);
    assert.deepEqual(await anonymous.json(), first);
    const edPage = await app.request(root.first, {
        headers: await signEdHeaders(sender, ed.signingKey, new URL(root.first)),
    });
    assert.deepEqual(await edPage.json(), first);
    const options = { method: 'POST', headers: { 'content-type': 'application/activity+json' } };
    assert.equal((await app.request(inbox, { ...options, body: undo.replace('/follows/1', '/follows/2') })).status, 401);
    assert.equal((await app.request(inbox, { ...options, body: undo })).status, 202);
    assert.equal((await app.request(url.href, get)).status, 200);
    db.prepare(`UPDATE posts SET body=json_remove(body, '$.cc', '$.object.cc') WHERE post='2'`).run();
    assert.equal((await app.request(url.href)).status, 404);
    assert.equal((await app.request(`${url.href}/activity`)).status, 404);
    assert.equal((await readOutbox(outbox)).totalItems, 21);
    await poll();
    assert.equal(polls, 4);
    assert.equal(db.prepare('SELECT 1 FROM polling').get(), undefined);

    const edHeaders = await signEdHeaders(sender, ed.signingKey, new URL(inbox), body);
    const signed = { method: 'POST', headers: edHeaders, body };
    assert.equal((await app.request(inbox, { ...signed, body: body + ' ' })).status, 401);
    assert.equal((await app.request(`${inbox}?other=1`, signed)).status, 401);
    assert.equal((await app.request(inbox, signed)).status, 202);
    await deliver();
    const accept = delivered.at(-1)!;
    assert.match(accept.headers.get('signature-input')!, /alg="ed25519"/);
    const accepted = await verifySignature(accept, await accept.text(), new URL(actor), sender, rsa.privateKey, async () => Response.json(document));
    assert.equal(accepted?.href, inbox);
    withdraw = true;
    await poll();
    await deliver();
    const deletion = await delivered.at(-1)!.json() as { type: string; object: string };
    assert.equal(deletion.type, 'Delete');
    assert.equal(deletion.object, actor);
    assert.equal(db.prepare('SELECT 1 FROM posts').get(), undefined);
    assert.equal(db.prepare('SELECT 1 FROM media').get(), undefined);
    assert.equal((await app.request(quoteUrl)).status, 404);
    assert.equal(db.prepare('SELECT 1 FROM follows').get(), undefined);
    const restarted = createBridge(db, settings, twitter, transport);
    assert.equal((await restarted.app.request(actor)).status, 404);
    assert.equal((await restarted.app.request(`${origin}/.well-known/webfinger?resource=acct:alice@bridge.example`)).status, 404);
    await restarted.poll();
    assert.equal(polls, 5);
});

test('a Fedify Ed25519 Follow can be independently authenticated without an HTTP signature', async t => {
    const db = new DatabaseSync(':memory:');
    t.after(() => db.close());
    const keys = edKeys();
    const privateKey = await crypto.subtle.importKey(
        'pkcs8', Buffer.from(keys.signingKey.replace(/-----[^-]+-----/g, ''), 'base64'), 'Ed25519', true, ['sign'],
    );
    const remote = actorDocument(sender, profile, '', keys.multibase);
    const { app } = createBridge(db, settings, {
        profile: async () => profile,
        timeline: async () => [],
    }, async () => Response.json(remote));
    await app.request(`${origin}/.well-known/webfinger?resource=acct:alice@bridge.example`);
    const follow = new Follow({
        id: new URL(`${peer}/follows/2`),
        actor: new URL(sender),
        object: new URL(actor),
    });
    const signed = await signObject(follow, privateKey, new URL(`${sender}#ed25519`));
    const response = await app.request(`${actor}/inbox`, {
        method: 'POST',
        headers: { 'content-type': 'application/activity+json' },
        body: JSON.stringify(await signed.toJsonLd({ format: 'compact' })),
    });
    assert.equal(response.status, 202);
    assert.equal(db.prepare('SELECT sender FROM follows').get()?.sender, sender);
});
