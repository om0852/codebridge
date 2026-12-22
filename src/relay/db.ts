import crypto from 'node:crypto';
import { openMongo } from './db-mongo.js';
import { openSqlite } from './db-sqlite.js';

export const now = () => Math.floor(Date.now() / 1000);
export const token = (bytes = 32) => crypto.randomBytes(bytes).toString('base64url');
/** Tokens are long and random, so a plain hash is enough; passwords use scrypt. */
export const hash = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
export const same = (a: string, b: string) => crypto.timingSafeEqual(Buffer.from(hash(a)), Buffer.from(hash(b)));

const scrypt = (pw: string, salt: Buffer) => new Promise<Buffer>((ok, no) =>
  crypto.scrypt(pw.normalize('NFKC'), salt, 32, { N: 1 << 16, r: 8, p: 1, maxmem: 128 << 20 }, (e, k) => e ? no(e) : ok(k)));
export async function hashPassword(pw: string): Promise<string> {
  const salt = crypto.randomBytes(16);
  return `${salt.toString('base64')}.${(await scrypt(pw, salt)).toString('base64')}`;
}
const DUMMY = `${Buffer.alloc(16).toString('base64')}.${Buffer.alloc(32).toString('base64')}`;
export async function checkPassword(pw: string, stored: string | undefined): Promise<boolean> {
  const [salt, key] = (stored ?? DUMMY).split('.').map(s => Buffer.from(s, 'base64'));
  // Unknown accounts take equally long, so timing does not reveal who has one.
  return crypto.timingSafeEqual(await scrypt(pw, salt!), key!) && stored !== undefined;
}

// Accounts, devices and tokens (hashed). Never file contents, paths or tool arguments. Times are in whole seconds.
export interface User { id: string; email: string; password: string; created: number }
export interface Device { id: string; user_id: string; name: string; public_key: string; created: number }
export interface Pairing { device_code: string; user_code: string; name: string; public_key: string; device_id: string | null; expires: number }
/** redirect_uris is a JSON list. */
export interface OAuthClient { id: string; name: string; redirect_uris: string; secret: string | null; created: number }
export interface Grant { id: string; user_id: string; client_id: string; access: string; created: number }
export interface Code { code: string; grant_id: string; client_id: string; user_id: string; access: string; redirect_uri: string; challenge: string; used: number; expires: number }
export interface Token { token: string; kind: 'access' | 'refresh'; grant_id: string; used: number | null; expires: number }
export interface Activity { user_id: string; time: number; client: string; tool: string; ok: number }

/** `at` is the current time; anything that expires by then is not found. */
export interface Ops {
  hasUsers(): Promise<boolean>;
  userByEmail(email: string): Promise<User | undefined>;
  /** Throws DuplicateError if the email is taken. */
  addUser(u: User): Promise<void>;
  addInvite(code: string, expires: number): Promise<void>;
  /** True for only one caller. */
  useInvite(code: string, at: number): Promise<boolean>;
  addSession(id: string, userId: string, expires: number): Promise<void>;
  /** Returns the user, not the session. */
  session(id: string, at: number): Promise<{ id: string; email: string } | undefined>;
  deleteSession(id: string): Promise<void>;
  addDevice(d: Device): Promise<void>;
  device(id: string): Promise<Device | undefined>;
  devices(userId: string): Promise<Device[]>;
  deleteDevice(id: string, userId: string): Promise<boolean>;
  addPairing(p: Pairing): Promise<void>;
  pairingByDevice(deviceCode: string, at: number): Promise<Pairing | undefined>;
  /** Only a pairing that nobody has claimed yet. */
  openPairing(userCode: string, at: number): Promise<Pairing | undefined>;
  /** True for only one caller. */
  claimPairing(deviceCode: string, deviceId: string): Promise<boolean>;
  addClient(c: OAuthClient): Promise<void>;
  client(id: string): Promise<OAuthClient | undefined>;
  addCode(c: Code): Promise<void>;
  /** Also returns used and expired codes. */
  code(code: string, clientId: string): Promise<Code | undefined>;
  /** True for only one caller. */
  useCode(code: string): Promise<boolean>;
  /** Throws if the client no longer exists. */
  addGrant(g: Grant): Promise<void>;
  /** name is the client's name. */
  grants(userId: string): Promise<{ id: string; access: string; name: string }[]>;
  /** Deletes its tokens too. With userId, only if it belongs to that user. */
  deleteGrant(id: string, userId?: string): Promise<void>;
  /** Deletes all of a user's codes, grants and tokens. */
  deleteAccess(userId: string): Promise<void>;
  addToken(t: Token): Promise<void>;
  accessToken(token: string, at: number): Promise<{ user_id: string; access: string; client_id: string; name: string; expires: number } | undefined>;
  /** Also returns used and expired tokens. id is the grant's. */
  refreshToken(token: string, clientId: string): Promise<{ token: string; used: number | null; expires: number; id: string; access: string } | undefined>;
  useRefreshToken(token: string, at: number): Promise<void>;
  addActivity(a: Activity): Promise<void>;
  /** Newest first. */
  activity(userId: string, limit: number): Promise<Activity[]>;
}
export class DuplicateError extends Error {}
export interface Db extends Ops {
  /** Returning commits, throwing rolls back. fn may run more than once, so it must use only the Ops it is given and have no other effects. */
  tx<T>(fn: (q: Ops) => Promise<T>): Promise<T>;
  /** Removes what has expired, old activity, and apps that were never approved. */
  cleanup(at: number): Promise<void>;
  close(): Promise<void>;
}
export const ACTIVITY_SEC = 30 * 86400;
export const CLIENT_SEC = 7 * 86400;

/** `where` is a mongodb:// or mongodb+srv:// address, or a file name for SQLite. */
export async function openDb(where: string): Promise<Db> {
  if (/^mongodb(\+srv)?:\/\//.test(where)) return openMongo(where);
  // Taken as a file name, an address of another database would quietly start an empty one. It holds a password, so do not show it.
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(where)) throw new Error('Unsupported DATABASE_URL. Use a mongodb:// or mongodb+srv:// address.');
  return openSqlite(where);
}
