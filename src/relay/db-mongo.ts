import { MongoClient, MongoServerError, ObjectId, type ClientSession, type Db as MongoDb } from 'mongodb';
import { ACTIVITY_SEC, CLIENT_SEC, DuplicateError, type Activity, type Code, type Db, type Device, type Grant, type OAuthClient, type Ops, type Pairing, type Token, type User } from './db.js';

/** The primary key is stored as _id. */
type Stored<T, K extends keyof T> = Omit<T, K> & { _id: string };
interface Invite { code: string; expires: number }
interface SessionRow { id: string; user_id: string; expires: number }

const collections = (db: MongoDb) => ({
  users: db.collection<Stored<User, 'id'>>('users'),
  invites: db.collection<Stored<Invite, 'code'>>('invites'),
  sessions: db.collection<Stored<SessionRow, 'id'>>('sessions'),
  devices: db.collection<Stored<Device, 'id'>>('devices'),
  pairings: db.collection<Stored<Pairing, 'device_code'>>('pairings'),
  clients: db.collection<Stored<OAuthClient, 'id'> & { grants_added: number }>('clients'),
  grants: db.collection<Stored<Grant, 'id'>>('grants'),
  codes: db.collection<Stored<Code, 'code'>>('codes'),
  tokens: db.collection<Stored<Token, 'token'>>('tokens'),
  activity: db.collection<Activity & { _id: ObjectId }>('activity'),
});
type Collections = ReturnType<typeof collections>;

const device = ({ _id, ...d }: Stored<Device, 'id'>): Device => ({ id: _id, ...d });
const pairing = (p: Stored<Pairing, 'device_code'> | null): Pairing | undefined => { if (!p) return undefined; const { _id, ...r } = p; return { device_code: _id, ...r }; };

/** With a session, every call belongs to its transaction and must be awaited before the next one. */
const ops = (c: Collections, session?: ClientSession): Ops => {
  const s = { session };
  return {
    hasUsers: async () => !!await c.users.findOne({}, { ...s, projection: { _id: 1 } }),
    async userByEmail(email) {
      const u = await c.users.findOne({ email }, s);
      return u ? { id: u._id, email: u.email, password: u.password, created: u.created } : undefined;
    },
    async addUser({ id, ...u }) {
      try { await c.users.insertOne({ _id: id, ...u }, s); } catch (e) {
        throw e instanceof MongoServerError && e.code === 11000 ? new DuplicateError('That email is taken.') : e;
      }
    },
    async addInvite(code, expires) { await c.invites.insertOne({ _id: code, expires }, s); },
    useInvite: async (code, at) => (await c.invites.deleteOne({ _id: code, expires: { $gt: at } }, s)).deletedCount === 1,
    async addSession(id, userId, expires) { await c.sessions.insertOne({ _id: id, user_id: userId, expires }, s); },
    async session(id, at) {
      const x = await c.sessions.findOne({ _id: id, expires: { $gt: at } }, s);
      const u = x && await c.users.findOne({ _id: x.user_id }, s);
      return u ? { id: u._id, email: u.email } : undefined;
    },
    async deleteSession(id) { await c.sessions.deleteOne({ _id: id }, s); },
    async addDevice({ id, ...d }) { await c.devices.insertOne({ _id: id, ...d }, s); },
    async device(id) { const d = await c.devices.findOne({ _id: id }, s); return d ? device(d) : undefined; },
    devices: async userId => (await c.devices.find({ user_id: userId }, s).sort({ created: 1, _id: 1 }).toArray()).map(device),
    deleteDevice: async (id, userId) => (await c.devices.deleteOne({ _id: id, user_id: userId }, s)).deletedCount === 1,
    async addPairing({ device_code, ...p }) { await c.pairings.insertOne({ _id: device_code, ...p }, s); },
    pairingByDevice: async (deviceCode, at) => pairing(await c.pairings.findOne({ _id: deviceCode, expires: { $gt: at } }, s)),
    openPairing: async (userCode, at) => pairing(await c.pairings.findOne({ user_code: userCode, expires: { $gt: at }, device_id: null }, s)),
    claimPairing: async (deviceCode, deviceId) => (await c.pairings.updateOne({ _id: deviceCode, device_id: null }, { $set: { device_id: deviceId } }, s)).modifiedCount === 1,
    async addClient({ id, ...x }) { await c.clients.insertOne({ _id: id, ...x, grants_added: 0 }, s); },
    async client(id) {
      const x = await c.clients.findOne({ _id: id }, s);
      return x ? { id: x._id, name: x.name, redirect_uris: x.redirect_uris, secret: x.secret, created: x.created } : undefined;
    },
    async addCode({ code, ...x }) { await c.codes.insertOne({ _id: code, ...x }, s); },
    async code(code, clientId) {
      const x = await c.codes.findOne({ _id: code, client_id: clientId }, s);
      if (!x) return undefined;
      const { _id, ...r } = x;
      return { code: _id, ...r };
    },
    useCode: async code => (await c.codes.updateOne({ _id: code, used: 0 }, { $set: { used: 1 } }, s)).modifiedCount === 1,
    async addGrant({ id, ...g }) {
      // Writing to the client makes this conflict with cleanup deleting the same client.
      if (!(await c.clients.updateOne({ _id: g.client_id }, { $inc: { grants_added: 1 } }, s)).matchedCount) throw new Error('The app is no longer registered.');
      await c.grants.insertOne({ _id: id, ...g }, s);
    },
    async grants(userId) {
      const gs = await c.grants.find({ user_id: userId }, s).sort({ created: 1, _id: 1 }).toArray();
      const names = new Map((await c.clients.find({ _id: { $in: gs.map(g => g.client_id) } }, s).toArray()).map(x => [x._id, x.name]));
      return gs.flatMap(g => { const name = names.get(g.client_id); return name === undefined ? [] : [{ id: g._id, access: g.access, name }]; });
    },
    async deleteGrant(id, userId) {
      const r = await c.grants.deleteOne({ _id: id, ...(userId === undefined ? {} : { user_id: userId }) }, s);
      if (r.deletedCount) await c.tokens.deleteMany({ grant_id: id }, s);
    },
    async deleteAccess(userId) {
      // Codes go first: a code being exchanged right now then conflicts with this and cannot leave a new grant behind.
      await c.codes.deleteMany({ user_id: userId }, s);
      const ids = (await c.grants.find({ user_id: userId }, { ...s, projection: { _id: 1 } }).toArray()).map(g => g._id);
      await c.grants.deleteMany({ user_id: userId }, s);
      await c.tokens.deleteMany({ grant_id: { $in: ids } }, s);
    },
    async addToken({ token, ...t }) { await c.tokens.insertOne({ _id: token, ...t }, s); },
    async accessToken(token, at) {
      // One round trip, because this runs on every AI request. A missing grant or client gives no result.
      const [x] = await c.tokens.aggregate<{ user_id: string; access: string; client_id: string; name: string; expires: number }>([
        { $match: { _id: token, kind: 'access', expires: { $gt: at } } },
        { $lookup: { from: 'grants', localField: 'grant_id', foreignField: '_id', as: 'g' } }, { $unwind: '$g' },
        { $lookup: { from: 'clients', localField: 'g.client_id', foreignField: '_id', as: 'c' } }, { $unwind: '$c' },
        { $project: { _id: 0, user_id: '$g.user_id', access: '$g.access', client_id: '$g.client_id', name: '$c.name', expires: 1 } },
      ], s).toArray();
      return x;
    },
    async refreshToken(token, clientId) {
      const t = await c.tokens.findOne({ _id: token, kind: 'refresh' }, s);
      const g = t && await c.grants.findOne({ _id: t.grant_id, client_id: clientId }, s);
      return g ? { token: t._id, used: t.used, expires: t.expires, id: g._id, access: g.access } : undefined;
    },
    async useRefreshToken(token, at) { await c.tokens.updateOne({ _id: token, used: null }, { $set: { used: at } }, s); },
    async addActivity(a) { await c.activity.insertOne({ _id: new ObjectId(), ...a }, s); },
    activity: (userId, limit) => c.activity.find({ user_id: userId }, s).sort({ time: -1, _id: -1 }).limit(limit).project<Activity>({ _id: 0 }).toArray(),
  };
};

export async function openMongo(url: string): Promise<Db> {
  const client = new MongoClient(url, { maxPoolSize: 5, serverSelectionTimeoutMS: 20_000, writeConcern: { w: 'majority' }, readPreference: 'primary' });
  // Addresses copied from Atlas name no database; the driver would then use one called "test".
  const db = client.db(/^mongodb(?:\+srv)?:\/\/[^/?]+\/[^?]/.test(url) ? undefined : 'codebridge');
  const c = collections(db);
  try {
    await client.connect();
    const hello = await db.command({ hello: 1 });
    if (!hello.setName && hello.msg !== 'isdbgrid') throw new Error('MongoDB must be a replica set (Atlas already is), because CodeBridge needs transactions.');
    // Does nothing when they exist already.
    await c.users.createIndex({ email: 1 }, { unique: true });
    await c.pairings.createIndex({ user_code: 1 }, { unique: true });
    await c.devices.createIndex({ user_id: 1 });
    await c.grants.createIndex({ user_id: 1 });
    await c.grants.createIndex({ client_id: 1 });
    await c.codes.createIndex({ user_id: 1 });
    await c.tokens.createIndex({ grant_id: 1 });
    await c.activity.createIndex({ user_id: 1, time: -1, _id: -1 });
  } catch (e) { await client.close().catch(() => {}); throw e; }

  const tx: Db['tx'] = fn => client.withSession(session => session.withTransaction(() => fn(ops(c, session)),
    { readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' }, readPreference: 'primary' }));
  return {
    ...ops(c),
    deleteGrant: (id, userId) => tx(q => q.deleteGrant(id, userId)),
    deleteAccess: userId => tx(q => q.deleteAccess(userId)),
    tx,
    async cleanup(at) {
      const expired = { expires: { $lt: at } };
      await c.invites.deleteMany(expired); await c.sessions.deleteMany(expired); await c.pairings.deleteMany(expired);
      await c.codes.deleteMany(expired); await c.tokens.deleteMany(expired);
      await c.activity.deleteMany({ time: { $lt: at - ACTIVITY_SEC } });
      // Apps that registered but were never approved. Each is checked again inside its transaction.
      const unused = await c.clients.aggregate<{ _id: string }>([
        { $match: { created: { $lt: at - CLIENT_SEC } } },
        { $lookup: { from: 'grants', localField: '_id', foreignField: 'client_id', as: 'g' } },
        { $match: { g: { $size: 0 } } }, { $project: { _id: 1 } },
      ]).toArray();
      for (const { _id } of unused) await client.withSession(session => session.withTransaction(async () => {
        if (!await c.grants.findOne({ client_id: _id }, { session })) await c.clients.deleteOne({ _id }, { session });
      }, { readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' } }));
    },
    close: () => client.close(),
  };
}
