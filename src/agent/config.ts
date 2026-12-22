import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as z from 'zod';
import { ToolError } from './errors.js';
import { isInside } from './guard.js';

const Check = z.object({
  command: z.array(z.string()).min(1),
  writable: z.array(z.string()).default([]),
  timeoutSec: z.number().int().min(1).max(180).default(120),
  image: z.string().optional(),
});
export type Check = z.infer<typeof Check>;
const Project = z.object({
  id: z.string(), name: z.string(), path: z.string(),
  mode: z.enum(['edit', 'read-only']).default('edit'),
  checks: z.record(z.string(), Check).default({}),
});
export type Project = z.infer<typeof Project>;
const Config = z.object({
  relay: z.object({ url: z.string(), deviceId: z.string(), privateKey: z.string() }).optional(),
  projects: z.array(Project).default([]),
  /** Projects no longer shared, oldest first, so that adding a folder again brings its memory and history back. */
  removed: z.array(z.object({ id: z.string(), path: z.string() })).optional(),
});
export type Config = z.infer<typeof Config>;

/** Lives outside every project, so AI tools can never change their own limits. */
export const stateDir = () => process.env.CODEBRIDGE_HOME ?? path.join(os.homedir(), '.codebridge');
export const projectState = (p: Project) => path.join(stateDir(), 'projects', p.id);

export function atomicWrite(file: string, data: string | Uint8Array, mode = 0o600): void {
  const tmp = path.join(path.dirname(file), `.codebridge-${crypto.randomBytes(6).toString('hex')}.tmp`);
  const fd = fs.openSync(tmp, 'wx', mode);
  try {
    try { fs.writeFileSync(fd, data); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.chmodSync(tmp, mode);
    // Windows briefly refuses to replace a file that an editor or virus scanner has open.
    for (let i = 0; ; i++) {
      try { fs.renameSync(tmp, file); return; } catch (e) {
        if (i >= 9 || !['EPERM', 'EBUSY', 'EACCES'].includes((e as NodeJS.ErrnoException).code ?? '')) throw e;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
      }
    }
  } catch (e) { fs.rmSync(tmp, { force: true }); throw e; }
}

export function loadConfig(): Config {
  const file = path.join(stateDir(), 'config.json');
  let raw: string;
  try { raw = fs.readFileSync(file, 'utf8'); } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { projects: [] };
    throw e;
  }
  return Config.parse(JSON.parse(raw));
}
export function saveConfig(c: Config): void {
  fs.mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
  atomicWrite(path.join(stateDir(), 'config.json'), JSON.stringify(c, null, 2));
}

export function addProject(c: Config, folder: string, name?: string, readOnly = false): Project {
  const real = fs.realpathSync.native(path.resolve(folder));
  if (!fs.statSync(real).isDirectory()) throw new ToolError(`${real} is not a folder.`);
  fs.mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
  if (isInside(real, fs.realpathSync.native(os.homedir())) || isInside(real, fs.realpathSync.native(stateDir())))
    throw new ToolError('That folder is too broad to share. Choose one project folder, not your home folder or a whole drive.');
  // AI must not be able to edit the program that enforces its limits.
  const self = fs.realpathSync.native(fileURLToPath(new URL('../../..', import.meta.url)));
  if (isInside(real, self) || isInside(self, real)) throw new ToolError('That folder contains CodeBridge itself, so AI could change its own limits. Choose another project folder.');
  const finalName = name ?? path.basename(real);
  if (!/^[\w .-]{1,80}$/.test(finalName)) throw new ToolError('Project names can use letters, numbers, spaces, dots, dashes and underscores.');
  if (c.projects.some(p => p.name.toLowerCase() === finalName.toLowerCase())) throw new ToolError(`A project called "${finalName}" already exists.`);
  const known = c.removed?.findLast(r => r.path === real);
  if (known) c.removed = c.removed!.filter(r => r.path !== real);
  const p: Project = { id: known?.id ?? crypto.randomBytes(8).toString('hex'), name: finalName, path: real, mode: readOnly ? 'read-only' : 'edit', checks: {} };
  c.projects.push(p);
  return p;
}

export function removeProject(c: Config, p: Project): void {
  c.projects = c.projects.filter(x => x !== p);
  c.removed = [...(c.removed ?? []).filter(r => r.path !== p.path), { id: p.id, path: p.path }].slice(-50);
}
