import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { createRelay } from '../src/relay/server.js';
import { inspect, testDatabase } from './db-inspect.js';

const CLI = fileURLToPath(new URL('../src/agent/cli.js', import.meta.url));
const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cb-e2e-')));
const root = path.join(base, 'shop');
const env = { ...process.env, CODEBRIDGE_HOME: path.join(base, 'state') };
const database = testDatabase('e2e', base), stored = inspect(database);
let relay: Awaited<ReturnType<typeof createRelay>>, url: string, cookie = '', agent: ChildProcess | undefined;
const CALLBACK = 'https://ai.example/callback';

async function listen(port = 0) {
  // The public address must be known before the server exists, so find a free port first.
  const probe = (await import('node:net')).createServer().listen(port, '127.0.0.1');
  await new Promise(r => probe.once('listening', r));
  const free = (probe.address() as AddressInfo).port;
  await new Promise(r => probe.close(r));
  url = `http://127.0.0.1:${free}`;
  relay = await createRelay({ publicUrl: url, database, hub: { probeMs: 300, reconnectWaitMs: 6000, callMs: 20_000 } });
  await new Promise<void>(r => relay.server.listen(free, '127.0.0.1', r));
  return free;
}
const cli = (...a: string[]) => {
  const c = spawn(process.execPath, [CLI, ...a], { env });
  let out = '';
  c.stdout.on('data', d => { out += d; }); c.stderr.on('data', d => { out += d; });
  return Object.assign(c, { text: () => out, exit: new Promise<number | null>(r => c.on('close', r)) });
};
const until = async (f: () => unknown, what: string) => { for (let i = 0; i < 150; i++) { if (await f()) return; await sleep(100); } assert.fail(`timed out: ${what}`); };
const http = (p: string, form?: Record<string, string>, headers: Record<string, string> = {}) => fetch(url + p, {
  redirect: 'manual', headers: { cookie, ...headers }, ...(form ? { method: 'POST', body: new URLSearchParams(form) } : {}),
});
const csrf = async (p = '/') => /name="csrf" value="(\w+)"/.exec(await (await http(p)).text())![1]!;
const startAgent = async () => { const a = cli('start'); agent = a; await until(() => a.text().includes('Connected and working'), `agent: ${a.text()}`); return a; };

async function connectApp(access: 'read' | 'write', name = 'Gemini') {
  const reg = await (await fetch(`${url}/oauth/register`, { method: 'POST', body: JSON.stringify({ client_name: name, redirect_uris: [CALLBACK], token_endpoint_auth_method: 'none' }) })).json() as { client_id: string };
  const verifier = crypto.randomBytes(32).toString('base64url');
  const q = { response_type: 'code', client_id: reg.client_id, redirect_uri: CALLBACK, state: 's1', code_challenge_method: 'S256', code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'), resource: `${url}/mcp` };
  const pagePath = `/oauth/authorize?${new URLSearchParams(q)}`;
  const r = await http('/oauth/authorize', { ...q, csrf: await csrf(pagePath), access, decision: 'allow' });
  const back = new URL(r.headers.get('location')!);
  assert.equal(back.origin + back.pathname, CALLBACK); assert.equal(back.searchParams.get('state'), 's1');
  const form = { grant_type: 'authorization_code', client_id: reg.client_id, code: back.searchParams.get('code')!, redirect_uri: CALLBACK, code_verifier: verifier };
  return { client_id: reg.client_id, form };
}
type Tokens = { access_token: string; refresh_token: string; error?: string };
const tokenCall = async (f: Record<string, string>) => { const r = await http('/oauth/token', f); return { status: r.status, j: await r.json() as Tokens }; };
async function mcp(tok: string, modern = false) {
  const c = new Client({ name: 't', version: '1' }, modern ? { versionNegotiation: { mode: { pin: '2026-07-28' } } } : {});
  await c.connect(new StreamableHTTPClientTransport(new URL(`${url}/mcp`), { requestInit: { headers: { authorization: `Bearer ${tok}` } } }));
  const call = async (name: string, args: Record<string, unknown> = {}) => { const r = await c.callTool({ name, arguments: args }); return { text: (r.content as { text: string }[])[0]!.text, isError: !!r.isError }; };
  return { c, call };
}

before(async () => {
  await stored.drop();
  fs.mkdirSync(root); fs.writeFileSync(path.join(root, 'app.js'), 'let total = 1;\n');
  await listen();
});
after(async () => { agent?.kill(); await relay.close(); await stored.drop(); fs.rmSync(base, { recursive: true, force: true }); });

test('full journey: sign up, pair, connect an AI app, edit, undo', async () => {
  assert.equal((await http('/signup', { invite: 'wrong', email: 'a@b.c', password: 'long enough password' })).status, 400);
  const r = await http('/signup', { invite: await relay.invite(), email: 'a@b.c', password: 'long enough password' });
  assert.equal(r.status, 303);
  assert.match(r.headers.get('set-cookie')!, /HttpOnly; SameSite=Lax/);
  cookie = r.headers.get('set-cookie')!.split(';')[0]!;

  assert.equal(await cli('add', root).exit, 0);
  const p = cli('pair', url);
  await until(() => /Code: /.test(p.text()), 'pair code');
  const code = /Code: (\S+)/.exec(p.text())![1]!;
  assert.equal((await http('/pair', { csrf: 'forged', code, confirm: 'yes' })).status, 403);
  const confirm = await (await http('/pair', { csrf: await csrf('/pair'), code })).text();
  assert.match(confirm, /Is this your computer/);
  await http('/pair', { csrf: await csrf('/pair'), code, confirm: 'yes' });
  assert.equal(await p.exit, 0, p.text());
  await startAgent();
  assert.match(await (await http('/')).text(), /Working[\s\S]*shop \(edit\)/);

  const app = await connectApp('write');
  const t = await tokenCall(app.form);
  assert.equal(t.status, 200);
  for (const modern of [false, true]) {
    const m = await mcp(t.j.access_token, modern);
    assert.equal((await m.c.listTools()).tools.length, 14);
    const read = await m.call('read_file', { path: 'app.js' });
    assert.match((await m.call('read_files', { paths: ['app.js', 'nope.js'] })).text, /let total = 1;[\s\S]*Not read: "nope\.js" does not exist/);
    const e = await m.call('edit_file', { path: 'app.js', version: /version (\w+)/.exec(read.text)![1], edits: [{ start_line: 1, end_line: 1, new_text: 'let total = 2;' }] });
    assert.ok(!e.isError, e.text);
    assert.equal(fs.readFileSync(path.join(root, 'app.js'), 'utf8'), 'let total = 2;\n');
    assert.ok(!(await m.call('undo_change', { change_id: /change ID ([\w-]+)/.exec(e.text)![1] })).isError);
    assert.equal(fs.readFileSync(path.join(root, 'app.js'), 'utf8'), 'let total = 1;\n');
    await m.c.close();
  }
  // Neither file names nor contents may reach the server's database.
  const all = JSON.stringify(await stored.dump());
  assert.ok(all.includes('edit_file'));
  assert.ok(!all.includes('app.js') && !all.includes('let total') && !all.includes(t.j.access_token));
});

test('OAuth: discovery, single-use codes, refresh, reuse, read-only', async () => {
  const no = await fetch(`${url}/mcp`, { method: 'POST' });
  assert.equal(no.status, 401);
  const meta = /resource_metadata="([^"]+)"/.exec(no.headers.get('www-authenticate')!)![1]!;
  assert.equal((await (await fetch(meta)).json() as { resource: string }).resource, `${url}/mcp`);

  const wrong = await connectApp('read');
  assert.equal((await tokenCall({ ...wrong.form, code_verifier: 'x'.repeat(43) })).j.error, 'invalid_grant');
  const a = await connectApp('read', 'Reader');
  const one = await tokenCall(a.form);
  const m = await mcp(one.j.access_token);
  assert.ok(!(await m.c.listTools()).tools.some(x => x.name === 'write_file'));
  const w = await m.call('write_file', { path: 'x', content: 'x' }).catch(() => ({ isError: true }));
  assert.ok(w.isError && !fs.existsSync(path.join(root, 'x')));

  const refresh = (rt: string) => tokenCall({ grant_type: 'refresh_token', client_id: a.client_id, refresh_token: rt });
  const two = await refresh(one.j.refresh_token);
  assert.equal(two.status, 200);
  assert.equal((await refresh(one.j.refresh_token)).status, 200, 'an immediate retry is allowed');
  await stored.ageRefreshTokens(1000);
  assert.equal((await refresh(one.j.refresh_token)).status, 400);
  assert.equal((await refresh(two.j.refresh_token)).status, 400, 'reuse removes the whole grant');
  const c = await connectApp('read');
  const race = await Promise.all([tokenCall(c.form), tokenCall(c.form)]);
  assert.equal(race.filter(r => r.status === 200).length, 1, 'only one of two simultaneous uses wins');
  const b = await connectApp('read'); const first = await tokenCall(b.form);
  assert.equal((await tokenCall(b.form)).status, 400);
  assert.equal((await fetch(`${url}/mcp`, { method: 'POST', headers: { authorization: `Bearer ${first.j.access_token}` } })).status, 401);
  assert.equal((await http('/oauth/authorize?client_id=nope&redirect_uri=https://evil.example')).status, 400);
  assert.equal((await http(`/oauth/authorize?client_id=${a.client_id}&redirect_uri=https://evil.example`)).status, 400);
  assert.equal((await http('/login?next=//evil.example')).headers.get('location'), '/');
});

test('reconnects by itself after a server restart and after an agent restart', async () => {
  const t = await tokenCall((await connectApp('write')).form);
  const port = Number(new URL(url).port);
  await relay.close(); await sleep(500); await listen(port);
  let m = await mcp(t.j.access_token);
  assert.match((await m.call('project_info')).text, /Project: shop/);
  agent!.kill('SIGKILL'); await until(() => agent!.signalCode, 'agent killed');
  const waiting = m.call('project_info');
  await startAgent();
  assert.match((await waiting).text, /Project: shop/, 'a call made while offline waits for the computer');
});

test('a second window is refused; dropped calls are reported', async () => {
  const two = cli('start'); assert.equal(await two.exit, 1); assert.match(two.text(), /already running/);
  const m = await mcp((await tokenCall((await connectApp('write')).form)).j.access_token);
  agent!.kill('SIGSTOP');
  const r = m.call('list_files');
  await sleep(300); agent!.kill('SIGKILL');
  const x = await r; assert.ok(x.isError); assert.match(x.text, /may or may not have finished/);
  await startAgent();
});

test('a user cannot reach another user\'s computer', async () => {
  const mine = cookie, device = String((await stored.dump()).devices![0]!.id);
  cookie = '';
  cookie = (await http('/signup', { invite: await relay.invite(), email: 'other@b.c', password: 'another long password' })).headers.get('set-cookie')!.split(';')[0]!;
  await http('/devices/remove', { csrf: await csrf(), id: device });
  assert.ok(await relay.db.device(device));
  const m = await mcp((await tokenCall((await connectApp('write')).form)).j.access_token);
  assert.match((await m.call('project_info')).text, /not connected/);
  cookie = mine;
});

test('an IDE can use the same project without the server', async () => {
  const c = new Client({ name: 'ide', version: '1' });
  await c.connect(new StdioClientTransport({ command: process.execPath, args: [CLI, 'mcp', '--client', 'Antigravity'], env: env as Record<string, string> }));
  await c.callTool({ name: 'save_handoff', arguments: { summary: 'From the IDE' } });
  const web = await mcp((await tokenCall((await connectApp('write', 'Claude')).form)).j.access_token);
  assert.ok(!(await web.call('update_memory', { add: [{ kind: 'decision', text: 'Use tabs, agreed in chat' }] })).isError);
  const seen = (await c.callTool({ name: 'project_info', arguments: {} })).content as { text: string }[];
  assert.match(seen[0]!.text, /decision: Use tabs, agreed in chat \(Claude, /);
  assert.match(c.getInstructions() ?? '', /project_info/);
  assert.ok(!JSON.stringify(await stored.dump()).includes('Use tabs'), 'the server does not store memory');
  const m = await mcp((await tokenCall((await connectApp('read')).form)).j.access_token);
  assert.match((await m.call('project_info')).text, /Antigravity[\s\S]*From the IDE/);
  await c.close();
});

test('Stop everything cuts access at once', async () => {
  const m = await mcp((await tokenCall((await connectApp('write')).form)).j.access_token);
  const stopped = new Promise<number | null>(r => agent!.on('close', r));
  assert.equal((await http('/stop', { csrf: await csrf() })).status, 303);
  await assert.rejects(m.call('project_info'));
  assert.equal(await stopped, 1);
});
