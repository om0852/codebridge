# Replace Postgres with MongoDB

- **Date:** 2026-12-22   **Status:** Implemented
- **Repos:** codebridge only

## 1. Problem

CodeBridge has two parts: an **agent** on the user's PC and a **relay** (the hosted server). The relay stores accounts, devices, OAuth grants and hashed tokens. It uses a SQLite file by default, or Postgres when `DATABASE_URL` is set. Hosted installs (Render) need the remote database because Render deletes local files on restart. The owner wants MongoDB instead of Postgres.

This is not a driver swap: `server.ts`, `hub.ts`, `main.ts` and the end-to-end test all send raw SQL strings, which MongoDB cannot run.

## 2. Goals and non-goals

Goals:
- `DATABASE_URL=mongodb://...` or `mongodb+srv://...` runs the relay on MongoDB with the same user-visible behaviour.
- No Postgres code, dependency or setup instruction remains.
- The same end-to-end tests pass on SQLite and on MongoDB.

Non-goals:
- Removing SQLite. It stays the zero-setup default for local use, Docker with a volume, and tests.
- Copying data out of an existing Postgres database (see 9).
- Changing HTTP routes, the agent, the WebSocket protocol, or token lifetimes.
- Running more than one relay copy (connections are held in memory).

## 3. Constraints

- Node `>=22.13` stays supported. `mongodb` 8.x needs Node 22.24, so use the latest **7.x**.
- Must work on a free MongoDB Atlas cluster.
- Transactions are required, so MongoDB must be a replica set or sharded cluster. Atlas always is; a plain standalone `mongod` is not.
- Privacy rule unchanged: never store file names, contents or tool arguments; store tokens only as hashes.

## 4. What exists today

- `src/relay/db.ts`: crypto helpers (`now`, `token`, `hash`, `same`, `hashPassword`, `checkPassword`), SQL schema, `Query`/`Db` interfaces (`get`/`all`/`run`/`tx`), `openSqlite`, `openPostgres`, `cleanup`.
- `src/relay/server.ts`: nearly all queries, and three transactions (token exchange, pairing, signup).
- `src/relay/hub.ts:48`: loads a device. `src/relay/main.ts:24`: checks whether any user exists.
- `test/e2e.test.ts`: raw SQL at lines 109, 133, 170, 174; `TEST_DATABASE_URL` selects the database.
- Foreign keys: only grant -> tokens cascades matter in practice. Users are never deleted, and clients are deleted only when no grant uses them.

## 5. Options considered

| Option | Pros | Cons |
|---|---|---|
| A. Named storage operations, implemented by SQLite and MongoDB | Security logic stays once, in `server.ts`; local use needs no database server | Two implementations to keep equal; the shared e2e suite covers this |
| B. MongoDB only | One implementation | Local trial, Docker volume and tests would all need a replica set |
| C. Translate SQL to MongoDB | Few call-site edits | Fragile in login and token code |

**Chosen: A.** B breaks the README's "Try it on one computer". C is risky.

## 6. Design

### 6.1 Interface (`src/relay/db.ts`)

`Query`, `Param` and generic SQL access are removed. Rows keep their current snake_case names, so the logic in `server.ts` changes little.

```ts
export interface User { id: string; email: string; password: string; created: number }
export interface Device { id: string; user_id: string; name: string; public_key: string; created: number }
export interface Pairing { device_code: string; user_code: string; name: string; public_key: string; device_id: string | null; expires: number }
export interface OAuthClient { id: string; name: string; redirect_uris: string; secret: string | null; created: number } // redirect_uris: JSON text, as today
export interface Grant { id: string; user_id: string; client_id: string; access: string; created: number }
export interface Code { code: string; grant_id: string; client_id: string; user_id: string; access: string; redirect_uri: string; challenge: string; used: number; expires: number }
export interface Token { token: string; kind: 'access' | 'refresh'; grant_id: string; used: number | null; expires: number }
export interface Activity { user_id: string; time: number; client: string; tool: string; ok: number }

export interface Ops {
  hasUsers(): Promise<boolean>;
  userByEmail(email: string): Promise<User | undefined>;
  addUser(u: User): Promise<void>;                               // throws DuplicateError if the email exists
  addInvite(code: string, expires: number): Promise<void>;
  useInvite(code: string, at: number): Promise<boolean>;         // deletes it if expires > at
  addSession(id: string, userId: string, expires: number): Promise<void>;
  session(id: string, at: number): Promise<{ id: string; email: string } | undefined>; // id = USER id; expires > at
  deleteSession(id: string): Promise<void>;
  addDevice(d: Device): Promise<void>;
  device(id: string): Promise<Device | undefined>;
  devices(userId: string): Promise<Device[]>;                    // oldest first
  deleteDevice(id: string, userId: string): Promise<boolean>;
  addPairing(p: Pairing): Promise<void>;
  pairingByDevice(deviceCode: string, at: number): Promise<Pairing | undefined>;  // expires > at
  openPairing(userCode: string, at: number): Promise<Pairing | undefined>;        // expires > at, device_id null
  claimPairing(deviceCode: string, deviceId: string): Promise<boolean>;           // only if device_id is null
  addClient(c: OAuthClient): Promise<void>;
  client(id: string): Promise<OAuthClient | undefined>;
  addCode(c: Code): Promise<void>;
  code(code: string, clientId: string): Promise<Code | undefined>;                // also returns used/expired codes
  useCode(code: string): Promise<boolean>;                       // 0 -> 1, false if already 1
  addGrant(g: Grant): Promise<void>;                             // throws if the client no longer exists
  grants(userId: string): Promise<{ id: string; access: string; name: string }[]>; // name = client name; oldest first
  deleteGrant(id: string, userId?: string): Promise<void>;       // and its tokens; userId, if given, must match
  deleteAccess(userId: string): Promise<void>;                   // all the user's codes, grants and their tokens
  addToken(t: Token): Promise<void>;
  accessToken(token: string, at: number): Promise<{ user_id: string; access: string; client_id: string; name: string; expires: number } | undefined>; // kind access, expires > at, grant and client exist
  refreshToken(token: string, clientId: string): Promise<{ token: string; used: number | null; expires: number; id: string; access: string } | undefined>; // id = grant id; also returns used/expired tokens
  useRefreshToken(token: string, at: number): Promise<void>;
  addActivity(a: Activity): Promise<void>;
  activity(userId: string, limit: number): Promise<Activity[]>;  // newest first
}
export class DuplicateError extends Error {}
export interface Db extends Ops {
  /** fn may run more than once, so it must only touch the Ops it is given. Returning commits; throwing rolls back. */
  tx<T>(fn: (q: Ops) => Promise<T>): Promise<T>;
  cleanup(at: number): Promise<void>;
  close(): Promise<void>;
}
export function openDb(where: string): Promise<Db>;
```

`openDb` picks by address:
- `mongodb://` or `mongodb+srv://` -> MongoDB.
- Any other `scheme://` -> throws `Unsupported DATABASE_URL. Use a mongodb:// or mongodb+srv:// address.` The value is not echoed because it holds a password. **Important:** without this, an old `postgres://` address would be treated as a SQLite file name, and accounts would silently go to a disk that Render wipes.
- Anything else -> SQLite file name (or `:memory:`). A Windows path such as `C:\x\relay.db` has no `://`, so it is safe.

### 6.2 SQLite (`src/relay/db-sqlite.ts`, new)

Moves `openSqlite` and the schema unchanged (`activity.id INTEGER PRIMARY KEY`); existing files keep working. The current SQL moves behind the `Ops` methods, and the one-connection queue stays. `deleteAccess` and `cleanup` run as one transaction each. A unique violation on `users.email` becomes `DuplicateError`. Foreign keys do the grant -> token cascade and the `addGrant` client check.

### 6.3 MongoDB (`src/relay/db-mongo.ts`, new)

Collections have the table names. The primary key is stored as `_id` and mapped back to its field name on reads:

| Collection | `_id` | Other fields | Extra indexes |
|---|---|---|---|
| users | id | email, password, created | email unique |
| invites | code | expires | |
| sessions | id | user_id, expires | |
| devices | id | user_id, name, public_key, created | user_id |
| pairings | device_code | user_code, name, public_key, device_id, expires | user_code unique |
| clients | id | name, redirect_uris, secret, created, grants_added | |
| grants | id | user_id, client_id, access, created | user_id; client_id |
| codes | code | grant_id, client_id, user_id, access, redirect_uri, challenge, used, expires | user_id |
| tokens | token | kind, grant_id, used, expires | grant_id |
| activity | ObjectId | user_id, time, client, tool, ok | {user_id: 1, time: -1, _id: -1} |

Times stay whole seconds as numbers. No TTL indexes: they need Date values, and `cleanup` already does this job. `grants_added` is internal (see Concurrency) and is never returned.

**Connection.** `new MongoClient(url, { maxPoolSize: 5, serverSelectionTimeoutMS: 20_000, writeConcern: { w: 'majority' }, readPreference: 'primary' })`. The database name comes from the address path, or is `codebridge` if the path is empty (the driver's own default is `test`).

**Startup.** Connect, run `hello`, and require `setName` or `msg === 'isdbgrid'`; otherwise close and throw `MongoDB must be a replica set (Atlas already is), because CodeBridge needs transactions.` Then run `createIndexes` on each collection. This is idempotent, and it also creates the collections. Any startup error closes the client and stops the relay.

**Transactions.** `tx` uses `client.withSession(s => s.withTransaction(() => fn(ops(s)), { readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' }, readPreference: 'primary' }))`. Every operation in `ops(s)` passes the session, one at a time (never `Promise.all`). `withTransaction` retries `fn` on write conflicts. All three existing transaction bodies only touch the database and generate random tokens, so a retry is safe, and only the last run's result is returned. `deleteGrant` and `deleteAccess` open their own transaction when called on `Db`, and join the current one when called on the `Ops` inside `tx`.

**Joins.** `accessToken` is one aggregation: `$match` token, kind and expiry, then `$lookup` grants and clients with `$unwind` (a missing grant or client gives no result). It runs on every AI request, so it must stay one round trip. `session`, `refreshToken` and `grants` use plain follow-up reads.

**Concurrency** (MongoDB has no foreign keys, and two transactions conflict only if they write the same document):
- *Same code used twice at once:* both write the code document. One wins; the other retries, sees `used = 1`, removes the grant and returns `invalid_grant`. SQLite already behaves this way.
- *Refresh while the grant is being removed:* may leave token documents with no grant. They are useless, because every lookup requires the grant, and they expire through `cleanup`.
- *"Stop everything" during a code exchange:* `deleteAccess` deletes codes first, then grants, in one transaction. Both sides write the code document, so either the exchange fails or the new grant is deleted too.
- *Code created just after "Stop everything":* possible today too; it needs a fresh approval by the signed-in user.
- *Client cleanup during a code exchange:* `addGrant` does `$inc: { grants_added: 1 }` on the client and throws if none matched. `cleanup` deletes each old client in its own transaction that first checks for grants. Both write the client document, so they cannot both succeed.
- *Two signups with one email:* the unique index makes `addUser` throw. MongoDB error 11000 becomes `DuplicateError`, the invite deletion rolls back, and `/signup` shows `That email already has an account.` (today a 500).

**Injection.** Every value in a filter is a string or number produced by server code (`URLSearchParams.get`, `String()`, `hash()`, or a zod string), never a parsed JSON object. Keep it so; do not enable `ignoreUndefined`.

### 6.4 Callers

- `server.ts`: each SQL call becomes the matching `Ops` method. `/stop` calls `deleteAccess`, then removes devices as today. Signup catches `DuplicateError` around `tx`. Delete the `remote` flag: its 6-hour cleanup existed because Neon bills by awake time, and Atlas free clusters do not. Cleanup runs every 10 minutes for both.
- `hub.ts`: `db.device(m.deviceId)`. `main.ts`: `db.hasUsers()`; the missing-`DATABASE_URL` text says MongoDB.
- `cleanup(at)` keeps today's rules: expired invites, sessions, pairings, codes and tokens; activity older than 30 days; clients older than 7 days with no grant.

### 6.5 Failure handling

- Database down at start: the relay exits with an error after about 20 seconds; Render restarts it.
- Down while running: requests return 500, agent logins close with 1013 and retry, `/healthz` stays green (it does not touch the database). All as today.

## 7. Implementation plan

| # | File | Change |
|---|---|---|
| 1 | `src/relay/db.ts` | Interfaces, crypto helpers, `openDb`; Postgres removed |
| 2 | `src/relay/db-sqlite.ts` (new) | SQLite implementation |
| 3 | `src/relay/server.ts`, `hub.ts`, `main.ts` | Use `Ops` methods |
| 4 | `test/e2e.test.ts`, `test/db-inspect.ts` (new) | Remove raw SQL. Helper opens its own connection and offers `dump()` (all collections as JSON) and `ageRefreshTokens(seconds)` |
| 5 | `src/relay/db-mongo.ts` (new) | MongoDB implementation |
| 6 | `test/db.test.ts` (new) | Storage tests, see 8 |
| 7 | `package.json`, `package-lock.json` | Remove `pg`, `@types/pg`; add `mongodb` ^7 |
| 8 | `README.md`, `render.yaml` | Atlas setup; `render.yaml` needs no change (`DATABASE_URL` name is kept) |

Steps 1-4 are a refactor that must pass on SQLite before step 5 starts. The folder is not a git repository, so copy the changed files aside before editing.

README for Atlas: create a free cluster and a database user, copy the `mongodb+srv://` address, and under Network Access allow the Render region's outbound IP ranges (Render dashboard: Connect > Outbound). `0.0.0.0/0` also works, but then only the password protects the database.

## 8. Testing and rollout

`test/db.test.ts` runs on a fresh SQLite file, and also on MongoDB when `TEST_DATABASE_URL` is set. Cases:
- A thrown error in `tx` rolls back; a returned value commits.
- Two parallel `useInvite`, `claimPairing` or `useCode` calls: exactly one returns true.
- `deleteGrant` removes tokens and respects `userId`; `deleteAccess` leaves other users alone.
- `accessToken` returns nothing for expired, refresh-kind or grantless tokens.
- Duplicate email throws `DuplicateError` and keeps the invite.
- `cleanup` removes only what 6.4 lists; `addGrant` throws for a missing client.
- Races, repeated: two full code exchanges, "Stop everything" against an exchange, `cleanup` against `addGrant`.
- `openDb('postgres://...')` throws without showing the address.

Then the whole suite runs on SQLite and on a real MongoDB replica set in Docker:

    docker run -d --rm --name codebridge-mongo -p 127.0.0.1:27018:27018 mongo:8 --replSet rs0 --port 27018
    docker exec codebridge-mongo mongosh --quiet --port 27018 --eval "rs.initiate({_id:'rs0',members:[{_id:0,host:'127.0.0.1:27018'}]})"
    TEST_DATABASE_URL="mongodb://127.0.0.1:27018/?replicaSet=rs0" npm test

Each test file uses its own database (`codebridge_test_db`, `codebridge_test_e2e`), because Node runs test files in parallel, and drops it before and after.

Some existing tests use POSIX signals (`SIGSTOP`) and may fail on Windows. Record the baseline on SQLite before editing and compare with it.

Rollout: set the new `DATABASE_URL` in Render, deploy, use the invite code printed in the logs. Rollback: redeploy the old version with the old address; the Postgres database is not touched.

## 9. Risks and open questions

- Two backends drift apart -> one shared storage suite runs on both.
- Atlas pauses free clusters after a long time without connections. `/healthz` does not touch the database, but a running relay holds a connection and runs cleanup every 10 minutes. A relay that is off for weeks may need the cluster resumed in Atlas.
- Decided by the owner on 2026-12-22: there is no live Postgres data, so nothing is copied. SQLite stays for local use.

## 10. Review log (Goldfish)

| Pass | CLI | Finding | Decision |
|---|---|---|---|
| Comprehension | Codex | Understood; only the two owner questions were really open | Answered by the owner |
| Antagonistic | Codex | Blocker: possible live Postgres data | Resolved: there is none |
| | | `grants_added` is an odd field | Kept: a write to the client is what makes the conflict; race test added |
| | | A lost pairing claim still redirects as if it worked | Rejected here: existing behaviour, not part of this change |
| | | Tests miss the important races | Accepted: race tests added |
| | | Test replica set advertises another port | Accepted: same port inside and outside, normal discovery |
| | | Two relays starting together both print a first invite | Rejected: existing behaviour, and only one copy is supported |
| | | Replica-set need is not in the README | Accepted |
| | | `/healthz` does not keep Atlas awake | Accepted: wording corrected |
| | | Activity within one second sorts by ObjectId | Accepted as is: ObjectIds from one process increase |
| Readiness | - | Not run | The owner approved the design before this pass |
