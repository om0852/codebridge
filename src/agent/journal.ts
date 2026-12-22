import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { atomicWrite, projectState, type Project } from './config.js';
import { ToolError } from './errors.js';
import { redact, resolvePath } from './guard.js';

export const versionOf = (data: Uint8Array) => crypto.createHash('sha256').update(data).digest('hex').slice(0, 16);

export interface Change {
  id: string; time: string; client: string; op: 'create' | 'edit' | 'delete' | 'undo';
  path: string; before: string | null; after: string | null; mode: number; undoes?: string;
}
const KEEP_DAYS = 30;
const DELETE_LIMIT = 20;
const dir = (p: Project) => path.join(projectState(p), 'changes');

function current(abs: string): { data: Buffer; mode: number } | null {
  try { return { data: fs.readFileSync(abs), mode: fs.statSync(abs).mode & 0o777 }; }
  catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null; throw e; }
}

/** The only function that changes project files. It saves the previous content before touching anything. */
export function applyChange(p: Project, rel: string, next: Uint8Array | null, client: string, undoes?: string, mode?: number): Change {
  const { abs } = resolvePath(p.path, rel, 'write');
  const old = current(abs);
  if (!old && !next) throw new ToolError(`"${rel}" does not exist.`);
  if (old && !next && !undoes) {
    const since = Date.now() - 10 * 60_000;
    const recent = listChanges(p, 200).filter(c => c.op === 'delete' && Date.parse(c.time) > since).length;
    if (recent >= DELETE_LIMIT) throw new ToolError(`Stopped: ${DELETE_LIMIT} files were deleted in the last 10 minutes. Ask the user to check this. "codebridge changes" lists them.`);
  }
  const id = `${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
  const change: Change = {
    id, time: new Date().toISOString(), client, path: rel,
    op: undoes ? 'undo' : !old ? 'create' : !next ? 'delete' : 'edit',
    before: old ? versionOf(old.data) : null, after: next ? versionOf(next) : null,
    mode: old?.mode ?? mode ?? 0o644, ...(undoes ? { undoes } : {}),
  };
  fs.mkdirSync(dir(p), { recursive: true, mode: 0o700 });
  if (old) atomicWrite(path.join(dir(p), `${id}.before`), old.data);
  atomicWrite(path.join(dir(p), `${id}.json`), JSON.stringify(change));
  if (next) {
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    atomicWrite(abs, next, change.mode);
  } else fs.unlinkSync(abs);
  return change;
}

export function listChanges(p: Project, limit: number): Change[] {
  let names: string[];
  try { names = fs.readdirSync(dir(p)); } catch { return []; }
  return names.filter(n => n.endsWith('.json')).sort().reverse().slice(0, limit)
    .map(n => JSON.parse(fs.readFileSync(path.join(dir(p), n), 'utf8')) as Change);
}

export function undoChange(p: Project, id: string, client: string): Change {
  let c: Change;
  try { c = JSON.parse(fs.readFileSync(path.join(dir(p), `${id}.json`), 'utf8')) as Change; }
  catch { throw new ToolError(`There is no saved change "${id}". Use list_changes to see the IDs.`); }
  const { abs } = resolvePath(p.path, c.path, 'write');
  const now = current(abs);
  const v = now ? versionOf(now.data) : null;
  if (v === c.before) throw new ToolError(`"${c.path}" is already as it was before that change.`);
  if (v !== c.after) throw new ToolError(`"${c.path}" has changed again since then, so undoing would lose newer work. Undo the newer changes first.`);
  const before = c.before === null ? null : fs.readFileSync(path.join(dir(p), `${id}.before`));
  return applyChange(p, c.path, before, client, id, c.mode);
}

export function pruneChanges(p: Project): void {
  const limit = Date.now() - KEEP_DAYS * 86_400_000;
  let names: string[];
  try { names = fs.readdirSync(dir(p)); } catch { return; }
  for (const n of names) if (Number.parseInt(n.split('-')[0]!, 36) < limit) fs.rmSync(path.join(dir(p), n), { force: true });
}

export interface Note { time: string; client: string; summary: string; decisions?: string; next_steps?: string }
const notesDir = (p: Project) => path.join(projectState(p), 'notes');
export function saveNote(p: Project, note: Omit<Note, 'time'>): void {
  fs.mkdirSync(notesDir(p), { recursive: true, mode: 0o700 });
  const safe = JSON.parse(redact(JSON.stringify({ time: new Date().toISOString(), ...note }))) as Note;
  atomicWrite(path.join(notesDir(p), `${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}.json`), JSON.stringify(safe));
  for (const old of fs.readdirSync(notesDir(p)).sort().reverse().slice(20)) fs.rmSync(path.join(notesDir(p), old), { force: true });
}
export function readNotes(p: Project, limit: number): Note[] {
  try {
    return fs.readdirSync(notesDir(p)).filter(n => n.endsWith('.json')).sort().reverse().slice(0, limit)
      .map(n => JSON.parse(fs.readFileSync(path.join(notesDir(p), n), 'utf8')) as Note);
  } catch { return []; }
}
