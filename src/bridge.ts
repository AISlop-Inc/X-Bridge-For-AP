import { Hono } from 'hono';
import { createAccounts } from './accounts.ts';
import { initializeDatabase, type Database, type Transaction } from './database.ts';
import { createDelivery } from './delivery.ts';
import { landingPage } from './landingPage.ts';
import { registerActors } from './routes/actors.ts';
import { registerInbox } from './routes/inbox.ts';
import { registerOutbox } from './routes/outbox.ts';
import { createSync } from './sync.ts';
import type { Twitter } from './twitter.ts';

export { pollInterval } from './sync.ts';

export function createBridge(
    db: Database,
    { origin }: { origin: string },
    twitter: Twitter,
    transport = fetch,
    transactionSync?: Transaction,
) {
    const transaction = initializeDatabase(db, transactionSync);
    const accounts = createAccounts(db, transaction, twitter, origin);
    const { poll, nextWake, backfill } = createSync(db, transaction, accounts, twitter);
    const deliver = createDelivery(db, accounts, transport);

    const app = new Hono();
    const routes = { app, db, accounts, transport, origin };
    app.get('/', c => c.html(landingPage(new URL(origin).host)));
    registerActors(routes);
    registerOutbox(routes, backfill);
    registerInbox(routes, transaction);

    return { app, poll, deliver, nextWake };
}
