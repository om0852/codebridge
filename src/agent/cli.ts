#!/usr/bin/env node
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { buildMcpServer } from '../shared/tools.js';
import { addProject, loadConfig, projectState, removeProject, saveConfig, stateDir, type Config, type Project } from './config.js';
import { connect } from './connection.js';
import { execute } from './executor.js';
import { listChanges, pruneChanges, undoChange } from './journal.js';
import { tryLock, withLock } from './lock.js';
import { clearMemory, describeMemory, memoryFile, MemoryFileError, readMemory, undoMemory, updateMemory, USER, type Kind } from './memory.js';
import { findSandbox } from './sandbox.js';

const HELP = `CodeBridge: let AI chats and IDEs work on a project, with undo for every file change.

  codebridge add <folder> [--name NAME] [--read-only]   Share a project
  codebridge mode <project> edit|read-only              Change what AI may do
  codebridge check <project> <name> [options] -- <command...>
      --writable DIR   folder the command may write to (repeatable)
      --timeout SEC    1-180, default 120
      --image IMAGE    run in this Docker image (needed on Windows and macOS)
  codebridge remove <project>                           Stop sharing (files stay)
  codebridge pair <server-url>                          Link this computer to your account
  codebridge start                                      Connect for web chats; keep it open
  codebridge mcp [--project NAME] [--client NAME]       Serve an IDE on this computer
  codebridge changes <project>                          List AI changes
  codebridge undo <project> <change-id>                 Undo one change
  codebridge undo <project> --last N                    Undo the latest N changes
  codebridge memory <project>                           Show what AI apps remember
  codebridge memory <project> add "<text>" [--kind rule|decision|fact]
  codebridge memory <project> edit <item-id> "<text>"
  codebridge memory <project> remove <item-id>
  codebridge memory <project> undo <change-id>
  codebridge memory <project> clear --yes               Delete all memory and its history
  codebridge status                                     Show the setup`;

const say = (m: string): void => { process.stdout.write(`${m}\n`); };
class UsageError extends Error {}
function find(c: Config, name: string | undefined): Project {
  if (!name) throw new UsageError('Which project? "codebridge status" lists them.');
  const p = c.projects.find(x => x.name.toLowerCase() === name.toLowerCase());
  if (!p) throw new UsageError(`There is no project called "${name}".`);
  return p;
}

async function memory(p: Project, [action, x, y, ...extra]: string[], kind: string, yes: boolean | undefined): Promise<string> {
  const usage = (rest: string) => new UsageError(`Usage: codebridge memory <project> ${rest}`);
  const locked = <T>(fn: () => T) => withLock(path.join(projectState(p), 'lock'), performance.now() + 10_000, fn);
  const none = { add: [], replace: [], remove: [] };
  try {
    switch (action) {
      case undefined: return await locked(() => describeMemory(readMemory(p)));
      case 'add': {
        // More words than expected usually means forgotten quotes; saving only the first would lose text.
        if (!x || y !== undefined) throw usage('add "<text>" [--kind rule|decision|fact]');
        if (!['rule', 'decision', 'fact'].includes(kind)) throw new UsageError('--kind must be rule, decision or fact.');
        const { entry } = await locked(() => updateMemory(p, { ...none, add: [{ kind: kind as Kind, text: x }] }, USER));
        return entry ? `Saved. Change ID ${entry.id}.` : 'Already saved.';
      }
      case 'edit': {
        if (!x || !y || extra.length) throw usage('edit <item-id> "<text>"');
        return `Saved. Change ID ${(await locked(() => updateMemory(p, { ...none, replace: [{ id: x, text: y }] }, USER))).entry!.id}.`;
      }
      case 'remove': {
        if (!x || y !== undefined) throw usage('remove <item-id>');
        return `Removed. Change ID ${(await locked(() => updateMemory(p, { ...none, remove: [x] }, USER))).entry!.id}.`;
      }
      case 'undo': {
        if (!x || y !== undefined) throw usage('undo <change-id>');
        return `Undone. Change ID ${(await locked(() => undoMemory(p, x))).id}.`;
      }
      case 'clear': {
        if (x !== undefined) throw usage('clear --yes');
        if (!yes) throw new UsageError(`This deletes all memory of "${p.name}" and its history for good. Add --yes to do it.`);
        await locked(() => clearMemory(p));
        return `Memory of "${p.name}" was deleted.`;
      }
      default: throw usage('[add|edit|remove|undo|clear]');
    }
  } catch (e) {
    if (e instanceof MemoryFileError) throw new Error(`Project memory could not be read, so nothing was changed. Check this file: ${memoryFile(p)}`);
    throw e;
  }
}

async function pair(url: string | undefined): Promise<void> {
  if (!url) throw new UsageError('Usage: codebridge pair <server-url>');
  const u = new URL(url);
  if (u.protocol !== 'https:' && !['localhost', '127.0.0.1'].includes(u.hostname)) throw new UsageError('The server address must start with https://');
  const post = async (route: string, body: object) => {
    const r = await fetch(new URL(route, u.origin), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(20_000) });
    const j = await r.json().catch(() => ({})) as Record<string, string>;
    if (!r.ok) throw new Error(j.error ?? `The server answered ${r.status}.`);
    return j;
  };
  const keys = crypto.generateKeyPairSync('ed25519');
  const start = await post('/device/start', { name: os.hostname().slice(0, 60), publicKey: keys.publicKey.export({ format: 'der', type: 'spki' }).toString('base64') });
  say(`Open this page and enter the code:\n\n  ${u.origin}/pair\n\n  Code: ${start.userCode}\n\nWaiting (the code lasts 10 minutes)...`);
  for (;;) {
    await sleep(2000);
    const r = await post('/device/poll', { deviceCode: start.deviceCode });
    if (r.status === 'waiting') continue;
    if (r.status !== 'paired') throw new Error('The code expired. Run the command again.');
    const c = loadConfig();
    c.relay = { url: u.origin, deviceId: r.deviceId!, privateKey: keys.privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64') };
    saveConfig(c);
    return say('Paired. Run "codebridge start" and keep it open while you use web chats.');
  }
}

async function main(argv: string[]): Promise<void> {
  const split = argv.indexOf('--');
  const command = split < 0 ? [] : argv.slice(split + 1);
  const { values: v, positionals: [cmd, a, b, ...rest] } = parseArgs({
    args: split < 0 ? argv : argv.slice(0, split), allowPositionals: true,
    options: {
      name: { type: 'string' }, 'read-only': { type: 'boolean' }, writable: { type: 'string', multiple: true }, timeout: { type: 'string' },
      image: { type: 'string' }, project: { type: 'string' }, client: { type: 'string' }, last: { type: 'string' }, kind: { type: 'string' }, yes: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
    },
  });
  if (!cmd || v.help || cmd === 'help') return say(HELP);
  const c = loadConfig();
  switch (cmd) {
    case 'add': {
      if (!a) throw new UsageError('Usage: codebridge add <folder>');
      const before = c.removed?.length ?? 0;
      const p = addProject(c, a, v.name, v['read-only']);
      const back = (c.removed?.length ?? 0) < before;
      saveConfig(c);
      return say(`Sharing "${p.name}" (${p.mode}): ${p.path}\nIf "codebridge start" is already running, restart it so web chats see this project.${back ? `\nIts earlier memory, notes and saved changes are back. "codebridge memory ${p.name} clear" deletes the memory.` : ''}`);
    }
    case 'mode': {
      const p = find(c, a);
      if (b !== 'edit' && b !== 'read-only') throw new UsageError('The mode must be edit or read-only.');
      p.mode = b; saveConfig(c);
      return say(`"${p.name}" is now ${b}. This applies immediately.`);
    }
    case 'check': {
      const p = find(c, a);
      if (!b || !/^[\w.-]{1,60}$/.test(b) || !command.length) throw new UsageError('Usage: codebridge check <project> <name> [options] -- <command...>');
      const timeoutSec = Number(v.timeout ?? 120);
      if (!Number.isInteger(timeoutSec) || timeoutSec < 1 || timeoutSec > 180) throw new UsageError('--timeout must be 1 to 180 seconds.');
      p.checks[b] = { command, writable: v.writable ?? [], timeoutSec, ...(v.image ? { image: v.image } : {}) };
      saveConfig(c);
      say(`AI can now run "${b}": ${command.join(' ')}`);
      if (!findSandbox(p.checks[b])) say(v.image ? 'Note: Docker is not running, so it will not work yet.' : 'Note: no sandbox was found, so it will not work yet. Install "bubblewrap" (Linux, WSL) or use --image with Docker.');
      return;
    }
    case 'remove': { const p = find(c, a); removeProject(c, p); saveConfig(c); return say(`Stopped sharing "${p.name}". Its files were not touched. Its memory is kept on this computer in case you add it again; to delete it, add it again and run "codebridge memory ${p.name} clear --yes".`); }
    case 'memory': return say(await memory(find(c, a), b === undefined ? [] : [b, ...rest], v.kind ?? 'rule', v.yes));
    case 'pair': return pair(a);
    case 'start': {
      if (!c.projects.length) throw new UsageError('Share a project first: codebridge add <folder>');
      if (!c.relay) throw new UsageError('Pair this computer first: codebridge pair <server-url>');
      const release = tryLock(path.join(stateDir(), 'start.lock'));
      if (!release) throw new UsageError('CodeBridge is already running on this computer.');
      c.projects.forEach(pruneChanges);
      const conn = connect(m => say(`${new Date().toLocaleTimeString()}  ${m}`));
      say(`Sharing: ${c.projects.map(p => `${p.name} (${p.mode})`).join(', ')}. Press Ctrl+C to disconnect.`);
      for (const s of ['SIGINT', 'SIGTERM'] as const) process.once(s, () => conn.stop());
      const why = await conn.done;
      release();
      say(why);
      process.exit(why === 'Stopped.' ? 0 : 1);
    }
    // falls through is impossible: start always exits
    case 'mcp': {
      const only = v.project ? find(c, v.project).name : undefined;
      serveStdio(() => buildMcpServer('write', (tool, args) => execute(tool, args, { client: v.client ?? 'IDE', access: 'write', budgetMs: 200_000 }, only)));
      return;
    }
    case 'changes': {
      const list = listChanges(find(c, a), 50);
      return say(list.map(x => `${x.id}  ${new Date(x.time).toLocaleString()}  ${x.op.padEnd(6)}  ${x.path}  (${x.client})`).join('\n') || 'No changes yet.');
    }
    case 'undo': {
      const p = find(c, a);
      const n = v.last === undefined ? 0 : Number(v.last);
      if (!b && !(Number.isInteger(n) && n > 0)) throw new UsageError('Give a change ID, or --last N.');
      await withLock(path.join(projectState(p), 'lock'), performance.now() + 10_000, () => {
        const all = listChanges(p, 100_000);
        // Undo entries and the changes they reversed are already settled.
        const settled = new Set(all.filter(x => x.undoes).map(x => x.undoes));
        const ids = b ? [b] : all.filter(x => !x.undoes && !settled.has(x.id)).slice(0, n).map(x => x.id);
        if (!ids.length) say('Nothing to undo.');
        for (const id of ids) say(`Undone: ${undoChange(p, id, 'you').path}`);
      });
      return;
    }
    case 'status': {
      say(`Settings: ${stateDir()}\nServer: ${c.relay?.url ?? 'not paired'}\nSandbox for checks: ${findSandbox() ?? (findSandbox({ image: 'x' }) ? 'Docker (use --image)' : 'none')}`);
      for (const p of c.projects) say(`\n${p.name} (${p.mode})\n  ${p.path}\n  Checks: ${Object.entries(p.checks).map(([n, k]) => `${n} = ${k.command.join(' ')}`).join('; ') || 'none'}`);
      return;
    }
    default: throw new UsageError(`Unknown command "${cmd}".\n\n${HELP}`);
  }
}

main(process.argv.slice(2)).catch(e => { console.error((e as Error).message); process.exit(1); });
