import fs from 'node:fs';
import path from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';

// Runs in a worker so that a slow regular expression can be stopped.
const { root, files, source, flags, limit } = workerData as { root: string; files: string[]; source: string; flags: string; limit: number };
const re = new RegExp(source, flags);
const hits: { file: string; line: number; text: string }[] = [];
let more = false;
outer: for (const file of files) {
  let data: Buffer;
  try {
    const abs = path.join(root, file);
    if (fs.realpathSync.native(abs) !== abs || fs.statSync(abs).size > 2 * 1024 * 1024) continue;
    data = fs.readFileSync(abs);
  } catch { continue; }
  if (data.subarray(0, 8000).includes(0)) continue;
  const lines = data.toString('utf8').split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const m = re.exec(lines[i]!);
    if (!m) continue;
    if (hits.length >= limit) { more = true; break outer; }
    const from = Math.max(0, m.index - 100);
    hits.push({ file, line: i + 1, text: (from ? '…' : '') + lines[i]!.slice(from, from + 300) });
  }
}
parentPort!.postMessage({ hits, more });
