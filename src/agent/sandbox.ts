import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { stateDir, type Check, type Project } from './config.js';
import { ToolError } from './errors.js';
import { isInside, isSecret } from './guard.js';

export type SandboxKind = 'bubblewrap' | 'docker';
const works = (cmd: string, args: string[]) => {
  try { execFileSync(cmd, args, { stdio: 'ignore', timeout: 10_000, windowsHide: true }); return true; } catch { return false; }
};
/** Returns the sandbox that will be used for a check, or undefined. There is no unsandboxed fallback. */
export function findSandbox(check?: Pick<Check, 'image'>): SandboxKind | undefined {
  if (!check?.image && process.platform === 'linux' && works('bwrap', ['--unshare-all', '--ro-bind', '/', '/', 'true'])) return 'bubblewrap';
  if (check?.image && works('docker', ['version'])) return 'docker';
  return undefined;
}

function secretsIn(root: string): { rel: string; dir: boolean }[] {
  const found: { rel: string; dir: boolean }[] = [];
  const walk = (rel: string) => {
    for (const e of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
      const child = path.join(rel, e.name);
      // A link's target is either outside the sandbox or masked under its own name.
      if (e.isSymbolicLink()) continue;
      if (isSecret(child)) found.push({ rel: child, dir: e.isDirectory() });
      else if (e.isDirectory() && e.name !== 'node_modules') walk(child);
    }
  };
  walk('');
  return found;
}

function writableDirs(p: Project, check: Check): string[] {
  return check.writable.map(w => {
    const abs = path.resolve(p.path, w);
    if (abs === p.path || !isInside(p.path, abs) || isSecret(path.relative(p.path, abs))) throw new ToolError(`The writable folder "${w}" is not allowed. It must be a folder inside the project.`);
    fs.mkdirSync(abs, { recursive: true });
    if (fs.realpathSync.native(abs) !== abs) throw new ToolError(`The writable folder "${w}" is a link, which is not allowed.`);
    return abs;
  });
}

const TOOLCHAINS = ['.nvm', '.volta', '.asdf', '.fnm', '.local/share/fnm', '.local/share/mise', '.pyenv', '.rustup', '.cargo/bin', '.bun/bin', '.deno/bin', '.sdkman/candidates', 'go/bin'];
const ETC = ['alternatives', 'ssl', 'ca-certificates', 'pki', 'passwd', 'group', 'hosts', 'nsswitch.conf', 'ld.so.cache', 'ld.so.conf', 'ld.so.conf.d', 'localtime', 'mime.types'];

function bubblewrap(p: Project, check: Check): string[] {
  const a = ['--unshare-all', '--die-with-parent', '--new-session', '--cap-drop', 'ALL', '--clearenv'];
  const ro = (f: string) => a.push('--ro-bind-try', f, f);
  for (const d of ['/usr', '/bin', '/sbin', '/lib', '/lib64', '/lib32', '/opt', '/nix/store', '/home/linuxbrew/.linuxbrew']) ro(d);
  for (const e of ETC) ro(`/etc/${e}`);
  for (const e of fs.readdirSync('/etc')) if (/^(java|python)/.test(e)) ro(`/etc/${e}`);
  a.push('--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp');
  for (const t of TOOLCHAINS) ro(path.join(os.homedir(), t));
  a.push('--ro-bind', p.path, p.path);
  for (const w of writableDirs(p, check)) a.push('--bind', w, w);
  for (const s of secretsIn(p.path)) {
    const f = path.join(p.path, s.rel);
    if (s.dir) a.push('--tmpfs', f); else a.push('--ro-bind', '/dev/null', f);
  }
  a.push('--dir', '/tmp/home', '--setenv', 'HOME', '/tmp/home', '--setenv', 'PATH', process.env.PATH ?? '/usr/bin:/bin',
    '--setenv', 'CI', '1', '--setenv', 'LANG', 'C.UTF-8', '--chdir', p.path, '--', ...check.command);
  return a;
}

function docker(p: Project, check: Check, name: string): string[] {
  const empty = path.join(stateDir(), 'empty');
  fs.writeFileSync(empty, '');
  const bind = (src: string, target: string, ro: boolean) => {
    if (/[,"]/.test(src)) throw new ToolError('Docker checks do not support commas or quotes in folder names.');
    return ['--mount', `type=bind,source=${src},target=${target}${ro ? ',readonly' : ''}`];
  };
  const inside = (abs: string) => `/work/${path.relative(p.path, abs).split(path.sep).join('/')}`;
  const a = ['run', '--rm', '--name', name, '--pull', 'never', '--network', 'none', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
    '--pids-limit', '1024', '--memory', '4g', '--tmpfs', '/tmp', '-e', 'HOME=/tmp', '-e', 'CI=1', '-w', '/work', ...bind(p.path, '/work', true)];
  if (process.getuid) a.push('--user', `${process.getuid()}:${process.getgid!()}`);
  for (const w of writableDirs(p, check)) a.push(...bind(w, inside(w), false));
  for (const s of secretsIn(p.path)) {
    const f = path.join(p.path, s.rel);
    if (s.dir) a.push('--tmpfs', inside(f)); else a.push(...bind(empty, inside(f), true));
  }
  return [...a, check.image!, ...check.command];
}

const KEEP = 15_000;
export interface CheckResult { code: number | null; timedOut: boolean; seconds: number; output: string }

export function runCheck(p: Project, check: Check, budgetMs: number): Promise<CheckResult> {
  const kind = findSandbox(check);
  if (!kind) throw new ToolError(check.image
    ? 'Docker is not running on the user\'s computer, so this check cannot run. Ask the user to start it.'
    : 'No sandbox is available, so checks are turned off. On Linux or WSL the user can install "bubblewrap". On Windows or macOS they can add the check with --image to use Docker.');
  const name = `codebridge-${crypto.randomBytes(6).toString('hex')}`;
  const [cmd, args] = kind === 'docker' ? ['docker', docker(p, check, name)] as const : ['bwrap', bubblewrap(p, check)] as const;
  const started = performance.now();
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    // Keep the start and the end: errors are usually at one of them.
    let head = '', tail = '', dropped = 0, timedOut = false;
    const take = (chunk: string) => {
      const room = KEEP - head.length;
      if (room > 0) { head += chunk.slice(0, room); chunk = chunk.slice(room); }
      tail += chunk;
      if (tail.length > KEEP) { dropped += tail.length - KEEP; tail = tail.slice(-KEEP); }
    };
    child.stdout.setEncoding('utf8').on('data', take);
    child.stderr.setEncoding('utf8').on('data', take);
    const timer = setTimeout(() => {
      timedOut = true;
      if (kind === 'docker') spawn('docker', ['kill', name], { stdio: 'ignore', windowsHide: true }).on('error', () => {});
      child.kill('SIGKILL');
    }, Math.min(check.timeoutSec * 1000, budgetMs));
    child.on('error', e => { clearTimeout(timer); reject(e); });
    child.on('close', code => {
      clearTimeout(timer);
      resolve({ code, timedOut, seconds: (performance.now() - started) / 1000, output: head + (dropped ? `\n[… ${dropped} characters left out …]\n` : '') + tail });
    });
  });
}
