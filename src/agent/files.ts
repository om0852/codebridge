import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { ToolError } from './errors.js';
import { isSecret } from './guard.js';

const run = promisify(execFile);
const SKIP = new Set(['node_modules', '.git', 'dist', 'build', 'out', 'target', '.next', '.venv', 'venv', '__pycache__', 'vendor', 'coverage', '.cache']);
const MAX_FILES = 50_000;

/** Read-only git, with the settings that could start other programs turned off. */
export async function git(root: string, args: string[]): Promise<string> {
  const { stdout } = await run('git', ['-c', 'core.fsmonitor=false', '-c', 'core.quotePath=false', '--no-pager', ...args], {
    cwd: root, maxBuffer: 32 * 1024 * 1024, timeout: 20_000, windowsHide: true,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' },
  });
  return stdout;
}
export const isRepo = (root: string) => git(root, ['rev-parse', '--is-inside-work-tree']).then(o => o.trim() === 'true', () => false);

/** Regular project files as forward-slash relative paths. Links are left out. */
export async function projectFiles(root: string): Promise<string[]> {
  let names: string[];
  if (await isRepo(root)) {
    names = [...new Set((await git(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard'])).split('\0').filter(Boolean))];
  } else {
    names = [];
    const walk = (rel: string) => {
      for (const e of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
        if (names.length >= MAX_FILES) return;
        const child = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) { if (!SKIP.has(e.name)) { try { walk(child); } catch { /* unreadable folder */ } } }
        else if (e.isFile()) names.push(child);
      }
    };
    walk('');
  }
  return names.filter(n => !isSecret(n)).slice(0, MAX_FILES)
    .filter(n => fs.lstatSync(path.join(root, n), { throwIfNoEntry: false })?.isFile()).sort();
}

export const MAX_FILE = 2 * 1024 * 1024;
export function readText(abs: string, rel: string): { data: Buffer; text: string } {
  const st = fs.statSync(abs);
  if (st.isDirectory()) throw new ToolError(`"${rel}" is a folder. Use list_files.`);
  if (!st.isFile()) throw new ToolError(`"${rel}" is not a regular file.`);
  if (st.size > MAX_FILE) throw new ToolError(`"${rel}" is ${(st.size / 1048576).toFixed(1)} MB; the limit is 2 MB. Use search_files to find the part you need.`);
  const data = fs.readFileSync(abs);
  if (data.includes(0)) throw new ToolError(`"${rel}" is a binary file.`);
  try { return { data, text: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data) }; }
  catch { throw new ToolError(`"${rel}" is not UTF-8 text, so it cannot be read or edited safely.`); }
}

/** Lines keep their own endings, so untouched lines stay byte-for-byte the same. */
export const splitLines = (text: string) => text === '' ? [] : text.split(/(?<=\n)/);
export const stripEol = (line: string) => line.replace(/\r?\n$/, '');

export function applyLineEdits(text: string, edits: { start_line: number; end_line: number; new_text: string }[]): string {
  const bom = text.startsWith('\uFEFF') ? '\uFEFF' : '';
  const lines = splitLines(text.slice(bom.length));
  const eol = lines.filter(l => l.endsWith('\r\n')).length * 2 > lines.length ? '\r\n' : '\n';
  const sorted = [...edits].sort((a, b) => a.start_line - b.start_line || a.end_line - b.end_line);
  let last = 0;
  for (const e of sorted) {
    if (e.end_line < e.start_line - 1) throw new ToolError(`end_line ${e.end_line} is before start_line ${e.start_line}.`);
    if (e.start_line > lines.length + 1 || e.end_line > lines.length) throw new ToolError(`The file has ${lines.length} lines, so ${e.start_line}-${e.end_line} is out of range.`);
    if (e.start_line <= last) throw new ToolError(`Edits overlap at line ${e.start_line}. Combine them into one.`);
    last = Math.max(e.end_line, e.start_line - 1);
  }
  const endsWithNewline = lines.length === 0 || lines.at(-1)!.endsWith('\n');
  for (const e of sorted.reverse()) {
    const next = splitLines(e.new_text.replace(/\r\n/g, '\n')).map(l => stripEol(l) + eol);
    if (e.start_line === lines.length + 1 && lines.length && !lines.at(-1)!.endsWith('\n')) lines[lines.length - 1] += eol;
    lines.splice(e.start_line - 1, e.end_line - e.start_line + 1, ...next);
  }
  if (!endsWithNewline && lines.length) lines[lines.length - 1] = stripEol(lines.at(-1)!);
  return bom + lines.join('');
}
