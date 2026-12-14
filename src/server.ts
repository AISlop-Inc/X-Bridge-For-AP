import { serve } from '@hono/node-server';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { lookup } from 'node:dns';
import { Agent } from 'undici';
import ipaddr from 'ipaddr.js';
import { createBridge } from './bridge.ts';
import { createTwitter, xOnlyFetch } from './twitter/provider.ts';

function required(name: string) {
    const value = process.env[name]?.trim();
    if (!value) throw new Error(`Missing ${name}`);
    return value;
}

function httpsOrigin(value: string) {
    const url = new URL(value.trim());
    if (url.protocol !== 'https:' || url.origin !== value.trim()) throw new Error('Expected HTTPS origin');
    return url.origin;
}

const origin = httpsOrigin(required('BRIDGE_ORIGIN'));

process.umask(0o077);
// Check the actual address used for the connection, including after DNS changes.
const dispatcher = new Agent({ connect: {
    lookup(host, options, callback) {
        lookup(host, { ...options, all: true }, (error, records) => {
            if (error || !records.length || records.some(r => ipaddr.process(r.address).range() !== 'unicast')) {
                return callback(error ?? new Error('Non-public address'), '', 0);
            }
            if (options.all) callback(null, records);
            else callback(null, records[0].address, records[0].family);
        });
    },
} });
const net = globalThis.fetch;
const federationFetch: typeof fetch = (input, init) => net(input, { ...init, dispatcher } as RequestInit);
globalThis.fetch = xOnlyFetch(net);
const twitter = await createTwitter();
const db = new DatabaseSync(process.env.DATABASE_PATH ?? 'bridge.sqlite');
const bridge = createBridge(db, { origin }, twitter, federationFetch);
serve({
    hostname: '127.0.0.1',
    port: Number(process.env.PORT ?? 8788),
    fetch: bridge.app.fetch,
});

async function repeat(run: () => Promise<void>, interval: number) {
    for (;;) {
        try {
            await run();
        } catch (error) {
            console.error(error);
        }
        await delay(interval);
    }
}

await Promise.all([repeat(bridge.poll, 5 * 60_000), repeat(bridge.deliver, 1000)]);
