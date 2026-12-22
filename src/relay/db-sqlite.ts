import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ACTIVITY_SEC, CLIENT_SEC, DuplicateError, type Db, type Ops } from './db.js';

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS users(id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, password TEXT NOT NULL, created BIGINT NOT NULL);
  CREATE TABLE IF NOT EXISTS invites(code TEXT PRIMARY KEY, expires BIGINT NOT NULL);
  CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users ON DELETE CASCADE, expires BIGINT NOT NULL);
  CREATE TABLE IF NOT EXISTS devices(id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users ON DELETE CASCADE, name TEXT NOT NULL, public_key TEXT NOT NULL, created BIGINT NOT NULL);
  CREATE TABLE IF NOT EXISTS pairings(device_code TEXT PRIMARY KEY, user_code TEXT UNIQUE NOT NULL, name TEXT NOT NULL, public_key TEXT NOT NULL, device_id TEXT, expires BIGINT NOT NULL);
  CREATE TABLE IF NOT EXISTS clients(id TEXT PRIMARY KEY, name TEXT NOT NULL, redirect_uris TEXT NOT NULL, secret TEXT, created BIGINT NOT NULL);
  CREATE TABLE IF NOT EXISTS grants(id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users ON DELETE CASCADE, client_id TEXT NOT NULL REFERENCES clients ON DELETE CASCADE, access TEXT NOT NULL, created BIGINT NOT NULL);
  CREATE TABLE IF NOT EXISTS codes(code TEXT PRIMARY KEY, grant_id TEXT NOT NULL, client_id TEXT NOT NULL, user_id TEXT NOT NULL, access TEXT NOT NULL, redirect_uri TEXT NOT NULL, challenge TEXT NOT NULL, used INTEGER NOT NULL DEFAULT 0, expires BIGINT NOT NULL);
  CREATE TABLE IF NOT EXISTS tokens(token TEXT PRIMARY KEY, kind TEXT NOT NULL, grant_id TEXT NOT NULL REFERENCES grants ON DELETE CASCADE, used BIGINT, expires BIGINT NOT NULL);
  CREATE TABLE IF NOT EXISTS activity(id INTEGER PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users ON DELETE CASCADE, time BIGINT NOT NULL, client TEXT NOT NULL, tool TEXT NOT NULL, ok INTEGER NOT NULL);
  CREATE INDEX IF NOT EXISTS activity_user ON activity(user_id, id);`;

type Param = string | number | null;
interface Sql {
  get<T>(sql: string, ...p: Param[]): Promise<T | undefined>;
  all<T>(sql: string, ...p: Param[]): Promise<T[]>;
  /** Returns the number of rows changed. */
  run(sql: string, ...p: Param[]): Promise<number>;
}

const ops = (q: Sql): Ops => ({
  hasUsers: async () => !!await q.get('SELECT 1 AS x FROM users LIMIT 1'),
  userByEmail: email => q.get('SELECT * FROM users WHERE email = ?', email),
  async addUser(u) {
    try { await q.run('INSERT INTO users(id, email, password, created) VALUES (?, ?, ?, ?)', u.id, u.email, u.password, u.created); } catch (e) {
      // 2067 is SQLITE_CONSTRAINT_UNIQUE.
      throw (e as { errcode?: number }).errcode === 2067 ? new DuplicateError('That email is taken.') : e;
    }
  },
  async addInvite(code, expires) { await q.run('INSERT INTO invites(code, expires) VALUES (?, ?)', code, expires); },
  useInvite: async (code, at) => !!await q.run('DELETE FROM invites WHERE code = ? AND expires > ?', code, at),
  async addSession(id, userId, expires) { await q.run('INSERT INTO sessions(id, user_id, expires) VALUES (?, ?, ?)', id, userId, expires); },
  session: (id, at) => q.get('SELECT u.id, u.email FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id = ? AND s.expires > ?', id, at),
  async deleteSession(id) { await q.run('DELETE FROM sessions WHERE id = ?', id); },
  async addDevice(d) { await q.run('INSERT INTO devices(id, user_id, name, public_key, created) VALUES (?, ?, ?, ?, ?)', d.id, d.user_id, d.name, d.public_key, d.created); },
  device: id => q.get('SELECT * FROM devices WHERE id = ?', id),
  devices: userId => q.all('SELECT * FROM devices WHERE user_id = ? ORDER BY created, id', userId),
  deleteDevice: async (id, userId) => !!await q.run('DELETE FROM devices WHERE id = ? AND user_id = ?', id, userId),
  async addPairing(p) {
    await q.run('INSERT INTO pairings(device_code, user_code, name, public_key, device_id, expires) VALUES (?, ?, ?, ?, ?, ?)', p.device_code, p.user_code, p.name, p.public_key, p.device_id, p.expires);
  },
  pairingByDevice: (deviceCode, at) => q.get('SELECT * FROM pairings WHERE device_code = ? AND expires > ?', deviceCode, at),
  openPairing: (userCode, at) => q.get('SELECT * FROM pairings WHERE user_code = ? AND expires > ? AND device_id IS NULL', userCode, at),
  claimPairing: async (deviceCode, deviceId) => !!await q.run('UPDATE pairings SET device_id = ? WHERE device_code = ? AND device_id IS NULL', deviceId, deviceCode),
  async addClient(c) { await q.run('INSERT INTO clients(id, name, redirect_uris, secret, created) VALUES (?, ?, ?, ?, ?)', c.id, c.name, c.redirect_uris, c.secret, c.created); },
  client: id => q.get('SELECT * FROM clients WHERE id = ?', id),
  async addCode(c) {
    await q.run('INSERT INTO codes(code, grant_id, client_id, user_id, access, redirect_uri, challenge, used, expires) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      c.code, c.grant_id, c.client_id, c.user_id, c.access, c.redirect_uri, c.challenge, c.used, c.expires);
  },
  code: (code, clientId) => q.get('SELECT * FROM codes WHERE code = ? AND client_id = ?', code, clientId),
  useCode: async code => !!await q.run('UPDATE codes SET used = 1 WHERE code = ? AND used = 0', code),
  // Foreign keys refuse a grant for a missing client, and delete a grant's tokens with it.
  async addGrant(g) { await q.run('INSERT INTO grants(id, user_id, client_id, access, created) VALUES (?, ?, ?, ?, ?)', g.id, g.user_id, g.client_id, g.access, g.created); },
  grants: userId => q.all('SELECT g.id, g.access, c.name FROM grants g JOIN clients c ON c.id = g.client_id WHERE g.user_id = ? ORDER BY g.created, g.id', userId),
  async deleteGrant(id, userId) {
    if (userId === undefined) await q.run('DELETE FROM grants WHERE id = ?', id);
    else await q.run('DELETE FROM grants WHERE id = ? AND user_id = ?', id, userId);
  },
  async deleteAccess(userId) {
    await q.run('DELETE FROM codes WHERE user_id = ?', userId);
    await q.run('DELETE FROM grants WHERE user_id = ?', userId);
  },
  async addToken(t) { await q.run('INSERT INTO tokens(token, kind, grant_id, used, expires) VALUES (?, ?, ?, ?, ?)', t.token, t.kind, t.grant_id, t.used, t.expires); },
  accessToken: (token, at) => q.get(`SELECT g.user_id, g.access, g.client_id, c.name, t.expires FROM tokens t JOIN grants g ON g.id = t.grant_id JOIN clients c ON c.id = g.client_id
    WHERE t.token = ? AND t.kind = 'access' AND t.expires > ?`, token, at),
  refreshToken: (token, clientId) => q.get(`SELECT t.token, t.used, t.expires, g.id, g.access FROM tokens t JOIN grants g ON g.id = t.grant_id
    WHERE t.token = ? AND t.kind = 'refresh' AND g.client_id = ?`, token, clientId),
  async useRefreshToken(token, at) { await q.run('UPDATE tokens SET used = ? WHERE token = ? AND used IS NULL', at, token); },
  async addActivity(a) { await q.run('INSERT INTO activity(user_id, time, client, tool, ok) VALUES (?, ?, ?, ?, ?)', a.user_id, a.time, a.client, a.tool, a.ok); },
  activity: (userId, limit) => q.all('SELECT user_id, time, client, tool, ok FROM activity WHERE user_id = ? ORDER BY id DESC LIMIT ?', userId, limit),
});

export function openSqlite(file: string): Db {
  if (file !== ':memory:') {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.closeSync(fs.openSync(file, 'a', 0o600));
  }
  const d = new DatabaseSync(file);
  d.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; ${SCHEMA}`);
  const direct: Sql = {
    get: async <T>(sql: string, ...p: Param[]) => d.prepare(sql).get(...p) as T | undefined,
    all: async <T>(sql: string, ...p: Param[]) => d.prepare(sql).all(...p) as T[],
    run: async (sql, ...p) => Number(d.prepare(sql).run(...p).changes),
  };
  // There is one connection, so other queries must wait while a transaction is open.
  let last: Promise<unknown> = Promise.resolve();
  const queue = <T>(fn: () => Promise<T>): Promise<T> => { const r = last.then(fn); last = r.catch(() => {}); return r; };
  const atomic = <T>(fn: (q: Sql) => Promise<T>) => queue(async () => {
    d.exec('BEGIN IMMEDIATE');
    try { const r = await fn(direct); d.exec('COMMIT'); return r; } catch (e) { d.exec('ROLLBACK'); throw e; }
  });
  return {
    ...ops({
      get: (sql, ...p) => queue(() => direct.get(sql, ...p)),
      all: (sql, ...p) => queue(() => direct.all(sql, ...p)),
      run: (sql, ...p) => queue(() => direct.run(sql, ...p)),
    }),
    deleteAccess: userId => atomic(q => ops(q).deleteAccess(userId)),
    tx: fn => atomic(q => fn(ops(q))),
    cleanup: at => atomic(async q => {
      for (const t of ['invites', 'sessions', 'pairings', 'codes', 'tokens']) await q.run(`DELETE FROM ${t} WHERE expires < ?`, at);
      await q.run('DELETE FROM activity WHERE time < ?', at - ACTIVITY_SEC);
      // Apps that registered but were never approved.
      await q.run('DELETE FROM clients WHERE created < ? AND id NOT IN (SELECT client_id FROM grants)', at - CLIENT_SEC);
    }),
    close: () => queue(async () => d.close()),
  };
}
