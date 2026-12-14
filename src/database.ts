import type { DatabaseSync } from 'node:sqlite';

export type Database = Pick<DatabaseSync, 'exec' | 'prepare'>;
export type Transaction = (fn: () => void) => void;

export function initializeDatabase(db: Database, transactionSync?: Transaction) {
    if (!transactionSync) db.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL;');
    db.exec(`
        CREATE TABLE IF NOT EXISTS accounts (
            id TEXT PRIMARY KEY, handle TEXT UNIQUE NOT NULL, name TEXT NOT NULL, avatar TEXT,
            publicKey TEXT NOT NULL, privateKey TEXT NOT NULL, multibase TEXT NOT NULL,
            signingKey TEXT NOT NULL, checked INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS follows (
            account TEXT REFERENCES accounts(id), sender TEXT, followId TEXT, inbox TEXT, start INTEGER, rfc9421 INTEGER,
            PRIMARY KEY(account, sender)
        );
        CREATE TABLE IF NOT EXISTS deliveries (
            seq INTEGER PRIMARY KEY AUTOINCREMENT, account TEXT, sender TEXT, body TEXT,
            attempts INTEGER NOT NULL DEFAULT 0, due INTEGER NOT NULL DEFAULT 0,
            FOREIGN KEY(account, sender) REFERENCES follows(account, sender) ON DELETE CASCADE
        );
        CREATE TABLE IF NOT EXISTS posts (
            account TEXT, post TEXT, published INTEGER, body TEXT, PRIMARY KEY(account, post)
        );
        CREATE INDEX IF NOT EXISTS byPublication ON posts(account, published DESC, post DESC);
        CREATE INDEX IF NOT EXISTS byRecipient ON deliveries(account, sender, seq);
        CREATE TABLE IF NOT EXISTS receipts (signature TEXT PRIMARY KEY, expires INTEGER);
        CREATE TABLE IF NOT EXISTS optOuts (account TEXT PRIMARY KEY);
        CREATE TABLE IF NOT EXISTS withdrawnHandles (handle TEXT PRIMARY KEY, expires INTEGER);
        CREATE TABLE IF NOT EXISTS media (
            account TEXT, post TEXT, key TEXT, url TEXT, PRIMARY KEY(account, post, key),
            FOREIGN KEY(account, post) REFERENCES posts(account, post) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS mediaLookup ON media(account, key);
        CREATE TABLE IF NOT EXISTS quotedNotes (
            account TEXT, post TEXT, author TEXT, url TEXT, body TEXT, PRIMARY KEY(account, post),
            FOREIGN KEY(account, post) REFERENCES posts(account, post) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS byQuote ON quotedNotes(author, url);
        CREATE INDEX IF NOT EXISTS postExpiry ON posts(published);
        CREATE TABLE IF NOT EXISTS backfills (account TEXT PRIMARY KEY, refreshed INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS polling (
            account TEXT PRIMARY KEY, due INTEGER NOT NULL, lastActive INTEGER NOT NULL, failures INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS pollDue ON polling(due);
        INSERT OR IGNORE INTO polling(account, due, lastActive)
            SELECT id, 0, checked FROM accounts WHERE id IN (SELECT account FROM follows)
            AND id NOT IN (SELECT account FROM optOuts);
    `);

    function transaction(fn: () => void) {
        if (transactionSync) return transactionSync(fn);
        db.exec('BEGIN IMMEDIATE');
        try {
            fn();
            db.exec('COMMIT');
        } catch (error) {
            db.exec('ROLLBACK');
            throw error;
        }
    }

    return transaction;
}
