import crypto from 'node:crypto';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { buildMcpServer, type Access } from '../shared/tools.js';
import { checkPassword, DuplicateError, hash, hashPassword, now, openDb, same, token, type OAuthClient, type Ops } from './db.js';
import { Hub, type HubOptions } from './hub.js';
import { error, esc, form, hidden, page, STYLE } from './pages.js';

export interface RelayOptions { publicUrl: string; database: string; /** Header holding the visitor's address, set by a trusted proxy. */ ipHeader?: string; keepAwake?: boolean; accessTokenSec?: number; hub?: Partial<HubOptions> }
class HttpError extends Error { constructor(readonly status: number, message: string) { super(message); } }
class OAuthError extends Error { constructor(readonly code: string, message: string, readonly status = 400) { super(message); } }

const CSP = `default-src 'none'; style-src 'sha256-${crypto.createHash('sha256').update(STYLE).digest('base64')}'; base-uri 'none'; frame-ancestors 'none'`;
const REFRESH_SEC = 60 * 86400;
/** A client that lost our answer may repeat a refresh this soon without being treated as a thief. */
const REFRESH_GRACE_SEC = 60;

export async function createRelay(o: RelayOptions) {
  const origin = new URL(o.publicUrl).origin;
  const secure = origin.startsWith('https:');
  if (!secure && !['localhost', '127.0.0.1'].includes(new URL(origin).hostname)) throw new Error('PUBLIC_URL must start with https://');
  const mcpUrl = `${origin}/mcp`;
  const db = await openDb(o.database);
  const hub = new Hub(db, origin, { probeMs: 20_000, reconnectWaitMs: 15_000, callMs: 200_000, ...o.hub });
  const cookieName = secure ? '__Host-session' : 'session';

  // ---- helpers ----
  const limits = new Map<string, { n: number; reset: number }>();
  const limit = (key: string, max: number, seconds: number) => {
    const t = Date.now();
    let e = limits.get(key);
    if (!e || e.reset < t) limits.set(key, e = { n: 0, reset: t + seconds * 1000 });
    if (++e.n > max) throw new HttpError(429, 'Too many attempts. Wait a few minutes and try again.');
  };
  const ip = (req: IncomingMessage) => (o.ipHeader && String(req.headers[o.ipHeader] ?? '').split(',').at(-1)?.trim()) || req.socket.remoteAddress || '';
  const body = async (req: IncomingMessage) => {
    const parts: Buffer[] = [];
    let size = 0;
    for await (const c of req) { size += c.length; if (size > 100_000) throw new HttpError(413, 'Too large.'); parts.push(c); }
    return Buffer.concat(parts).toString('utf8');
  };
  const json = async (req: IncomingMessage) => {
    try { const j: unknown = JSON.parse(await body(req)); if (j && typeof j === 'object') return j as Record<string, unknown>; } catch (e) { if (e instanceof HttpError) throw e; }
    throw new HttpError(400, 'Expected JSON.');
  };
  const sendJson = (res: ServerResponse, status: number, j: unknown, headers: Record<string, string> = {}) =>
    void res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers }).end(JSON.stringify(j));
  const html = (res: ServerResponse, title: string, b: string, status = 200) => void res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8', 'content-security-policy': CSP, 'cache-control': 'no-store', 'referrer-policy': 'same-origin', 'x-content-type-options': 'nosniff',
  }).end(page(title, b));
  const go = (res: ServerResponse, to: string, cookie?: string) => void res.writeHead(303, { location: to, 'cache-control': 'no-store', ...(cookie ? { 'set-cookie': cookie } : {}) }).end();

  // ---- sessions ----
  const cookie = (v: string, age: number) => `${cookieName}=${v}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${age}${secure ? '; Secure' : ''}`;
  interface Session { raw: string; userId: string; email: string; csrf: string }
  const session = async (req: IncomingMessage): Promise<Session | undefined> => {
    const raw = (req.headers.cookie ?? '').split(/; */).find(c => c.startsWith(`${cookieName}=`))?.slice(cookieName.length + 1);
    const s = raw && await db.session(hash(raw), now());
    return s ? { raw, userId: s.id, email: s.email, csrf: hash(`csrf:${raw}`) } : undefined;
  };
  const login = async (res: ServerResponse, userId: string, next: string) => {
    const raw = token();
    await db.addSession(hash(raw), userId, now() + 30 * 86400);
    go(res, next, cookie(raw, 30 * 86400));
  };
  const safeNext = (n: string | null) => {
    try { if (n?.startsWith('/')) { const u = new URL(n, origin); if (u.origin === origin) return u.pathname + u.search; } } catch { /* fall through */ }
    return '/';
  };
  const postForm = async (req: IncomingMessage, s?: Session) => {
    // SameSite cookies plus this check stop other sites from submitting forms, including the login form.
    if (req.headers.origin !== undefined && req.headers.origin !== origin) throw new HttpError(403, 'This form was sent from another site.');
    const f = new URLSearchParams(await body(req));
    if (s && !same(f.get('csrf') ?? '', s.csrf)) throw new HttpError(403, 'This page is out of date. Go back, reload it and try again.');
    return f;
  };

  // ---- OAuth ----
  const redirectOk = (u: unknown): u is string => {
    if (typeof u !== 'string' || u.length > 2000 || !URL.canParse(u)) return false;
    const p = new URL(u);
    return !p.hash && !p.username && (p.protocol === 'https:' || (p.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(p.hostname)));
  };
  const matchesRedirect = (registered: string[], u: string) => registered.includes(u) || registered.some(r => {
    // Command-line clients pick a new local port each time.
    const a = new URL(r), b = URL.canParse(u) ? new URL(u) : undefined;
    return !!b && a.protocol === 'http:' && b.protocol === 'http:' && a.hostname === b.hostname && a.pathname === b.pathname && a.search === b.search && !b.hash && !b.username;
  });
  const resourceOk = (r: string | null) => !r || [mcpUrl, `${mcpUrl}/`, origin, `${origin}/`].includes(r);

  async function authorizeRequest(q: URLSearchParams) {
    const client = await db.client(q.get('client_id') ?? '');
    // Until these two are verified, errors must not redirect anywhere.
    if (!client) throw new HttpError(400, 'This app is not registered here. Remove the connection in the AI app and add it again.');
    const redirect = q.get('redirect_uri') ?? '';
    if (!matchesRedirect(JSON.parse(client.redirect_uris) as string[], redirect)) throw new HttpError(400, 'This app sent an address that it did not register.');
    const back = (p: Record<string, string>) => {
      const u = new URL(redirect);
      for (const [k, v] of Object.entries({ ...p, iss: origin, ...(q.get('state') ? { state: q.get('state')! } : {}) })) u.searchParams.set(k, v);
      return u.href;
    };
    const problem = q.get('response_type') !== 'code' ? 'unsupported_response_type'
      : q.get('code_challenge_method') !== 'S256' || !/^[A-Za-z0-9_-]{43}$/.test(q.get('code_challenge') ?? '') ? 'invalid_request'
      : !resourceOk(q.get('resource')) ? 'invalid_target' : undefined;
    return { client, redirect, back, problem, challenge: q.get('code_challenge') ?? '' };
  }

  async function clientAuth(req: IncomingMessage, f: URLSearchParams): Promise<OAuthClient> {
    let id = f.get('client_id'), secret = f.get('client_secret');
    if (req.headers.authorization?.startsWith('Basic ')) {
      const [a, b] = Buffer.from(req.headers.authorization.slice(6), 'base64').toString().split(':');
      try { id = decodeURIComponent(a ?? ''); secret = decodeURIComponent(b ?? ''); } catch { id = null; }
    }
    const c = await db.client(id ?? '');
    if (!c || (c.secret !== null && !same(hash(secret ?? ''), c.secret))) throw new OAuthError('invalid_client', 'Unknown app or wrong secret.', 401);
    return c;
  }

  async function issue(q: Ops, grantId: string, access: Access) {
    const at = token(), rt = token(), life = o.accessTokenSec ?? 3600;
    await q.addToken({ token: hash(at), kind: 'access', grant_id: grantId, used: null, expires: now() + life });
    await q.addToken({ token: hash(rt), kind: 'refresh', grant_id: grantId, used: null, expires: now() + REFRESH_SEC });
    return { access_token: at, token_type: 'Bearer', expires_in: life, refresh_token: rt, scope: access === 'write' ? 'read write' : 'read' };
  }

  async function exchange(req: IncomingMessage, f: URLSearchParams) {
    const client = await clientAuth(req, f);
    if (!resourceOk(f.get('resource'))) throw new OAuthError('invalid_target', 'Unknown resource.');
    const bad = (m: string) => new OAuthError('invalid_grant', m);
    // Errors are returned, not thrown, where a revocation must be kept rather than rolled back.
    const r = await db.tx(async q => {
      if (f.get('grant_type') === 'authorization_code') {
        const c = await q.code(hash(f.get('code') ?? ''), client.id);
        if (!c || c.expires < now()) return bad('The code is invalid or expired.');
        if (c.used) { await q.deleteGrant(c.grant_id); return bad('The code was already used.'); }
        const verifier = f.get('code_verifier') ?? '';
        if (f.get('redirect_uri') !== c.redirect_uri || !same(crypto.createHash('sha256').update(verifier).digest('base64url'), c.challenge)) return bad('The code does not match this request.');
        if (!await q.useCode(c.code)) return bad('The code was already used.');
        await q.addGrant({ id: c.grant_id, user_id: c.user_id, client_id: client.id, access: c.access, created: now() });
        return issue(q, c.grant_id, c.access as Access);
      }
      if (f.get('grant_type') === 'refresh_token') {
        const t = await q.refreshToken(hash(f.get('refresh_token') ?? ''), client.id);
        if (!t || t.expires < now()) return bad('The refresh token is invalid or expired.');
        if (t.used !== null && now() - t.used > REFRESH_GRACE_SEC) { await q.deleteGrant(t.id); return bad('The refresh token was reused, so access was removed.'); }
        if (t.used === null) await q.useRefreshToken(t.token, now());
        return issue(q, t.id, t.access as Access);
      }
      return new OAuthError('unsupported_grant_type', 'Use authorization_code or refresh_token.');
    });
    if (r instanceof OAuthError) throw r;
    return r;
  }

  // ---- MCP ----
  const mcp = toNodeHandler(createMcpHandler(ctx => {
    const { userId, access, client } = ctx.authInfo!.extra as { userId: string; access: Access; client: string };
    return buildMcpServer(access, async (tool, args) => {
      const r = await hub.call(userId, client, access, tool, args);
      // Deliberately no arguments, paths or results.
      await db.addActivity({ user_id: userId, time: now(), client, tool, ok: r.isError ? 0 : 1 });
      return r;
    });
  }, { onerror: e => console.error('MCP:', e.message) }));

  // ---- pages ----
  const ago = (ms: number) => { const s = Math.round((Date.now() - ms) / 1000); return s < 60 ? `${s} seconds ago` : `${Math.round(s / 60)} minutes ago`; };
  async function dashboard(s: Session): Promise<string> {
    const devices = (await db.devices(s.userId)).map(d => {
      const st = hub.state(d.id);
      const status = !st ? '<span class="dim">Not connected. Run <code>codebridge start</code> on it.</span>'
        : st.healthy ? `<span class="ok">Working</span> <span class="dim">(checked ${ago(st.verifiedAt)})</span><br>Sharing: ${st.projects.map(p => `${esc(p.name)} (${esc(p.mode)})`).join(', ')}`
        : '<span class="err">Connected, but no shared folder can be opened.</span>';
      return `<div class="card row"><div><strong>${esc(d.name)}</strong><br>${status}</div>${form('/devices/remove', s.csrf, `${hidden({ id: d.id })}<button class="bad">Remove</button>`)}</div>`;
    }).join('') || '<p class="dim">None yet.</p>';
    const apps = (await db.grants(s.userId)).map(g =>
      `<div class="card row"><div><strong>${esc(g.name)}</strong><br>${g.access === 'write' ? 'Can read and edit' : 'Can only read'}</div>${form('/apps/remove', s.csrf, `${hidden({ id: g.id })}<button class="bad">Disconnect</button>`)}</div>`).join('') || '<p class="dim">None yet.</p>';
    const log = (await db.activity(s.userId, 20)).map(a =>
      `<tr><td>${new Date(a.time * 1000).toISOString().slice(0, 16).replace('T', ' ')}</td><td>${esc(a.client)}</td><td>${esc(a.tool)}</td><td>${a.ok ? 'done' : 'refused or failed'}</td></tr>`).join('');
    return `<h2>Address for AI apps</h2><div class="card"><code>${esc(mcpUrl)}</code><p class="dim">Add this as a custom MCP server or connector in the AI app. Leave client ID and secret empty.</p></div>
      <h2>Computers</h2>${devices}<p><a href="/pair">Pair a computer</a></p><h2>Connected AI apps</h2>${apps}
      ${form('/stop', s.csrf, '<button class="bad">Stop everything now</button>')}<p class="dim">Disconnects all AI apps and computers. You will need to connect them again.</p>
      <h2>Recent activity</h2>${log ? `<div class="card"><table>${log}</table></div><p class="dim">Times are in UTC. File names and contents are never stored here.</p>` : '<p class="dim">Nothing yet.</p>'}
      ${form('/logout', s.csrf, `<p class="dim">Signed in as ${esc(s.email)}</p><button class="plain">Sign out</button>`)}`;
  }
  const loginPage = (res: ServerResponse, next: string, err?: string, signup = false) => html(res, signup ? 'Create your account' : 'Sign in', `${error(err)}
    <form method="post" action="${signup ? '/signup' : '/login'}">${hidden({ next })}
    ${signup ? '<label>Invite code<input name="invite" required autocomplete="off"></label>' : ''}
    <label>Email<input name="email" type="email" required autocomplete="username"></label>
    <label>Password${signup ? ' (at least 12 characters)' : ''}<input name="password" type="password" required ${signup ? 'minlength="12" autocomplete="new-password"' : 'autocomplete="current-password"'}></label>
    <button>${signup ? 'Create account' : 'Sign in'}</button></form>
    <p><a href="${signup ? '/login' : '/signup'}?next=${encodeURIComponent(next)}">${signup ? 'I already have an account' : 'I have an invite code'}</a></p>`, err ? 400 : 200);
  const pairPage = (res: ServerResponse, s: Session, err?: string) => html(res, 'Pair a computer', `${error(err)}<p>Enter the code that <code>codebridge pair</code> shows on your computer.</p>
    <p class="dim">Only enter a code you started yourself. Never enter one that someone sent you.</p>
    ${form('/pair', s.csrf, '<label>Code<input name="code" required autocomplete="off" autocapitalize="characters" placeholder="ABCD-EFGH"></label><button>Continue</button>')}`, err ? 400 : 200);

  // ---- routes ----
  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', origin);
    const key = `${req.method} ${url.pathname}`;
    const s = await session(req);
    const needLogin = () => go(res, `/login?next=${encodeURIComponent(url.pathname + url.search)}`);

    if (url.pathname === '/mcp') {
      const at = /^Bearer (\S+)$/i.exec(req.headers.authorization ?? '')?.[1];
      const g = at && await db.accessToken(hash(at), now());
      // Hosted AI apps share addresses between users, so only failures count per address.
      if (!g) limit(`mcp-bad:${ip(req)}`, 600, 60);
      if (!g) return sendJson(res, 401, { error: at ? 'invalid_token' : 'unauthorized' }, { 'www-authenticate': `Bearer ${at ? 'error="invalid_token", ' : ''}resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp", scope="read write"` });
      limit(`mcp:${g.user_id}`, 300, 60);
      (req as IncomingMessage & { auth?: unknown }).auth = { token: at, clientId: g.client_id, scopes: [], expiresAt: g.expires, extra: { userId: g.user_id, access: g.access, client: g.name } };
      return mcp(req as never, res as never);
    }
    switch (key) {
      case 'GET /healthz': return sendJson(res, 200, { ok: true });
      case 'GET /.well-known/oauth-protected-resource':
      case 'GET /.well-known/oauth-protected-resource/mcp':
        return sendJson(res, 200, { resource: mcpUrl, authorization_servers: [origin], scopes_supported: ['read', 'write'], bearer_methods_supported: ['header'], resource_name: 'CodeBridge' });
      case 'GET /.well-known/oauth-authorization-server':
        return sendJson(res, 200, {
          issuer: origin, authorization_endpoint: `${origin}/oauth/authorize`, token_endpoint: `${origin}/oauth/token`, registration_endpoint: `${origin}/oauth/register`,
          response_types_supported: ['code'], grant_types_supported: ['authorization_code', 'refresh_token'], code_challenge_methods_supported: ['S256'],
          token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'], scopes_supported: ['read', 'write'], authorization_response_iss_parameter_supported: true,
        });
      case 'POST /oauth/register': {
        limit(`register:${ip(req)}`, 300, 3600);
        const j = await json(req);
        const uris = j.redirect_uris;
        if (!Array.isArray(uris) || !uris.length || uris.length > 10 || !uris.every(redirectOk)) throw new OAuthError('invalid_redirect_uri', 'redirect_uris must be https or local addresses.');
        const method = j.token_endpoint_auth_method ?? 'client_secret_basic';
        if (!['none', 'client_secret_post', 'client_secret_basic'].includes(String(method))) throw new OAuthError('invalid_client_metadata', 'Unsupported token_endpoint_auth_method.');
        const name = (typeof j.client_name === 'string' ? j.client_name.replace(/[^\p{L}\p{N} .()_-]/gu, '').trim().slice(0, 60) : '') || 'Unnamed app';
        const id = token(16), secret = method === 'none' ? undefined : token();
        await db.addClient({ id, name, redirect_uris: JSON.stringify(uris), secret: secret ? hash(secret) : null, created: now() });
        return sendJson(res, 201, { client_id: id, client_id_issued_at: now(), client_name: name, redirect_uris: uris, token_endpoint_auth_method: method, grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], ...(secret ? { client_secret: secret, client_secret_expires_at: 0 } : {}) });
      }
      case 'GET /oauth/authorize': {
        const a = await authorizeRequest(url.searchParams);
        if (a.problem) return go(res, a.back({ error: a.problem }));
        if (!s) return needLogin();
        const readOnly = (url.searchParams.get('scope') ?? '').split(' ').filter(Boolean).join() === 'read';
        return html(res, `Connect ${a.client.name}?`, `<p>This app will be able to work on the projects you share from your computer. It will return to <strong>${esc(new URL(a.redirect).host)}</strong>.</p>
          <p class="dim">The app chose its own name, so check that address. Code it reads is sent to that AI company.</p>
          ${form('/oauth/authorize', s.csrf, `${hidden(Object.fromEntries(url.searchParams))}
          <div class="card"><label><input type="radio" name="access" value="write"${readOnly ? '' : ' checked'}> Read and edit files, and run the checks I set up</label>
          <label><input type="radio" name="access" value="read"${readOnly ? ' checked' : ''}> Only read files</label></div>
          <div class="row"><button name="decision" value="allow">Connect</button><button class="plain" name="decision" value="deny">Cancel</button></div>`)}`);
      }
      case 'POST /oauth/authorize': {
        if (!s) return needLogin();
        const f = await postForm(req, s);
        const a = await authorizeRequest(f);
        if (a.problem) return go(res, a.back({ error: a.problem }));
        if (f.get('decision') !== 'allow') return go(res, a.back({ error: 'access_denied' }));
        const code = token();
        await db.addCode({ code: hash(code), grant_id: token(16), client_id: a.client.id, user_id: s.userId, access: f.get('access') === 'write' ? 'write' : 'read', redirect_uri: a.redirect, challenge: a.challenge, used: 0, expires: now() + 60 });
        return go(res, a.back({ code }));
      }
      case 'POST /oauth/token':
        limit(`token:${ip(req)}`, 600, 60);
        return sendJson(res, 200, await exchange(req, new URLSearchParams(await body(req))));

      case 'POST /device/start': {
        limit(`pair:${ip(req)}`, 20, 3600);
        const j = await json(req);
        const name = typeof j.name === 'string' ? j.name.replace(/[^\p{L}\p{N} ._-]/gu, '').slice(0, 60) || 'Computer' : 'Computer';
        try { if (crypto.createPublicKey({ key: Buffer.from(String(j.publicKey), 'base64'), format: 'der', type: 'spki' }).asymmetricKeyType !== 'ed25519') throw new Error(); } catch { throw new HttpError(400, 'Invalid key.'); }
        const letters = 'BCDFGHJKLMNPQRSTVWXZ';
        const code = Array.from({ length: 8 }, () => letters[crypto.randomInt(letters.length)]).join('');
        const deviceCode = token();
        await db.addPairing({ device_code: hash(deviceCode), user_code: code, name, public_key: String(j.publicKey), device_id: null, expires: now() + 600 });
        return sendJson(res, 200, { deviceCode, userCode: `${code.slice(0, 4)}-${code.slice(4)}` });
      }
      case 'POST /device/poll': {
        const p = await db.pairingByDevice(hash(String((await json(req)).deviceCode)), now());
        return sendJson(res, 200, !p ? { status: 'expired' } : p.device_id ? { status: 'paired', deviceId: p.device_id } : { status: 'waiting' });
      }
      case 'GET /pair': return s ? pairPage(res, s) : needLogin();
      case 'POST /pair': {
        if (!s) return needLogin();
        limit(`paircode:${s.userId}`, 20, 600);
        const f = await postForm(req, s);
        const code = (f.get('code') ?? '').toUpperCase().replace(/[^A-Z]/g, '');
        const p = await db.openPairing(code, now());
        if (!p) return pairPage(res, s, 'That code is wrong or has expired.');
        if (f.get('confirm') !== 'yes') return html(res, 'Is this your computer?', `<div class="card"><strong>${esc(p.name)}</strong></div><p>AI apps you connect will be able to use the projects shared on it.</p>
          ${form('/pair', s.csrf, `${hidden({ code, confirm: 'yes' })}<button>Yes, pair it</button>`)}<p><a href="/">Cancel</a></p>`);
        const id = token(16);
        await db.tx(async q => {
          if (!await q.claimPairing(p.device_code, id)) return;
          await q.addDevice({ id, user_id: s.userId, name: p.name, public_key: p.public_key, created: now() });
        });
        return go(res, '/');
      }

      case 'GET /': return s ? html(res, 'Your connections', await dashboard(s)) : needLogin();
      case 'GET /login': case 'GET /signup': return s ? go(res, safeNext(url.searchParams.get('next'))) : loginPage(res, safeNext(url.searchParams.get('next')), undefined, url.pathname === '/signup');
      case 'POST /login': {
        const f = await postForm(req);
        const email = (f.get('email') ?? '').trim().toLowerCase(), next = safeNext(f.get('next'));
        limit(`login-ip:${ip(req)}`, 30, 900); limit(`login:${ip(req)}:${email}`, 10, 900);
        const u = await db.userByEmail(email);
        if (!(await checkPassword(f.get('password') ?? '', u?.password))) return loginPage(res, next, 'Wrong email or password.');
        return login(res, u!.id, next);
      }
      case 'POST /signup': {
        const f = await postForm(req);
        limit(`signup:${ip(req)}`, 20, 3600);
        const email = (f.get('email') ?? '').trim().toLowerCase(), pw = f.get('password') ?? '', next = safeNext(f.get('next'));
        if (!/^[^\s@]+@[^\s@]+$/.test(email) || email.length > 200) return loginPage(res, next, 'Enter a valid email.', true);
        if (pw.length < 12 || pw.length > 200) return loginPage(res, next, 'Use a password of at least 12 characters.', true);
        const stored = await hashPassword(pw), id = token(16), taken = 'That email already has an account.';
        const problem = await db.tx(async q => {
          const invite = hash((f.get('invite') ?? '').trim());
          if (await q.userByEmail(email)) return taken;
          if (!await q.useInvite(invite, now())) return 'That invite code is wrong, used or expired.';
          await q.addUser({ id, email, password: stored, created: now() });
          return undefined;
        }).catch((e: unknown) => { if (e instanceof DuplicateError) return taken; throw e; });
        return problem ? loginPage(res, next, problem, true) : login(res, id, next);
      }
    }
    if (req.method === 'POST' && ['/logout', '/devices/remove', '/apps/remove', '/stop'].includes(url.pathname)) {
      if (!s) return needLogin();
      const id = (await postForm(req, s)).get('id') ?? '';
      const removeDevice = async (d: string) => { if (await db.deleteDevice(d, s.userId)) hub.revoke(d); };
      if (url.pathname === '/logout') { await db.deleteSession(hash(s.raw)); return go(res, '/login', cookie('', 0)); }
      if (url.pathname === '/devices/remove') await removeDevice(id);
      if (url.pathname === '/apps/remove') await db.deleteGrant(id, s.userId);
      if (url.pathname === '/stop') {
        await db.deleteAccess(s.userId);
        for (const d of await db.devices(s.userId)) await removeDevice(d.id);
      }
      return go(res, '/');
    }
    throw new HttpError(404, 'Page not found.');
  }

  const server = http.createServer((req, res) => {
    route(req, res).catch((e: unknown) => {
      if (res.headersSent) return void res.destroy();
      if (e instanceof OAuthError) return sendJson(res, e.status, { error: e.code, error_description: e.message });
      const status = e instanceof HttpError ? e.status : 500;
      if (status === 500) console.error('Request failed:', e);
      const message = e instanceof HttpError ? e.message : 'Something went wrong on the server.';
      if (/^\/(oauth\/(token|register)|device|mcp)/.test(req.url ?? '')) sendJson(res, status, { error: message });
      else html(res, 'That did not work', `<p>${esc(message)}</p><p><a href="/">Go to the start page</a></p>`, status);
    });
  });
  hub.attach(server);
  const cleaner = setInterval(() => { const t = Date.now(); for (const [k, v] of limits) if (v.reset < t) limits.delete(k); }, 600_000).unref();
  const tidy = setInterval(() => void db.cleanup(now()).catch((e: Error) => console.error('Cleanup failed:', e.message)), 600_000).unref();
  // Free hosts put a service to sleep when no request arrives from outside. /healthz does not touch the database.
  const awake = o.keepAwake ? setInterval(() => void fetch(`${origin}/healthz`, { signal: AbortSignal.timeout(30_000) }).then(r => r.arrayBuffer()).catch((e: Error) => console.error('Keep-awake request failed:', e.message)), 60_000).unref() : undefined;

  return {
    server, db, hub,
    async invite(): Promise<string> { const c = token(12); await db.addInvite(hash(c), now() + 14 * 86400); return c; },
    async close() {
      for (const t of [cleaner, tidy, awake]) clearInterval(t);
      hub.close(); server.closeAllConnections();
      await new Promise(r => server.close(r)); await db.close();
    },
  };
}
