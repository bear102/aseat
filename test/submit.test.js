// Messages typed into a session (atctl send, Broadcast, team): Enter arrives, and never answers a permission prompt.
const { test } = require('node:test');
const assert = require('node:assert');
const { SessionManager } = require('../src/main/sessions');
const { RingBuffer } = require('../src/main/ringbuffer');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// A fake terminal: `swallow` = how many Enters the agent ignores before it takes the message.
function fake({ agent = 'claude', status = 'working', swallow = 0, silent = false } = {}) {
  const m = Object.create(SessionManager.prototype), rt = { status, lastOutput: 0 }, log = [];
  Object.assign(m, { get: () => ({ id: 'x', agent, host: 'local', cwd: '.' }), _runtime: () => rt,
    _setStatus: (_id, s) => { rt.status = s; }, update() {}, _changed() {} });
  rt.proc = { write: (d) => {
    log.push({ d, asking: rt.status === 'needs' });
    if (d === '\r' && enters(log) > swallow && !silent) setTimeout(() => m.onHook('x', 'UserPromptSubmit', { prompt: 'hello' }), 200);
  } };
  return { m, rt, log, hook: (e, p = {}) => m.onHook('x', e, p) };
}
const enters = (log) => log.filter((x) => x.d === '\r').length;
const typed = (log) => log.filter((x) => x.d !== '\r').map((x) => x.d);
const safe = (log) => assert.ok(!log.some((x) => x.asking), 'something was typed into a permission prompt');

// A fake Codex with a screen. It shows what it reads only after `slow` ms, and an Enter that arrives before
// that becomes part of the paste. swallow: Enters that only add a new line. approve(): opens an approval.
function fakeCodex({ status = 'idle', slow = 0, swallow = 0 } = {}) {
  const f = fake({ agent: 'codex', status, silent: true }), sent = [];
  let pending = '', shown = '', asking = false, timer = null;
  Object.assign(f.rt, { buf: new RingBuffer(), cols: 60, rows: 20 });
  const draw = () => {
    const box = shown.length > 1000 ? `[Pasted Content ${shown.length} chars]` : shown || 'Ask Codex to do anything';
    const line = '─'.repeat(60);
    f.rt.buf.push('\x1b[2J\x1b[H› an earlier message\r\n\r\n• Working (3s • esc to interrupt)\r\n' +
      (asking ? 'Run this command?\r\n› 1. Yes, proceed\r\n  2. No' : `${line}\r\n› ${box.replace(/\n/g, '\r\n')}\r\n${line}\r\n  GPT · folder`));
    f.rt.lastOutput = Date.now();
  };
  f.rt.proc = { write: (d) => {
    f.log.push({ d, asking });
    if (d !== '\r' || timer) {
      pending += d.replace('\r', '\n');
      timer ||= setTimeout(() => { timer = null; shown += pending; pending = ''; draw(); }, slow);
    } else if (swallow-- > 0) { shown += '\n'; draw(); } else if (shown) { sent.push(shown); shown = ''; draw(); }
  } };
  draw();
  return { ...f, sent, approve: (on) => { asking = on; draw(); } };
}
const LONG = 'review this '.repeat(130) + 'and reply';

test('typing into sessions', { concurrency: true }, async (t) => {
  const it = (name, fn) => t.test(name, fn);
  await Promise.all([
    it('one Enter when it works', async () => {
      const f = fake(); f.m.typeAndSubmit('x', 'hello'); await wait(7000);
      assert.equal(enters(f.log), 1);
    }),
    it('Enter is repeated when a busy or idle Claude swallows it', async () => {
      const a = fake({ swallow: 1 }), b = fake({ status: 'done', swallow: 1 });
      a.m.typeAndSubmit('x', 'hello'); b.m.typeAndSubmit('x', 'hello'); await wait(8000);
      assert.equal(enters(a.log), 2); assert.equal(enters(b.log), 2);
    }),
    it('a background-task notice does not count as the message', async () => {
      const f = fake({ swallow: 1 }); f.m.typeAndSubmit('x', 'hello');
      await wait(600); f.hook('UserPromptSubmit', { prompt: '<task-notification> x' }); await wait(8000);
      assert.equal(enters(f.log), 2);
    }),
    it('a busy Codex and shells get one Enter', async () => {
      const a = fake({ agent: 'codex', silent: true }), b = fake({ agent: 'powershell', status: 'idle', silent: true });
      a.m.typeAndSubmit('x', 'hello'); b.m.typeAndSubmit('x', 'dir'); await wait(8000);
      assert.equal(enters(a.log), 1); assert.equal(enters(b.log), 1);
    }),
    it('messages wait for an open permission prompt, then arrive together', async () => {
      const f = fake({ status: 'needs' }); f.m.typeAndSubmit('x', 'one'); f.m.typeAndSubmit('x', 'two', false);
      await wait(3000); assert.deepEqual(f.log, []);
      f.hook('PostToolUse', { tool_name: 'Bash' }); await wait(4000);
      assert.deepEqual(typed(f.log), ['one two']); assert.equal(enters(f.log), 1); safe(f.log);
    }),
    it('nothing is typed right after PreToolUse, when a prompt may be about to show', async () => {
      const f = fake(); f.hook('PreToolUse', { tool_name: 'Bash' }); f.m.typeAndSubmit('x', 'hello');
      await wait(500); f.hook('PermissionRequest', { tool_name: 'Bash' }); await wait(3000);
      assert.deepEqual(f.log, []);
    }),
    it('the first and repeated Enter wait for a prompt that opens after typing', async () => {
      const a = fake(), b = fake({ swallow: 1 });
      a.m.typeAndSubmit('x', 'hello'); a.hook('PermissionRequest', { tool_name: 'Bash' });
      b.m.typeAndSubmit('x', 'hello'); await wait(1500); b.hook('PermissionRequest', { tool_name: 'Bash' });
      await wait(4000); assert.equal(enters(a.log), 0); assert.equal(enters(b.log), 1);
      a.hook('PostToolUse'); b.hook('PostToolUse'); await wait(3500);
      assert.equal(enters(a.log), 1); assert.equal(enters(b.log), 2); safe(a.log); safe(b.log);
    }),
    it('a held message is dropped when the session is restarted', async () => {
      const f = fake({ status: 'needs' }); f.m.typeAndSubmit('x', 'hello');
      f.rt.proc = { write: (d) => f.log.push({ d }) }; f.rt.status = 'idle'; await wait(1500);
      assert.deepEqual(f.log, []);
    }),
    it('Codex: Enter waits until a slowly read message is in the prompt box', async () => {
      const f = fakeCodex({ slow: 6500 }); f.m.typeAndSubmit('x', LONG); await wait(6000);
      assert.equal(enters(f.log), 0); await wait(4500);
      assert.deepEqual(f.sent, [LONG]); assert.equal(enters(f.log), 1);
    }),
    it('Codex: a busy one gets Enter again if the first only added a line', async () => {
      const f = fakeCodex({ status: 'working', swallow: 1 }); f.m.typeAndSubmit('x', 'please stop the review'); await wait(7000);
      assert.equal(f.sent.length, 1); assert.equal(enters(f.log), 2);
    }),
    it('Codex: no Enter while an approval is on the screen, even before its hook arrives', async () => {
      const f = fakeCodex({ status: 'working', slow: 300 }); f.m.typeAndSubmit('x', 'hello there');
      await wait(100); f.approve(true); await wait(4000);
      assert.equal(enters(f.log), 0); f.approve(false); await wait(2500);
      assert.deepEqual(f.sent, ['hello there']); safe(f.log);
    }),
  ]);
});
