import fs from 'node:fs';
import path from 'node:path';
import { ToolError } from './errors.js';

const SECRET_DIRS = new Set(['.git', '.ssh', '.aws', '.gnupg', '.kube', '.azure', '.gcloud']);
const SECRET_FILES: RegExp[] = [
  /^\.env(\..+)?$/, /\.(pem|key|p12|pfx|jks|keystore|kdbx|tfvars)$/, /^id_(rsa|dsa|ecdsa|ed25519)/,
  /^\.(npmrc|pypirc|netrc|pgpass|git-credentials|dockercfg)$/, /^_netrc$/,
  /^credentials(\.json|\.toml)?$/, /^service-?account.*\.json$/, /^secrets?\.(json|ya?ml|toml)$/,
  /\.tfstate(\..+)?$/,
];
const SECRET_EXCEPTIONS = /^\.env\.(example|sample|template|dist)$/;
/** Editors and tools may run these by themselves, outside the sandbox, so AI may read but not change them. */
const AUTORUN = new Set(['.vscode', '.idea', '.husky', '.githooks', '.claude', '.cursor', '.gemini', '.codex',
  '.agent', '.agents', '.windsurf', '.devcontainer', '.mcp.json', '.envrc', '.gitmodules']);

const segments = (rel: string) => rel.split(/[\\/]/).filter(Boolean).map(s => s.toLowerCase());

export function isSecret(rel: string): boolean {
  const parts = segments(rel);
  if (parts.some(p => SECRET_DIRS.has(p))) return true;
  const base = parts.at(-1) ?? '';
  return !SECRET_EXCEPTIONS.test(base) && SECRET_FILES.some(r => r.test(base));
}
export const isAutorun = (rel: string) => segments(rel).some(p => AUTORUN.has(p));

export function isInside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

export interface Resolved { abs: string; rel: string; exists: boolean }

/**
 * Turns an AI-supplied path into a real path inside the project.
 * All rules run on the path after links are resolved, so neither links nor Windows short names get around them.
 */
export function resolvePath(root: string, input: string, use: 'read' | 'write'): Resolved {
  if (input.includes('\0')) throw new ToolError('The path contains an invalid character.');
  if (path.isAbsolute(input) || /^[a-zA-Z]:/.test(input) || input.startsWith('\\'))
    throw new ToolError(`Use a path relative to the project folder, not "${input}".`);
  if (process.platform === 'win32' && input.split(/[\\/]/).some(s => s.includes(':') || (/[. ]$/.test(s) && s !== '.' && s !== '..')))
    throw new ToolError('Windows does not allow that file name.');
  const wanted = path.resolve(root, input);
  if (!isInside(root, wanted)) throw new ToolError(`"${input}" is outside the project folder.`);

  // Resolve the deepest existing ancestor; anything below it does not exist yet.
  let existing = wanted;
  const missing: string[] = [];
  let real: string;
  for (;;) {
    try { real = fs.realpathSync.native(existing); break; } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') throw new ToolError(`Cannot open "${input}" (${code}).`);
      // A dangling link would be followed on write, so it is not the same as a missing file.
      if (fs.lstatSync(existing, { throwIfNoEntry: false })) throw new ToolError(`"${input}" goes through a broken link.`);
      missing.unshift(path.basename(existing));
      existing = path.dirname(existing);
    }
  }
  const abs = path.join(real, ...missing);
  if (!isInside(root, abs)) throw new ToolError(`"${input}" links to somewhere outside the project folder.`);
  const rel = path.relative(root, abs).split(path.sep).join('/') || '.';
  if (isSecret(rel)) throw new ToolError(`"${rel}" is blocked because it may hold secrets. The user can open it themselves.`);
  if (use === 'write' && isAutorun(rel))
    throw new ToolError(`"${rel}" cannot be changed because editors or tools may run it automatically. Ask the user to change it.`);
  return { abs, rel, exists: missing.length === 0 };
}

export const REDACTED = '[HIDDEN BY CODEBRIDGE]';
const KEY_PATTERNS: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\b(sk|rk)[-_](live|test|ant|proj|or)[-_][A-Za-z0-9_-]{16,}/g, /\bsk-[A-Za-z0-9]{32,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{30,}\b/g, /\bgithub_pat_[A-Za-z0-9_]{40,}\b/g, /\bglpat-[A-Za-z0-9_-]{20,}/g,
  /\b(AKIA|ASIA)[A-Z0-9]{16}\b/g, /\bAIza[A-Za-z0-9_-]{35}/g, /\bxox[abeoprs]-[A-Za-z0-9-]{10,}/g,
  /\bnpm_[A-Za-z0-9]{36}\b/g, /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
];
/** Hides well-known key formats while keeping the number of lines the same. */
export function redact(text: string): string {
  for (const r of KEY_PATTERNS) text = text.replace(r, m => REDACTED + '\n'.repeat(m.split('\n').length - 1));
  return text;
}

export function globToRegex(glob: string): RegExp {
  if ((glob.match(/\*/g)?.length ?? 0) > 8) throw new ToolError('That glob has too many wildcards.');
  let out = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (glob.startsWith('**/', i)) { out += '(?:.*/)?'; i += 2; }
    else if (glob.startsWith('**', i)) { out += '.*'; i += 1; }
    else if (c === '*') out += '[^/]*';
    else if (c === '?') out += '[^/]';
    else if (c === '{') {
      const end = glob.indexOf('}', i);
      if (end < 0) { out += '\\{'; continue; }
      out += `(?:${glob.slice(i + 1, end).split(',').map(s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`;
      i = end;
    } else out += c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${out}$`, 'i');
}
