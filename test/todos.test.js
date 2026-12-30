// To-dos: what atctl sends, what is kept, and what the agent hears back.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { Todos } = require('../src/main/todos');

function setup(t, o = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aseat-todos-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const recs = [{ id: 'a1', name: 'Builder', host: 'local' }, { id: 'v1', name: 'Remote', host: 'vps' }], told = [], ssh = [];
  const boards = [{ id: 'b1', name: 'One', ids: ['a1'] }, { id: 'b2', name: 'Two', ids: ['v1'] }];
  const vps = { of: () => ({ run: async (c) => { ssh.push(c); return { code: 0, stdout: o.stat || 'regular file|5\n' }; }, fetch: async (c, f) => { ssh.push(c); fs.writeFileSync(f, 'x'); } }) };
  const make = () => new Todos({ dir, sessions: { get: (id) => recs.find((r) => r.id === id) }, vps, boards: () => boards, tell: (sid, text) => { told.push([sid, text]); return !o.stopped; } });
  const pic = path.join(dir, 'shot one.png'); fs.writeFileSync(pic, 'png');
  return { dir, recs, boards, told, ssh, make, todos: make(), pic };
}

test('a to-do is on its session\'s board, with its own copy of the files, also after a restart', async (t) => {
  const s = setup(t);
  const { id } = await s.todos.ctl('a1', { op: 'add', title: 'Look\nat this', text: 'x', files: [s.pic], options: ['Yes', 'No'], urgent: true });
  fs.unlinkSync(s.pic);
  const [x] = s.make().list();
  assert.deepEqual([x.id, x.title, x.from, x.boardId, x.urgent, x.options, x.files[0].kind, x.files[0].name], [id, 'Look at this', 'Builder', 'b1', true, ['Yes', 'No'], 'image', 'shot one.png']);
  assert.equal(fs.readFileSync(new URL(x.files[0].url), 'utf8'), 'png');
  s.boards[1].ids.push(...s.boards[0].ids.splice(0)); // moved to another board
  assert.equal(s.todos.list()[0].boardId, 'b2');
  s.recs.shift(); // closed: the board it was on
  assert.deepEqual([s.todos.list()[0].boardId, s.todos.list()[0].from, s.todos.list()[0].open], ['b1', 'Builder', false]);
});
test('answers reach the agent; a dismissed notice does not', async (t) => {
  const s = setup(t);
  const a = await s.todos.add('a1', { title: 'Pick' }), b = await s.todos.add('a1', { title: 'FYI', notice: true }), own = await s.todos.add(null, { title: 'mine', boardId: 'b2' });
  assert.deepEqual(s.todos.answer(a.id, { note: 'which one?' }), { told: true });
  assert.equal(a.done, null);
  s.todos.answer(a.id, { option: 'Blue', note: 'dark', done: true });
  assert.deepEqual(s.todos.answer(b.id, { done: true }), { told: null });
  assert.deepEqual(s.todos.answer(own.id, { done: true }), { told: null });
  assert.deepEqual(s.told, [['a1', `[ASEAT to-do ${a.id} "Pick": the user replied] which one?`], ['a1', `[ASEAT to-do ${a.id} "Pick": the user chose "Blue"] dark`]]);
  const { items } = await s.todos.ctl('a1', { op: 'list' });
  assert.deepEqual(items.map((i) => [i.title, !!i.done, i.answers.length]), [['FYI', true, 0], ['Pick', true, 2]]);
  assert.equal(setup(t, { stopped: true }).todos.items.length, 0);
});
test('an agent only takes back its own; reopening from the history keeps them', async (t) => {
  const s = setup(t), a = await s.todos.add('a1', { title: 'x' });
  assert.equal((await s.todos.ctl('v1', { op: 'done', id: a.id })).ok, false);
  s.todos.adopt('a1', 'v1');
  assert.equal((await s.todos.ctl('v1', { op: 'done', id: a.id })).ok, true);
  assert.equal(a.done.by, 'agent');
});
test('files: missing ones, folders and sandboxed ones are refused and leave nothing behind; VPS ones come over ssh', async (t) => {
  const s = setup(t);
  await assert.rejects(s.todos.add('a1', { title: 'x', files: [s.pic, path.join(s.dir, 'nope.png')] }), /can't read/);
  await assert.rejects(s.todos.add('a1', { title: 'x', files: [s.dir] }), /can't read/);
  await assert.rejects(s.todos.add('a1', { title: 'x', files: [s.pic], sandbox: true }), /sandbox/);
  assert.equal(s.todos.items.length, 0);
  assert.deepEqual(fs.existsSync(s.todos.dir) ? fs.readdirSync(s.todos.dir) : [], []);
  const v = await s.todos.add('v1', { title: 'x', files: ["/root/it's.exe"] });
  assert.match(s.ssh[1], /^cat -- '\/root\/it'\\''s\.exe'$/);
  assert.equal(s.todos.fileOf(v.id, 0).open, false);
  await assert.rejects(setup(t, { stat: 'directory|5\n' }).todos.add('v1', { title: 'x', files: ['/root'] }), /can't read/);
});
test('atctl todo: pictures in the text become attachments', { skip: process.platform !== 'win32' }, async (t) => {
  const s = setup(t), pipe = `\\\\.\\pipe\\aseat-todo-test-${process.pid}`, got = [];
  const server = net.createServer((c) => { let b = ''; c.on('error', () => {}); c.on('data', (d) => { b += d; if (b.includes('\n')) { got.push(JSON.parse(b)); c.write('{"ok":true,"id":"abc12","board":"One"}\n'); } }); }).listen(pipe);
  t.after(() => server.close());
  fs.writeFileSync(path.join(s.dir, 'steps.md'), '1. Do\n![the shot](shot one.png)\n![web](https://x.y/z.png)\n```\n![no](code.png)\n```\n');
  const run = (...args) => new Promise((res) => { const p = spawn(process.execPath, [path.join(__dirname, '..', 'bin', 'atctl'), 'todo', ...args], { cwd: os.tmpdir(), env: { ...process.env, AT_PIPE: pipe, AT_SESSION_ID: 'a1', AT_REMOTE: '' } }); let out = ''; for (const x of [p.stdout, p.stderr]) x.on('data', (d) => (out += d)); p.on('close', (code) => res({ code, out })); });
  const [ok, bad, none] = await Promise.all([run('Check it', '--file', path.join(s.dir, 'steps.md'), '--attach', s.pic, '-o', 'Yes', '-o', 'No', '--urgent'), run('x', '--attach', 'missing.png'), run('--urgent')]);
  assert.equal(ok.code, 0, ok.out); assert.match(ok.out, /posted to-do abc12 on the board "One"/);
  assert.deepEqual(got.map((m) => [m.sid, m.event, m.payload]), [['a1', 'ctl-todo', { op: 'add', files: [s.pic], options: ['Yes', 'No'], urgent: true, title: 'Check it', text: '1. Do\n![the shot](att:0)\n[web](https://x.y/z.png)\n```\n![no](code.png)\n```\n' }]]);
  assert.equal(bad.code, 1); assert.match(bad.out, /can't read/); assert.equal(none.code, 1);
});
