import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { DuplicateError, now, openDb, type Db, type Ops } from '../src/relay/db.js';
import { inspect, testDatabase } from './db-inspect.js';

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-db-'));
const database = testDatabase('db', base), stored = inspect(database);
const T = now(), DAY = 86400;
let db: Db, n = 0;
const next = (p: string) => `${p}${++n}`;

const user = async () => { const id = next('user'); await db.addUser({ id, email: `${id}@b.c`, password: 'x', created: T }); return id; };
const client = async (created = T) => { const id = next('client'); await db.addClient({ id, name: `App ${id}`, redirect_uris: '[]', secret: null, created }); return id; };
const newToken = (grant_id: string, kind: 'access' | 'refresh', expires = T + 60) => ({ token: next('token'), kind, grant_id, used: null, expires });
async function grant(user_id: string) {
  const client_id = await client(), id = next('grant');
  await db.addGrant({ id, user_id, client_id, access: 'read', created: T });
  const access = newToken(id, 'access'), refresh = newToken(id, 'refresh');
  await db.addToken(access); await db.addToken(refresh);
  return { id, client_id, access: access.token, refresh: refresh.token };
}
async function code(user_id: string, expires = T + 60) {
  const c = { code: next('code'), grant_id: next('grant'), client_id: await client(), user_id, access: 'write', redirect_uri: 'https://a.example', challenge: 'c', used: 0, expires };
  await db.addCode(c);
  return c;
}
/** The database steps of a code exchange in server.ts. */
const exchange = (c: Awaited<ReturnType<typeof code>>) => db.tx(async (q: Ops) => {
  const x = await q.code(c.code, c.client_id);
  if (!x) return false;
  if (x.used) { await q.deleteGrant(x.grant_id); return false; }
  if (!await q.useCode(x.code)) return false;
  await q.addGrant({ id: x.grant_id, user_id: x.user_id, client_id: x.client_id, access: x.access, created: T });
  await q.addToken(newToken(x.grant_id, 'access'));
  return true;
});
const wins = async (a: Promise<boolean>[]) => (await Promise.all(a)).filter(Boolean).length;

before(async () => { await stored.drop(); db = await openDb(database); });
after(async () => { await db?.close(); await stored.drop(); fs.rmSync(base, { recursive: true, force: true }); });

test('other database addresses are refused without showing them', async () => {
  await assert.rejects(openDb('postgres://u:hunter2@h/db'), (e: Error) => /mongodb/.test(e.message) && !e.message.includes('hunter2'));
});

test('opening the same database again keeps its data', async () => {
  const id = await user();
  const again = await openDb(database);
  assert.equal((await again.userByEmail(`${id}@b.c`))?.id, id);
  assert.equal(await again.hasUsers(), true);
  await again.close();
});

test('a transaction commits when it returns and rolls back when it throws', async () => {
  const a = next('invite'), b = next('invite');
  assert.equal(await db.tx(async q => { await q.addInvite(a, T + 60); return 7; }), 7);
  await assert.rejects(db.tx(async q => { await q.addInvite(b, T + 60); throw new Error('no'); }), /no/);
  assert.equal(await db.useInvite(a, T), true);
  assert.equal(await db.useInvite(b, T), false);
});

test('only one of several simultaneous uses wins', async () => {
  const invite = next('invite'), device_code = next('pairing'), c = await code(await user());
  await db.addInvite(invite, T + 60);
  await db.addPairing({ device_code, user_code: 'AAAA', name: 'PC', public_key: 'k', device_id: null, expires: T + 60 });
  assert.equal(await wins([1, 2, 3].map(() => db.useInvite(invite, T))), 1);
  assert.equal((await db.openPairing('AAAA', T))?.device_code, device_code);
  assert.equal(await wins(['a', 'b', 'c'].map(d => db.claimPairing(device_code, d))), 1);
  assert.equal(await db.openPairing('AAAA', T), undefined);
  assert.ok((await db.pairingByDevice(device_code, T))?.device_id);
  assert.equal(await wins([1, 2, 3].map(() => db.useCode(c.code))), 1);
});

test('a taken email is refused and the invite is kept', async () => {
  const id = await user(), invite = next('invite');
  await db.addInvite(invite, T + 60);
  await assert.rejects(db.tx(async q => { await q.useInvite(invite, T); await q.addUser({ id: next('user'), email: `${id}@b.c`, password: 'x', created: T }); }), DuplicateError);
  assert.equal(await db.useInvite(invite, T), true);
});

test('sessions and devices', async () => {
  const u = await user(), other = await user(), s = next('session'), d = next('device');
  await db.addSession(s, u, T + 60);
  assert.deepEqual({ ...await db.session(s, T) }, { id: u, email: `${u}@b.c` });
  assert.equal(await db.session(s, T + 60), undefined);
  await db.deleteSession(s);
  assert.equal(await db.session(s, T), undefined);
  const device = { id: d, user_id: u, name: 'PC', public_key: 'k', created: T };
  await db.addDevice(device);
  assert.deepEqual({ ...await db.device(d) }, device);
  assert.equal(await db.deleteDevice(d, other), false);
  assert.equal((await db.devices(u)).length, 1);
  assert.equal(await db.deleteDevice(d, u), true);
  assert.equal(await db.device(d), undefined);
});

test('tokens work only for their kind, time, app and grant', async () => {
  const u = await user(), g = await grant(u);
  assert.deepEqual({ ...await db.accessToken(g.access, T) }, { user_id: u, access: 'read', client_id: g.client_id, name: `App ${g.client_id}`, expires: T + 60 });
  assert.equal(await db.accessToken(g.access, T + 60), undefined);
  assert.equal(await db.accessToken(g.refresh, T), undefined);
  assert.equal(await db.refreshToken(g.access, g.client_id), undefined);
  assert.equal(await db.refreshToken(g.refresh, 'other'), undefined);
  await db.useRefreshToken(g.refresh, T); await db.useRefreshToken(g.refresh, T + 9);
  assert.deepEqual({ ...await db.refreshToken(g.refresh, g.client_id) }, { token: g.refresh, used: T, expires: T + 60, id: g.id, access: 'read' });
  assert.deepEqual((await db.grants(u)).map(x => ({ ...x })), [{ id: g.id, access: 'read', name: `App ${g.client_id}` }]);
});

test('removing access removes tokens and leaves other users alone', async () => {
  const u = await user(), other = await user(), a = await grant(u), b = await grant(u), c = await grant(other), pending = await code(u);
  await db.deleteGrant(a.id, other);
  assert.ok(await db.accessToken(a.access, T));
  await db.deleteGrant(a.id, u);
  assert.equal(await db.accessToken(a.access, T), undefined);
  assert.ok(await db.accessToken(b.access, T));
  await db.deleteAccess(u);
  assert.equal(await db.accessToken(b.access, T), undefined);
  assert.equal(await db.code(pending.code, pending.client_id), undefined);
  assert.ok(await db.accessToken(c.access, T));
  const left = (await stored.dump()).tokens!.map(t => t.grant_id);
  assert.ok(!left.includes(a.id) && !left.includes(b.id));
});

test('activity is newest first and limited', async () => {
  const u = await user();
  for (const tool of ['one', 'two', 'three']) await db.addActivity({ user_id: u, time: T, client: 'App', tool, ok: 1 });
  assert.deepEqual((await db.activity(u, 2)).map(a => ({ ...a })), ['three', 'two'].map(tool => ({ user_id: u, time: T, client: 'App', tool, ok: 1 })));
});

test('cleanup removes only what is old', async () => {
  const u = await user(), used = await client(T - 8 * DAY), unused = await client(T - 8 * DAY), fresh = await client();
  await db.addGrant({ id: next('grant'), user_id: u, client_id: used, access: 'read', created: T });
  const old = await code(u, T - 1), live = await code(u);
  await db.addActivity({ user_id: u, time: T - 31 * DAY, client: 'App', tool: 'old', ok: 1 });
  await db.addActivity({ user_id: u, time: T, client: 'App', tool: 'new', ok: 1 });
  await db.cleanup(T);
  assert.ok(await db.client(used)); assert.ok(await db.client(fresh)); assert.equal(await db.client(unused), undefined);
  assert.equal(await db.code(old.code, old.client_id), undefined); assert.ok(await db.code(live.code, live.client_id));
  assert.deepEqual((await db.activity(u, 9)).map(a => a.tool), ['new']);
  await assert.rejects(db.addGrant({ id: next('grant'), user_id: u, client_id: unused, access: 'read', created: T }));
});

test('races leave no access behind', async () => {
  for (let i = 0; i < 15; i++) {
    const u = await user();
    const twice = await code(u);
    assert.equal(await wins([exchange(twice), exchange(twice)]), 1, 'one exchange wins');

    const stopped = await code(u);
    await Promise.all([exchange(stopped), db.deleteAccess(u)]);
    assert.deepEqual(await db.grants(u), [], 'stop also removes a grant being made');

    const old = await client(T - 8 * DAY), id = next('grant');
    const [added] = await Promise.allSettled([db.tx(q => q.addGrant({ id, user_id: u, client_id: old, access: 'read', created: T })), db.cleanup(T)]);
    assert.equal(!!await db.client(old), added!.status === 'fulfilled', 'a grant always has its app');
  }
});
