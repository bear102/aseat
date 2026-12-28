// Removing a session's worktree must never delete what its links point to. Only made-up folders in the temp folder.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawn } = require('child_process');
const { removeWorktree } = require('../src/main/worktree');
const { run } = require('../src/main/util');

const git = (dir, ...a) => execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8', stdio: 'pipe' });
function setup(t) {
  const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'aseat-wt-')));
  const main = path.join(tmp, 'repo'), shared = path.join(tmp, 'shared'), wt = path.join(main, '.worktrees', 'w');
  t.after(() => fs.promises.rm(tmp, { recursive: true, force: true, maxRetries: 5 }));
  fs.mkdirSync(path.join(shared, 'pkg'), { recursive: true });
  fs.writeFileSync(path.join(shared, 'pkg', 'index.js'), 'x'); fs.writeFileSync(path.join(shared, 'top.js'), 'x');
  fs.mkdirSync(main); git(main, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(main, '.gitignore'), 'node_modules\n.worktrees\n'); fs.writeFileSync(path.join(main, 'a.txt'), 'a');
  git(main, 'add', '.'); git(main, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'x');
  git(main, 'worktree', 'add', '-q', wt, '-b', 'w');
  const link = (...p) => { const l = path.join(wt, ...p); fs.mkdirSync(path.dirname(l), { recursive: true }); fs.symlinkSync(shared, l, 'junction'); return l; };
  const intact = () => assert.deepEqual([fs.readdirSync(shared).sort(), fs.readdirSync(path.join(shared, 'pkg'))], [['pkg', 'top.js'], ['index.js']]);
  return { tmp, main, shared, wt, link, intact };
}

test('links are taken out first, deep ones too, and their target keeps its content', async (t) => {
  const s = setup(t);
  const links = [s.link('node_modules'), s.link('packages', 'app', 'node_modules'), s.link('node_modules.real', 'node_modules', 'x')];
  // the last one's parent isn't ignored by name, but everything in it is
  const r = await removeWorktree(s.wt);
  s.intact();
  assert.equal(r.ok, true, r.error); assert.deepEqual(r.links.sort(), links.sort());
  assert.ok(!fs.existsSync(s.wt)); assert.ok(!git(s.main, 'worktree', 'list').includes('.worktrees'));
});

test('a link that points nowhere, and a worktree without links', async (t) => {
  const a = setup(t), b = setup(t);
  fs.symlinkSync(path.join(a.tmp, 'missing'), path.join(a.wt, 'node_modules'), 'junction');
  for (const s of [a, b]) { const r = await removeWorktree(s.wt); assert.equal(r.ok, true, r.error); assert.ok(!fs.existsSync(s.wt)); }
});

test('a link that cannot be removed: the worktree stays', async (t) => {
  const s = setup(t), l = s.link('node_modules'), calls = [];
  const r = await removeWorktree(s.wt, { unlink: async () => { throw new Error('EPERM'); }, git: (a) => { calls.push(a.join(' ')); return run('git', a); } });
  s.intact();
  assert.equal(r.ok, false); assert.ok(r.error.includes(l) && r.error.includes('EPERM'), r.error);
  assert.ok(!calls.some((c) => c.includes('worktree remove'))); assert.ok(fs.existsSync(path.join(s.wt, 'a.txt')) && fs.existsSync(l));
});

test('changed or locked worktrees are refused before a link is touched', async (t) => {
  const a = setup(t), b = setup(t), la = a.link('node_modules'), lb = b.link('node_modules');
  fs.writeFileSync(path.join(a.wt, 'a.txt'), 'changed'); git(b.main, 'worktree', 'lock', b.wt);
  const ra = await removeWorktree(a.wt), rb = await removeWorktree(b.wt);
  assert.match(ra.error, /uncommitted/); assert.match(rb.error, /locked/);
  for (const l of [la, lb]) assert.ok(fs.lstatSync(l).isSymbolicLink());
  a.intact(); b.intact();
});

test('the main folder and a folder inside a worktree are refused', async (t) => {
  const s = setup(t), sub = path.join(s.wt, 'sub'); fs.mkdirSync(sub);
  assert.match((await removeWorktree(s.main)).error, /does not list it/);
  assert.match((await removeWorktree(sub)).error, /not the top/);
  assert.ok(fs.existsSync(path.join(s.main, 'a.txt')) && fs.existsSync(path.join(s.wt, 'a.txt')));
});

test('a failed or incomplete removal is reported', async (t) => {
  const a = setup(t), b = setup(t);
  const but = (over) => (args) => (args.includes('remove') ? over(args) : run('git', args));
  const r1 = await removeWorktree(a.wt, { git: but(async () => ({ code: 255, stdout: '', stderr: 'fatal: failed to delete' })) });
  assert.equal(r1.ok, false); assert.match(r1.error, /failed to delete/);
  const r2 = await removeWorktree(b.wt, { git: but(async () => { fs.rmSync(path.join(b.wt, '.git')); return { code: 0, stdout: '', stderr: '' }; }) });
  assert.equal(r2.ok, false); assert.match(r2.error, /partly deleted/);
});

test('a program still using the folder: the failure is reported', { skip: process.platform !== 'win32' }, async (t) => {
  const s = setup(t), l = s.link('node_modules');
  const p = spawn(process.execPath, ['-e', 'console.log(1);setInterval(()=>{},1e3)'], { cwd: s.wt, stdio: ['ignore', 'pipe', 'ignore'] });
  await new Promise((r) => p.stdout.once('data', r));
  const r = await removeWorktree(s.wt);
  p.kill(); await new Promise((r2) => p.once('close', r2));
  s.intact(); assert.equal(r.ok, false); assert.ok(r.error.includes(s.wt)); assert.ok(!fs.existsSync(l));
});
