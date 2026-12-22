import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { ToolError } from './errors.js';

const alive = (pid: number) => {
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
};

/** Tries once. Returns a release function, or undefined if a running process holds the lock. */
export function tryLock(file: string): (() => void) | undefined {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const token = `${process.pid} ${crypto.randomUUID()}`;
  for (let i = 0; i < 2; i++) {
    try {
      fs.writeFileSync(file, token, { flag: 'wx', mode: 0o600 });
      return () => { try { if (fs.readFileSync(file, 'utf8') === token) fs.unlinkSync(file); } catch { /* already gone */ } };
    } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e; }
    try {
      const holder = fs.readFileSync(file, 'utf8');
      const pid = Number.parseInt(holder, 10);
      const abandoned = pid ? !alive(pid) : Date.now() - fs.statSync(file).mtimeMs > 5000;
      if (!abandoned || fs.readFileSync(file, 'utf8') !== holder) return undefined;
      fs.unlinkSync(file);
    } catch { /* released meanwhile: try again */ }
  }
  return undefined;
}

/** `deadline` is a performance.now() time. Work never starts after it, because the caller has given up by then. */
export async function withLock<T>(file: string, deadline: number, fn: () => Promise<T> | T): Promise<T> {
  let release: (() => void) | undefined;
  while (!(release = tryLock(file))) {
    if (performance.now() > deadline) throw new ToolError('The project is busy, probably with a running check. Nothing was done. Try again shortly.');
    await sleep(40);
  }
  try {
    if (performance.now() > deadline) throw new ToolError('The request waited too long. Nothing was done. Try again.');
    return await fn();
  } finally { release(); }
}
