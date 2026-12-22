import crypto from 'node:crypto';
import WebSocket from 'ws';
import { authMessage, CLOSE, ToAgent, type ToRelay } from '../shared/protocol.js';
import { loadConfig } from './config.js';
import { execute, healthy } from './executor.js';

export interface Connection { stop(): void; done: Promise<string> }
const SILENCE_MS = Number(process.env.CODEBRIDGE_SILENCE_MS ?? 50_000);

/** Keeps one connection to the relay alive until stopped or refused. */
export function connect(log: (m: string) => void): Connection {
  const relay = loadConfig().relay;
  if (!relay) throw new Error('This computer is not paired yet.');
  const key = crypto.createPrivateKey({ key: Buffer.from(relay.privateKey, 'base64'), format: 'der', type: 'pkcs8' });
  let ws: WebSocket | undefined, retry: NodeJS.Timeout | undefined, stopped = false, attempt = 0;
  let finish!: (why: string) => void;
  const done = new Promise<string>(r => { finish = r; });

  const open = () => {
    const sock = ws = new WebSocket(`${relay.url.replace(/^http/, 'ws')}/device`, { maxPayload: 8 << 20, handshakeTimeout: 15_000, perMessageDeflate: false });
    const send = (m: ToRelay) => { if (sock.readyState === WebSocket.OPEN) sock.send(JSON.stringify(m)); };
    let ready = false;
    // The relay checks us regularly, so silence means a dead connection even if the socket looks open.
    let watchdog: NodeJS.Timeout | undefined;
    const heard = () => { clearTimeout(watchdog); watchdog = setTimeout(() => sock.terminate(), SILENCE_MS); };
    sock.on('open', heard);
    sock.on('message', data => {
      heard();
      let m: ToAgent;
      try { m = ToAgent.parse(JSON.parse(String(data))); } catch { return log('Ignored a message this version does not understand.'); }
      if (m.type === 'challenge') {
        const signature = crypto.sign(null, authMessage(relay.url, relay.deviceId, m.nonce), key).toString('base64');
        send({ type: 'auth', deviceId: relay.deviceId, signature, projects: loadConfig().projects.map(p => ({ name: p.name, mode: p.mode })) });
      } else if (m.type === 'probe') {
        send({ type: 'probe-ok', id: m.id, ok: healthy() });
        if (!ready) { ready = true; attempt = 0; log('Connected and working.'); }
      } else {
        const { id, tool, client } = m;
        void execute(tool, m.args, m).then(r => {
          log(`${client}: ${tool} ${r.isError ? 'refused or failed' : 'done'}`);
          send({ type: 'result', id, text: r.text, isError: r.isError ?? false });
        });
      }
    });
    sock.on('error', e => { if (attempt === 0) log(`Connection problem: ${e.message}`); });
    sock.on('close', code => {
      clearTimeout(watchdog);
      if (stopped) return;
      const final = code === CLOSE.replaced ? 'Another CodeBridge window for this computer took over.'
        : code === CLOSE.badAuth || code === CLOSE.revoked ? 'The server no longer accepts this computer. Pair it again with "codebridge pair".' : undefined;
      if (final) { stopped = true; return finish(final); }
      const wait = Math.min(30_000, 500 * 2 ** attempt++) * (0.5 + Math.random() / 2);
      if (attempt === 1) log('Connection lost. Reconnecting...');
      retry = setTimeout(open, wait);
    });
  };
  open();
  return { done, stop() { stopped = true; clearTimeout(retry); ws?.close(); finish('Stopped.'); } };
}
