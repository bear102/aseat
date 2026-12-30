// Codex's sandbox can't write to the app's main pipe: atctl falls back to a second one that only passes on text.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const win = { skip: process.platform !== 'win32' };
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aseat-msg-'));
const dir = path.join(tmp, 'aseat');
fs.mkdirSync(dir);
process.env.AT_PIPE = `\\\\.\\pipe\\aseat-test-${process.pid}`;
const { Hooks } = require('../src/main/hooks');
const hooks = new Hooks(dir), seen = [];
hooks.isLocal = (id) => id === 'me';
for (const ev of ['ctl-send', 'ctl-reply', 'ctl-name', 'ctl-run', 'ctl-spawn', 'ctl-close', 'ctl-note', 'ctl-output', 'ctl-todo'])
  hooks.on(ev, (sid, p, reply) => { seen.push([ev, sid, p]); reply({ ok: true, to: p.to, status: 'idle', name: p.name }); });
hooks.on('ctl-github', (p, reply) => { seen.push(['ctl-github']); reply({ ok: true, password: 'secret' }); });
hooks.on('hook', (...a) => seen.push(['hook', ...a]));

const msg = () => JSON.parse(fs.readFileSync(path.join(dir, 'msg.json'), 'utf8'));
const ask = (o, pipe = msg().pipe) => new Promise((res, rej) => {
  const s = net.connect(pipe, () => s.write(JSON.stringify(o) + '\n')); let b = '';
  s.on('data', (d) => (b += d)); s.on('error', rej); s.on('close', () => res(JSON.parse(b)));
});
// atctl with a main pipe that refuses it, as in the sandbox
const pre = path.join(tmp, 'deny.js');
fs.writeFileSync(pre, `const net=require('net'),c=net.connect;net.connect=(p,...a)=>p===process.env.AT_PIPE?(()=>{const s=new net.Socket();setImmediate(()=>s.destroy(Object.assign(new Error('x'),{code:'EPERM'})));return s})():c(p,...a);`);
const atctl = (args, env = {}) => new Promise((res) => {
  const p = spawn(process.execPath, ['-r', pre, path.join(__dirname, '..', 'bin', 'atctl'), ...args], { env: { ...process.env, APPDATA: tmp, AT_SESSION_ID: 'me', AT_REMOTE: '', ...env } });
  let out = ''; for (const s of [p.stdout, p.stderr]) s.on('data', (d) => (out += d)); p.on('close', (code) => res({ code, out }));
});

test('messages from a sandbox', win, async (t) => {
  hooks.listen();
  for (let i = 0; i < 50 && !fs.existsSync(path.join(dir, 'msg.json')); i++) await new Promise((r) => setTimeout(r, 50));
  t.after(() => { hooks.server.close(); hooks.msgServer.close(); return fs.promises.rm(tmp, { recursive: true, force: true }); });
  const { key } = msg();

  await t.test('atctl send falls back to the message pipe', async () => {
    const r = await atctl(['send', 'Bob', 'hi there']);
    assert.equal(r.code, 0, r.out); assert.match(r.out, /sent to "Bob"/);
    assert.deepEqual(seen.splice(0), [['ctl-send', 'me', { to: 'Bob', text: 'hi there', sandbox: true }]]);
  });
  await t.test('nothing but text gets through, even with the key', async () => {
    for (const event of ['ctl-run', 'ctl-spawn', 'ctl-close', 'ctl-output', 'ctl-note', 'ctl-github', 'Stop'])
      assert.equal((await ask({ sid: 'me', event, key, payload: {} })).ok, false, event);
    assert.deepEqual(seen, []);
  });
  await t.test('a wrong key or an unknown session is refused', async () => {
    for (const o of [{ sid: 'me' }, { sid: 'me', key: 'x' }, { sid: 'other', key }]) assert.equal((await ask({ event: 'ctl-send', payload: {}, ...o })).ok, false);
    assert.deepEqual(seen, []);
  });
  await t.test('atctl says what is wrong', async () => {
    const [run, gone] = await Promise.all([atctl(['run', 'x', 'dir']), atctl(['send', 'Bob', 'x'], { APPDATA: path.join(tmp, 'none') })]);
    for (const r of [run, gone]) { assert.equal(r.code, 1); assert.match(r.out, /ASEAT is running, but this sandbox blocks/); }
  });
});
