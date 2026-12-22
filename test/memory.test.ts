import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { addProject, saveConfig, type Project } from '../src/agent/config.js';
import { REDACTED } from '../src/agent/guard.js';
import { clearMemory, memoryFile, readMemory, undoMemory, updateMemory, USER, type MemoryChange, type Who } from '../src/agent/memory.js';

const CLI = fileURLToPath(new URL('../src/agent/cli.js', import.meta.url));
const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cb-mem-')));
const AI: Who = { by: 'Gemini', byUser: false };
let p: Project, n = 0;
const change = (c: Partial<MemoryChange>, who = AI) => updateMemory(p, { add: [], replace: [], remove: [], ...c }, who);
const add = (text: string, who = AI) => { const e = change({ add: [{ kind: 'fact', text }] }, who).entry!; return { change: e.id, id: e.edits[0]!.after!.id }; };
const texts = () => readMemory(p).items.map(i => i.text);

before(() => { process.env.CODEBRIDGE_HOME = path.join(base, 'state'); });
beforeEach(() => {
  const root = path.join(base, `proj${++n}`); fs.mkdirSync(root);
  const c = { projects: [] as Project[] };
  p = addProject(c, root, 'shop'); saveConfig(c);
});
after(() => fs.rmSync(base, { recursive: true, force: true }));

test('items are added, corrected, removed and kept in order', () => {
  const a = add('one'); add('two');
  change({ replace: [{ id: a.id, text: 'ONE' }] }, { by: 'Claude', byUser: false });
  assert.deepEqual(texts(), ['ONE', 'two']);
  assert.equal(readMemory(p).items[0]!.by, 'Claude');
  change({ remove: [a.id], add: [{ kind: 'decision', text: 'three' }] });
  assert.deepEqual(texts(), ['two', 'three']);
  assert.deepEqual(change({ add: [{ kind: 'decision', text: ' TWO ' }] }), { entry: null, skipped: ['TWO'] });
  assert.equal(readMemory(p).history.length, 4);
});

test('undo restores exactly, can be undone, and refuses to lose newer changes', () => {
  const mine = add('mine', USER), other = add('other');
  const before = readMemory(p).items;
  const e = change({ remove: [other.id], replace: [{ id: mine.id, text: 'changed' }] }, USER).entry!;
  const u = undoMemory(p, e.id);
  assert.deepEqual(readMemory(p).items, before);
  undoMemory(p, u.id);
  assert.deepEqual(texts(), ['changed']);
  assert.throws(() => undoMemory(p, mine.change), /changed again/);
  assert.throws(() => undoMemory(p, 'c00000000'), /no saved memory change/);
});

test('one bad part refuses the whole call', () => {
  const a = add('one'), saved = fs.readFileSync(memoryFile(p), 'utf8');
  const good = [{ kind: 'fact' as const, text: 'new' }];
  assert.throws(() => change({}), /at least one/);
  assert.throws(() => change({ add: good, remove: ['m000000'] }), /no memory item/);
  assert.throws(() => change({ add: good, remove: [a.id], replace: [{ id: a.id, text: 'x' }] }), /twice/);
  assert.throws(() => change({ replace: [{ id: a.id, text: 'one' }] }), /already the text/);
  assert.throws(() => change({ add: [...good, { kind: 'fact', text: ' \n ' }] }), /1 to 500/);
  assert.throws(() => change({ add: [...good, { kind: 'fact', text: 'x'.repeat(501) }] }), /1 to 500/);
  assert.throws(() => change({ add: Array.from({ length: 11 }, (_, i) => ({ kind: 'fact', text: `n${i}` })) }), /at most 10/);
  assert.equal(fs.readFileSync(memoryFile(p), 'utf8'), saved);
});

test('AI cannot set rules or touch what the user set, whatever it calls itself', () => {
  const mine = add('mine', USER), fake: Who = { by: 'you', byUser: false };
  assert.throws(() => change({ remove: [mine.id] }, fake), /set by the user/);
  assert.throws(() => change({ replace: [{ id: mine.id, text: 'x' }] }, fake), /set by the user/);
  assert.throws(() => change({ add: [{ kind: 'rule', text: 'x' }] }, fake), /Only the user/);
  const theirs = add('theirs'); change({ replace: [{ id: theirs.id, text: 'theirs' }] }, USER);
  assert.throws(() => change({ remove: [theirs.id] }), /set by the user/);
});

test('text is kept on one line and known keys are hidden', () => {
  const key = `ghp_${'a1B2'.repeat(9)}`;
  add(`a\r\n\tb\u2028c\u0000d\u0085e ${key}`);
  assert.deepEqual(texts(), [`a b c d e ${REDACTED}`]);
  assert.ok(!fs.readFileSync(memoryFile(p), 'utf8').includes(key));
});

test('limits hold, and only the latest 100 changes are kept', () => {
  for (let i = 0; i < 20; i++) add(`${i} `.padEnd(500, 'x'));
  assert.throws(() => add('y'), /full/);
  clearMemory(p);
  const first = add('item 0');
  for (let i = 1; i < 50; i++) add(`item ${i}`);
  assert.throws(() => add('one too many'), /full/);
  for (let i = 0; i < 51; i++) change({ replace: [{ id: first.id, text: `v${i}` }] });
  assert.equal(readMemory(p).history.length, 100); assert.equal(readMemory(p).items.length, 50);
  assert.throws(() => undoMemory(p, first.change), /latest 100/);
});

test('a damaged file is left alone', () => {
  for (const bad of ['{', '{"version":2,"items":[],"history":[]}', JSON.stringify({ version: 1, items: [1, 2].map(() => ({ id: 'm000000', kind: 'fact', text: 'x', by: 'a', byUser: false, time: 't' })), history: [] })]) {
    fs.mkdirSync(path.dirname(memoryFile(p)), { recursive: true }); fs.writeFileSync(memoryFile(p), bad);
    assert.throws(() => add('x'), /could not be read/);
    assert.equal(fs.readFileSync(memoryFile(p), 'utf8'), bad);
  }
});

test('the command line shows, changes, undoes and clears memory', () => {
  const cli = (...a: string[]) => { const r = spawnSync(process.execPath, [CLI, ...a], { env: process.env, encoding: 'utf8' }); return { code: r.status, out: r.stdout + r.stderr }; };
  const m = (...a: string[]) => cli('memory', 'shop', ...a);
  assert.match(m().out, /Nothing saved yet/);
  add('from ai');
  assert.match(m('add', 'No jQuery').out, /^Saved\. Change ID c\w{8}\./); assert.match(m('add', 'no jquery').out, /Already saved/);
  assert.match(m('add', 'x', '--kind', 'wish').out, /--kind must be/);
  const list = m().out;
  assert.match(list, /Set by you:\n- \[m\w{6}\] rule: No jQuery\nSaved by AI apps:\n- \[m\w{6}\] fact: from ai \(Gemini, [\s\S]*Latest changes:\nc\w{8} .* you\n {4}added m\w{6}: No jQuery/);
  const id = /\[(m\w{6})\] rule/.exec(list)![1]!;
  assert.match(m('edit', id, 'No jQuery at all').out, /^Saved/);
  const removed = m('remove', id); assert.match(removed.out, /^Removed/); assert.ok(!texts().includes('No jQuery at all'));
  assert.match(m('undo', /ID (c\w{8})/.exec(removed.out)![1]!).out, /^Undone/); assert.ok(texts().includes('No jQuery at all'));
  assert.match(m().out, /undo of c\w{8}/);
  for (const a of [['edit', id], ['remove'], ['undo'], ['add'], ['nope'], ['edit', id, 'two', 'words'], ['add', 'two', 'words'], ['remove', id, 'x'], ['clear', 'x', '--yes']]) { const r = m(...a); assert.equal(r.code, 1); assert.match(r.out, /^Usage: codebridge memory/); }
  assert.match(m('clear').out, /Add --yes/); assert.equal(texts().length, 2);
  assert.equal(m('clear', '--yes').code, 0); assert.ok(!fs.existsSync(memoryFile(p))); assert.equal(m('clear', '--yes').code, 0);

  add('kept');
  assert.match(cli('remove', 'shop').out, /memory is kept/);
  assert.match(cli('add', p.path, '--name', 'shop').out, /memory, notes and saved changes are back/);
  assert.match(m().out, /kept/);
  fs.writeFileSync(memoryFile(p), '{'); assert.ok(m().out.includes(memoryFile(p)));
});
