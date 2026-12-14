import { DurableObject } from 'cloudflare:workers';
import type { StatementSync } from 'node:sqlite';
import { createBridge } from './bridge.ts';
import { publicTwitter } from './twitter.ts';

function database(sql: SqlStorage) {
    return {
        exec(query: string) { sql.exec(query); },
        prepare(query: string) {
            return {
                all: (...args: SqlStorageValue[]) => sql.exec(query, ...args).toArray(),
                get: (...args: SqlStorageValue[]) => sql.exec(query, ...args).toArray()[0],
                run: (...args: SqlStorageValue[]) => {
                    sql.exec(query, ...args);
                    return { changes: sql.exec('SELECT changes() AS n').one().n };
                },
            } as unknown as StatementSync;
        },
    };
}

export class BridgeStore extends DurableObject<Env> {
    private bridge = createBridge(database(this.ctx.storage.sql), {
        origin: this.env.BRIDGE_ORIGIN,
    }, publicTwitter(fetch, (account, post) => this.ctx.storage.sql.exec(
        'SELECT 1 FROM revokedOptOuts WHERE account=? AND post=?', account, post,
    ).toArray().length > 0), (input, init) => {
        const url = new URL(String(input));
        if ((init?.method === 'GET' || init?.method === 'HEAD') &&
            (url.hostname === 'pbs.twimg.com' || url.hostname === 'video.twimg.com')) {
            return fetch(input, { ...init, cf: { cacheEverything: true, cacheTtlByStatus: { '200': 3600, '400-599': 0 } } });
        }
        return fetch(input, init);
    }, fn => this.ctx.storage.transactionSync(fn));

    constructor(ctx: DurableObjectState, env: Env) {
        super(ctx, env);
        ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS revokedOptOuts (account TEXT, post TEXT, PRIMARY KEY(account, post))');
    }

    async fetch(request: Request) {
        if (new URL(request.url).pathname === '/healthz') {
            this.ctx.storage.sql.exec('SELECT 1').one();
            return Response.json({ ok: true });
        }
        const response = await this.bridge.app.fetch(request);
        const inbox = request.method === 'POST' && response.status === 202;
        if (inbox || new URL(request.url).pathname.endsWith('/outbox')) {
            const next = inbox ? Date.now() : this.bridge.nextWake();
            if (next !== null) {
                const wake = Math.max(Date.now() + 1000, next);
                if ((await this.ctx.storage.getAlarm() ?? Infinity) > wake) await this.ctx.storage.setAlarm(wake);
            }
        }
        return response;
    }

    async alarm() {
        const storage = this.ctx.storage;
        try {
            await this.bridge.deliver();
            await this.bridge.poll();
        } finally {
            const next = this.bridge.nextWake();
            if (next !== null) await storage.setAlarm(Math.max(Date.now() + 1000, next));
        }
    }
}

export default {
    fetch(request: Request, env: Env, ctx: ExecutionContext) {
        if (new URL(request.url).origin !== env.BRIDGE_ORIGIN) return new Response(null, { status: 404 });
        // The original namespace key holds the Actor keys and opt-out history across domain changes.
        return ctx.exports.BridgeStore.getByName('https://typeany-x-bridge.mattya.workers.dev').fetch(request);
    },
};
