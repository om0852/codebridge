import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { MongoClient } from 'mongodb';

const TABLES = ['users', 'invites', 'sessions', 'devices', 'pairings', 'clients', 'grants', 'codes', 'tokens', 'activity'];
type Rows = Record<string, Record<string, unknown>[]>;

/** SQLite in `dir`, or MongoDB when TEST_DATABASE_URL is set. Test files run at the same time, so each has its own database. */
export function testDatabase(name: string, dir: string): string {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) return path.join(dir, `${name}.db`);
  const u = new URL(url);
  u.pathname = `/codebridge_test_${name}`;
  return u.href;
}

/** Looks at the stored data directly, past the code under test. */
export function inspect(database: string) {
  const mongo = database.startsWith('mongodb');
  const withMongo = async <T>(fn: (c: MongoClient) => Promise<T>) => { const c = new MongoClient(database); try { return await fn(c); } finally { await c.close(); } };
  const withSqlite = <T>(fn: (d: DatabaseSync) => T) => { const d = new DatabaseSync(database); try { return fn(d); } finally { d.close(); } };
  return {
    dump: async (): Promise<Rows> => mongo
      ? withMongo(async c => Object.fromEntries(await Promise.all(TABLES.map(async t => [t, (await c.db().collection(t).find().toArray()).map(({ _id, ...r }) => ({ id: _id, ...r }))] as const))))
      : withSqlite(d => Object.fromEntries(TABLES.map(t => [t, d.prepare(`SELECT * FROM ${t}`).all() as Record<string, unknown>[]]))),
    async ageRefreshTokens(seconds: number): Promise<void> {
      if (mongo) await withMongo(c => c.db().collection('tokens').updateMany({ used: { $ne: null } }, { $inc: { used: -seconds } }));
      else withSqlite(d => d.prepare('UPDATE tokens SET used = used - ? WHERE used IS NOT NULL').run(seconds));
    },
    /** SQLite files go with their folder. */
    async drop(): Promise<void> { if (mongo) await withMongo(c => c.db().dropDatabase()); },
  };
}
