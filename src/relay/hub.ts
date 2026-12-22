import crypto from 'node:crypto';
import type { Server } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { WebSocket, WebSocketServer } from 'ws';
import { authMessage, CLOSE, ToRelay, type ToAgent } from '../shared/protocol.js';
import type { Access, ToolResult } from '../shared/tools.js';
import type { Db } from './db.js';

interface Conn {
  ws: WebSocket; deviceId: string; userId: string; name: string;
  projects: { name: string; mode: string }[];
  verifiedAt: number | undefined; healthy: boolean;
  calls: Map<string, (r: ToolResult) => void>;
  probe?: { id: string; timer: NodeJS.Timeout };
}
export interface HubOptions { probeMs: number; reconnectWaitMs: number; callMs: number }

/** Knows which computers are connected. A computer counts as online only after answering a real request. */
export class Hub {
  private readonly conns = new Map<string, Conn>();
  private readonly prober: NodeJS.Timeout;
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: 4 << 20, perMessageDeflate: false });
  constructor(private readonly db: Db, private readonly origin: string, private readonly o: HubOptions) {
    this.prober = setInterval(() => { for (const c of this.conns.values()) this.probe(c); }, o.probeMs).unref();
  }

  attach(server: Server): void {
    server.on('upgrade', (req, socket, head) => {
      socket.on('error', () => socket.destroy());
      // Agents are not browsers. Refusing Origin keeps websites from opening this socket.
      if (req.url !== '/device' || req.headers.origin || this.wss.clients.size >= 5000) return void socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      this.wss.handleUpgrade(req, socket, head, ws => this.accept(ws));
    });
  }

  private accept(ws: WebSocket): void {
    const nonce = crypto.randomBytes(32).toString('base64');
    let conn: Conn | undefined, checking = false;
    const authTimer = setTimeout(() => ws.close(CLOSE.badAuth), 15_000);
    const send = (m: ToAgent) => ws.send(JSON.stringify(m));
    ws.on('error', () => ws.terminate());
    ws.on('message', data => {
      let m: ToRelay;
      try { m = ToRelay.parse(JSON.parse(String(data))); } catch { return ws.close(1008); }
      if (!conn) {
        if (m.type !== 'auth' || checking) return ws.close(1008);
        checking = true;
        this.db.device(m.deviceId).then(d => {
        if (ws.readyState !== WebSocket.OPEN) return;
        clearTimeout(authTimer);
        let ok = false;
        try {
          ok = !!d && crypto.verify(null, authMessage(this.origin, m.deviceId, nonce),
            { key: Buffer.from(d.public_key, 'base64'), format: 'der', type: 'spki' }, Buffer.from(m.signature, 'base64'));
        } catch { /* malformed signature */ }
        if (!ok) return ws.close(CLOSE.badAuth);
        conn = { ws, deviceId: m.deviceId, userId: d!.user_id, name: d!.name, projects: m.projects, verifiedAt: undefined, healthy: false, calls: new Map() };
        // One owner per computer: the newest connection wins and the old one cannot change its state.
        const old = this.conns.get(m.deviceId);
        this.conns.set(m.deviceId, conn);
        if (old) this.drop(old, CLOSE.replaced);
        this.probe(conn);
        // A database problem is temporary, so the agent should retry rather than ask to be paired again.
        }).catch((e: Error) => { console.error('Device login failed:', e.message); ws.close(1013); });
        return;
      }
      if (m.type === 'result') conn.calls.get(m.id)?.({ text: m.text, isError: m.isError });
      else if (m.type === 'probe-ok' && conn.probe?.id === m.id) {
        clearTimeout(conn.probe.timer);
        delete conn.probe;
        conn.verifiedAt = Date.now();
        conn.healthy = m.ok;
      }
    });
    ws.on('close', () => { clearTimeout(authTimer); if (conn) this.drop(conn); });
    send({ type: 'challenge', nonce });
  }

  private probe(c: Conn): void {
    if (c.probe || c.ws.readyState !== WebSocket.OPEN) return;
    const id = crypto.randomUUID();
    c.probe = { id, timer: setTimeout(() => { this.drop(c); c.ws.terminate(); }, 10_000) };
    c.ws.send(JSON.stringify({ type: 'probe', id } satisfies ToAgent));
  }

  private drop(c: Conn, code?: number): void {
    if (this.conns.get(c.deviceId) === c) this.conns.delete(c.deviceId);
    clearTimeout(c.probe?.timer);
    for (const done of c.calls.values()) done({ isError: true, text: 'The connection to the computer dropped during this call, so it may or may not have finished. Check with list_changes or read_file before trying again.' });
    c.calls.clear();
    if (code) c.ws.close(code);
  }

  private online = (userId: string) => [...this.conns.values()].filter(c => c.userId === userId && c.verifiedAt && c.healthy);
  state(deviceId: string): { verifiedAt: number; healthy: boolean; projects: Conn['projects'] } | undefined {
    const c = this.conns.get(deviceId);
    return c?.verifiedAt ? { verifiedAt: c.verifiedAt, healthy: c.healthy, projects: c.projects } : undefined;
  }
  revoke(deviceId: string): void { const c = this.conns.get(deviceId); if (c) this.drop(c, CLOSE.revoked); }

  async call(userId: string, client: string, access: Access, tool: string, args: Record<string, unknown>): Promise<ToolResult> {
    const fail = (text: string): ToolResult => ({ isError: true, text });
    // Short network drops are common, so give the computer a moment to come back.
    const until = Date.now() + this.o.reconnectWaitMs;
    let online = this.online(userId);
    while (!online.length && Date.now() < until) { await sleep(100); online = this.online(userId); }
    if (!online.length) return fail('The user\'s computer is not connected. Ask them to run "codebridge start" there and keep it open.');

    let target = online[0]!;
    if (online.length > 1) {
      const wanted = typeof args.project === 'string' ? args.project.toLowerCase() : undefined;
      const all = online.flatMap(c => c.projects.map(p => ({ c, id: `${p.name}@${c.name}`, p })));
      const list = all.map(x => `- ${x.id} (${x.p.mode})`).join('\n');
      if (!wanted) return tool === 'project_info' ? { text: `Shared projects:\n${list}\nPass one as project.` } : fail(`Several projects are shared. Pass project as one of:\n${list}`);
      const hits = all.filter(x => x.id.toLowerCase() === wanted || x.p.name.toLowerCase() === wanted);
      if (hits.length !== 1) return fail(`${hits.length ? 'More than one computer has that project' : 'There is no such project'}. Use one of:\n${list}`);
      target = hits[0]!.c;
      args = { ...args, project: hits[0]!.p.name };
    }
    if (target.calls.size >= 20) return fail('Too many calls are running at once. Wait for some to finish.');
    const id = crypto.randomUUID();
    const budgetMs = this.o.callMs;
    return new Promise(resolve => {
      const finish = (r: ToolResult) => { clearTimeout(timer); target.calls.delete(id); resolve(r); };
      // The agent stops first; this only covers an answer that never arrives.
      const timer = setTimeout(() => finish(fail('The computer did not answer in time. Check the result with list_changes before trying again.')), budgetMs + 10_000);
      target.calls.set(id, finish);
      target.ws.send(JSON.stringify({ type: 'call', id, tool, args, client, access, budgetMs } satisfies ToAgent));
    });
  }

  close(): void { clearInterval(this.prober); for (const ws of this.wss.clients) ws.terminate(); this.wss.close(); }
}
