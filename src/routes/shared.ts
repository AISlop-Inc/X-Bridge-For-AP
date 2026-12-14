import type { Hono, Context } from 'hono';
import type { Database } from '../database.ts';
import type { Accounts } from '../accounts.ts';
import { contentType, linkedData } from '../activityPub.ts';

export type Routes = {
    app: Hono;
    db: Database;
    origin: string;
    accounts: Accounts;
    transport: typeof fetch;
};

export function respond(c: Context, document: unknown) {
    const type = c.req.header('accept')?.includes('application/ld+json') ? linkedData : contentType;
    return c.body(JSON.stringify(document), 200, { 'Content-Type': type, Vary: 'Accept', 'Cache-Control': 'no-store' });
}
