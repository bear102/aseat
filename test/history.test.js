// Closed sessions: what is kept, the resume command, and opening one again.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { History } = require('../src/main/history');
const { SessionManager } = require('../src/main/sessions');

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aseat-history-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const log = path.join(dir, 'conv.jsonl');
  fs.writeFileSync(log, '{}');
  const store = { data: { sessions: [], settings: {} }, save() {} };
  const vps = { configs: () => [{ id: 'vps' }], of: () => ({ run: async () => ({ code: 0, stdout: vps.answer }) }), answer: 'yes\n' };
  const sessions = new SessionManager({ store, vps, hooks: { cleanup() {} } });
  sessions.start = (id, cols, rows, opts) => { sessions.started = { id, ...opts }; };
  const work = path.join(dir, 'home');
  const profiles = { get: (d) => (d === work ? { dir: d, isDefault: false } : null) };
  const make = () => { const h = new History({ dir, sessions, vps, profiles }); return h; };
  const history = make();
  sessions.on('closed', (rec, task) => history.add(rec, task));
  const rec = (o = {}) => { const r = { id: 'a1', name: 'fix login', agent: 'claude', host: 'local', cwd: dir, agentSessionId: 'conv-1', transcriptPath: log, ...o }; store.data.sessions.push(r); return r; };
  return { dir, log, work, vps, sessions, history, make, rec };
}

test('closing a session lists it with its name and resume command, also after a restart', async (t) => {
  const s = setup(t);
  s.rec({ profileDir: s.work });
  s.sessions._runtime('a1').task = 'fix the login page';
  await s.sessions.remove('a1');
  const [e] = s.make().list();
  assert.equal(e.name, 'fix login');
  assert.equal(e.task, 'fix the login page');
  assert.equal(e.command.short, 'claude --resume conv-1');
  assert.equal(e.command.full, `cd '${s.dir}'; $env:CLAUDE_CONFIG_DIR='${s.work}'; claude --resume conv-1`);
});

test('reopening resumes the conversation with the same settings, and lists it once', async (t) => {
  const s = setup(t);
  s.rec({ permissionMode: 'plan', teamPrivate: true });
  await s.sessions.remove('a1');
  const again = s.sessions.create(await s.history.reopen(s.history.items[0]));
  assert.deepEqual(s.sessions.started, { id: again.id, resume: true });
  assert.notEqual(again.id, 'a1');
  for (const [k, v] of Object.entries({ name: 'fix login', agentSessionId: 'conv-1', transcriptPath: s.log, permissionMode: 'plan', teamPrivate: true })) assert.equal(again[k], v, k);
  assert.equal(s.history.list().length, 0); // open: not in the list
  await s.sessions.remove(again.id);
  assert.equal(s.history.list().length, 1);
});

test('no saved conversation: no command, opens fresh', async (t) => {
  const s = setup(t);
  s.rec({ transcriptPath: path.join(s.dir, 'missing.jsonl') });
  s.rec({ id: 'b2', name: 'PowerShell', agent: 'powershell', agentSessionId: null, transcriptPath: undefined });
  await s.sessions.remove('a1');
  await s.sessions.remove('b2');
  for (const e of s.history.items) {
    assert.equal(s.history.command(e), null);
    const o = await s.history.reopen(e);
    assert.equal(o.resume, false);
    assert.equal(o.agentSessionId, undefined);
  }
});

test('a removed worktree is resumed in its repo; other missing folders are reported', async (t) => {
  const s = setup(t);
  s.history.add(s.rec({ cwd: path.join(s.dir, '.claude', 'worktrees', 'x') }));
  assert.equal(s.history.folder(s.history.items[0]), s.dir);
  s.history.add(s.rec({ id: 'c3', agentSessionId: 'conv-3', cwd: path.join(s.dir, 'nope') }));
  await assert.rejects(s.history.reopen(s.history.items[0]), /no longer exists/);
});

test('VPS: bash command, and a conversation or server that is gone is reported', async (t) => {
  const s = setup(t);
  s.history.add(s.rec({ host: 'vps', vpsId: 'vps', cwd: "/root/it's", agent: 'codex' }));
  const [e] = s.history.items;
  assert.equal(s.history.command(e).full, `cd '/root/it'\\''s' && codex resume conv-1`);
  e.agent = 'claude';
  assert.equal((await s.history.reopen(e)).resume, true);
  s.vps.answer = 'no\n';
  await assert.rejects(s.history.reopen(e), /isn't on the VPS/);
  e.vpsId = 'other';
  await assert.rejects(s.history.reopen(e), /removed from Settings/);
});
