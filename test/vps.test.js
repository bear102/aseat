// Several VPSes: old settings are carried over, and each session only ever talks to its own server.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { migrate } = require('../src/main/store');
const { VpsPool, bashPath, winPath } = require('../src/main/vps');
const { Hooks } = require('../src/main/hooks');
const { Spawner } = require('../src/main/spawn');
const { Shells } = require('../src/main/shells');
const { Paths } = require('../src/main/paths');
const { SessionManager } = require('../src/main/sessions');
const { Github } = require('../src/main/github');
const { vpsPrompt } = require('../src/main/vps-prompt');

const A = { id: 'vps', name: 'VPS', host: 'root@a', key: '', auth: 'key', passwordEnc: '', baseDir: '/root/projects' };
const B = { id: 'vb', name: 'Render box', host: 'me@b', key: 'C:\\k y', auth: 'key', passwordEnc: '', baseDir: '/home/me/p' };
// A pool whose servers record commands instead of running them.
function pool(list = [A, B], sessions = []) {
  const store = { data: { settings: { vpsList: structuredClone(list) }, sessions }, save() {} };
  const p = new VpsPool(store, {}), log = [];
  for (const v of p.all()) { v.state = 'ok'; v.run = async (cmd) => { log.push([v.id, cmd]); return v.answer?.(cmd) || { code: 0, stdout: '', stderr: '' }; }; v.startTail = () => {}; }
  return { p, store, log };
}

test('the one VPS from before becomes the first server and keeps its sessions', () => {
  const d = migrate({ settings: { vpsHost: 'root@1.2.3.4', vpsKey: 'C:\\k', vpsAuth: 'password', vpsPasswordEnc: 'xx', vpsBaseDir: '/srv' },
    githubVpsClean: true, sessions: [{ id: '1', host: 'vps' }, { id: '2', host: 'local' }] });
  assert.deepEqual(d.settings, { vpsList: [{ id: 'vps', name: 'VPS', host: 'root@1.2.3.4', key: 'C:\\k', auth: 'password', passwordEnc: 'xx', baseDir: '/srv' }] });
  assert.deepEqual(d.sessions, [{ id: '1', host: 'vps', vpsId: 'vps' }, { id: '2', host: 'local' }]);
  assert.deepEqual(d.githubVpsClean, { vps: true });
  assert.deepEqual(migrate(structuredClone(d)), d); // again: nothing changes
  assert.deepEqual(migrate({ settings: { vpsHost: '' }, sessions: [] }).settings.vpsList, []);
});

test('adding, changing and removing servers', () => {
  const { p, store } = pool([A]);
  const r = p.save({ host: 'root@b|x\n', name: '' });
  assert.equal(r.ok, false); // the space left by the stripped | makes it no host
  const b = p.save({ host: 'root@b' });
  assert.ok(b.ok && b.changed); assert.equal(p.get(b.id).name, 'b'); assert.ok(p.many());
  assert.equal(p.save({ host: '-oProxyCommand=calc' }).ok, false);
  assert.equal(p.save({ host: 'root@c', name: 'vps' }).ok, false); // name taken
  assert.equal(p.save({ id: b.id, host: 'root@b', name: 'B', baseDir: '/x/' }).changed, false);
  assert.equal(p.get(b.id).base(), '/x');
  store.data.settings.vpsList[1].passwordEnc = 'secret';
  p.save({ id: b.id, host: 'root@b2', name: 'B', auth: 'password' });
  assert.equal(p.get(b.id).cfg().passwordEnc, 'secret'); // left out: the saved one stays
  p.makeDefault(b.id); assert.equal(p.main().id, b.id); assert.equal(p.find('b').id, b.id); assert.equal(p.find('nope'), null);
  p.remove(b.id); assert.equal(p.get(b.id).enabled(), false); assert.equal(p.main().id, 'vps');
});

test('a server only speaks for its own sessions', () => {
  const h = new Hooks(fs.mkdtempSync(path.join(os.tmpdir(), 'aseat-t-'))), got = [];
  h.ownerOf = (sid) => ({ a: 'vps', b: 'vb', pc: 'local' })[sid] || null;
  h.on('hook', (sid, ev) => got.push([sid, ev])); h.on('vps-ctl-send', (sid, _p, id) => got.push([sid, id]));
  for (const sid of ['a', 'b', 'pc']) { h.vpsLine(`${sid}\tStop\t{}`, 'vb'); h.vpsLine(`${sid}\tctl-send\t{}`, 'vb'); }
  assert.deepEqual(got, [['b', 'Stop'], ['b', 'vb']]);
});

test('spawn: --vps picks the server, and a VPS session stays on its own', async () => {
  const recs = [{ id: 'pc', name: 'pc', agent: 'claude', host: 'local', cwd: 'C:\\', permissionMode: 'bypassPermissions' },
    { id: 'on-b', name: 'on-b', agent: 'claude', host: 'vps', vpsId: 'vb', cwd: '/home/me/p/x', permissionMode: 'bypassPermissions' }];
  const { p, store, log } = pool([A, B], recs), made = [];
  const sessions = { on() {}, get: (id) => recs.find((r) => r.id === id), records: () => recs, rt: new Map(), uniqueName: (n) => n,
    _runtime: () => ({ buf: { push() {}, end: 0 } }), create: (o) => { made.push(o); return { id: 'new', ...o }; } };
  const sp = new Spawner({ store, sessions, vps: p, profiles: {}, codexUsage: null, publish: async () => {} });
  const go = (id, vps, more) => sp.spawn(id, { vps, agent: 'bash', ...more });
  assert.equal((await go('pc', true)).ok, true);
  const r = await go('pc', 'render BOX'); assert.equal(r.vps, 'Render box');
  assert.equal((await go('on-b')).ok, true);
  assert.deepEqual(made.map((o) => [o.vpsId, o.cwd]), [['vps', '/root/projects'], ['vb', '/home/me/p'], ['vb', '/home/me/p/x']]);
  assert.match((await go('pc', 'nope')).error, /VPS, Render box/);
  assert.match((await go('on-b', 'VPS')).error, /same VPS/);
  assert.ok(log.every(([id, c]) => (id === 'vb') === c.includes('/home/me')));
  const sh = new Shells({ store, sessions, vps: p });
  assert.throws(() => sh._access(recs[1], { host: 'vps', vpsId: 'vps' }), /same VPS/);
  assert.throws(() => sh._access(recs[1], { host: 'local' }), /same VPS/);
  sh._access(recs[1], { host: 'vps', vpsId: 'vb' });
});

test('a Windows server: Claude but not Codex, no GitHub login, never the default', async () => {
  const { p, store, log } = pool([{ ...B, id: 'vw', name: 'win pc', kind: 'windows' }, A]);
  store.data.sessions.push({ id: 's', host: 'vps', vpsId: 'vps' });
  assert.equal(p.main().id, 'vps');
  assert.match(p.save({ ...A, kind: 'windows' }).error, /has sessions/);
  assert.equal(p.save({ ...B, id: 'vw', name: 'win pc', kind: 'windows', auth: 'password' }).changed, false); // stays on its key
  const pc = { id: 'pc', name: 'pc', agent: 'claude', host: 'local', cwd: 'C:\\' };
  const sp = new Spawner({ store, vps: p, sessions: { on() {}, get: () => pc, records: () => [pc], rt: new Map() } });
  const win = p.get('vw'); win.state = 'ok'; win.missing = ['PowerShell 7'];
  assert.match((await sp.spawn('pc', { vps: 'win pc' })).error, /"win pc" still needs: PowerShell 7/);
  assert.match((await sp.spawn('pc', { vps: 'win pc', agent: 'codex' })).error, /Codex doesn't run on Windows/);
  win.missing = []; assert.equal(win.cant('claude'), null); assert.equal(p.get('vps').cant('codex'), null);
  store.data.settings.githubVps = true; store.data.github = { enc: 'x' };
  const g = new Github({ store, vps: p, crypt: {}, dir: os.tmpdir(), appConfig: {} });
  p.get('vps').state = 'ok'; g.token = async () => ({ access: 'tok', expiresAt: Date.now() + 1e6 });
  await g.syncVps(); assert.deepEqual(log.map((l) => l[0]), ['vps']);
  const env = {}, m = Object.assign(Object.create(SessionManager.prototype), { store, vps: p }), text = m._instructions({ host: 'local' }, env);
  assert.equal(env.AT_VPS_HOST, 'root@a'); assert.match(env.AT_VPS_2, /^win pc\|me@b\|.*\|windows$/);
  assert.match(text, /Linux VPS \(root@a\)/); assert.match(text, /atvps --on "win pc" run/);
  assert.doesNotMatch(vpsPrompt([store.data.settings.vpsList[0]]), /tmux|Linux/);
});

test('a path is opened from the right server', async () => {
  const { p, log } = pool(), paths = new Paths({ vps: p });
  p.get('vb').answer = () => ({ code: 0, stdout: 'dir', stderr: '' });
  p.get('vps').answer = () => ({ code: 0, stdout: 'none', stderr: '' });
  const at = paths.resolve({ host: 'vps', vpsId: 'vb', cwd: '/w' }, 'a/b.txt');
  assert.deepEqual(at, { host: 'vps', vpsId: 'vb', path: '/w/a/b.txt' });
  await paths.open(at); assert.deepEqual(log.map((l) => l[0]), ['vb']);
  assert.equal((await paths.open(paths.resolve({ host: 'local', cwd: 'C:\\' }, '/home/me/x'))).vpsDir, '/home/me/x'); // printed on the PC: found on the second one
  p.get('vb').answer = () => ({ code: 255, stdout: '', stderr: 'timeout' });
  await assert.rejects(paths.open({ host: 'vps', path: '/x' }), /Not found on the VPS:\n\/x\nRender box: timeout/);
});

test('GitHub login: put on every server, and taken off each one', async () => {
  const { p, store, log } = pool();
  store.data.settings.githubVps = true; store.data.github = { enc: 'x' };
  const g = new Github({ store, vps: p, crypt: {}, dir: os.tmpdir(), appConfig: {} });
  g.token = async () => ({ access: 'tok', expiresAt: Date.now() + 1e6 });
  p.get('vb').answer = () => ({ code: 1, stdout: '', stderr: 'full disk' });
  await g.syncVps();
  assert.equal(g.vpsState, 'Render box: full disk');
  assert.deepEqual(log.map((l) => l[0]).sort(), ['vb', 'vps']);
  p.get('vb').answer = null; await g.syncVps();
  assert.equal(g.vpsState, 'ok'); assert.equal(log.length, 3); // only the one that failed
  store.data.settings.githubVps = false; await g.syncVps();
  assert.deepEqual(store.data.githubVpsClean, {}); assert.equal(log.filter((l) => l[1].startsWith('rm -rf')).length, 2);
});

test('atvps --on picks the server; the prompt only mentions it when there are several', () => {
  const env = { ...process.env, AT_VPS_HOST: 'root@a', AT_VPS_KEY: '', AT_VPS_BASE: '/root/projects', AT_VPS_1: 'VPS|root@a||/root/projects|linux', AT_VPS_2: 'Render box|me@b|C:/k y|/home/me/p|linux', AT_VPS_3: 'win pc|me@w|||windows' };
  const git = process.env.CLAUDE_CODE_GIT_BASH_PATH || 'C:\\Program Files\\Git\\bin\\bash.exe';
  const sh = (...a) => { try { return execFileSync(git, ['-c', 'ssh() { printf "<%s>" "$@"; }; export -f ssh; bash bin/atvps "$@"', 'x', ...a], { cwd: path.join(__dirname, '..'), env, encoding: 'utf8', stdio: 'pipe' }); } catch (e) { return e.stderr; } };
  assert.match(sh('run', 'ls'), /<root@a>/);
  const on = sh('--on', 'render box', 'run', 'ls'); assert.match(on, /<-i><C:\/k y>.*<me@b>/); assert.doesNotMatch(on, /root@a/);
  assert.match(sh('--on=me@b', 'claude', 'job', 'hi'), /home\/me\/p\/job/);
  assert.match(sh('--on', 'nope', 'run', 'ls'), /no server called "nope"/);
  assert.equal(sh('list'), 'VPS (default): root@a, projects in /root/projects\nRender box: me@b, projects in /home/me/p\nwin pc: me@w, Windows (only check, run, put, get, ssh)\n');
  env.DIR_ON_WIN = "C:\\it's"; // through the environment: Git Bash reads a ' in Node's arguments as a quote
  const win = execFileSync(git, ['-c', 'ssh() { printf "<%s>" "$@"; }; export -f ssh; bash bin/atvps --on "win pc" run -d "$DIR_ON_WIN" "echo \\"hi\\""'], { cwd: path.join(__dirname, '..'), env, encoding: 'utf8' }), b64 = /FromBase64String\('([^']+)'/.exec(win)[1];
  assert.match(Buffer.from(b64, 'base64').toString(), /Set-Location -LiteralPath 'C:\\it''s' -ErrorAction Stop\necho "hi"\n/);
  assert.match(sh('--on', 'win pc', 'task', 'x', 'y'), /doesn't work on a Windows server/);
  const env2 = {}, m = Object.assign(Object.create(SessionManager.prototype), { store: { data: { settings: {} } }, vps: pool().p });
  assert.match(m._instructions({ host: 'local' }, env2), /Render box/);
  assert.deepEqual(env2, { AT_VPS_HOST: 'root@a', AT_VPS_KEY: '', AT_VPS_BASE: '/root/projects', AT_VPS_1: env.AT_VPS_1, AT_VPS_2: env.AT_VPS_2 });
  assert.doesNotMatch(vpsPrompt([A]), /--on/); assert.match(vpsPrompt([A, B]), /--on "Render box"/);
});

test('a Windows server: commands go through bash, paths both ways', async () => {
  const { p } = pool([{ ...B, id: 'vw', name: 'win pc', kind: 'windows' }, A]), w = p.get('vw');
  const script = (l) => { const m = /echo (\S+) \| base64 -d( \| gzip -d)?\)"$/.exec(l), b = Buffer.from(m[1], 'base64'); return String(m[2] ? require('zlib').gunzipSync(b) : b); };
  assert.match(script(w.shell(`echo 'a "b" %PATH%'`)), /\necho 'a "b" %PATH%'\n$/);
  const long = 'echo ' + 'x y '.repeat(5000); assert.ok(w.shell(long).length < 8000); assert.ok(script(w.shell(long)).includes(long));
  assert.equal(p.get('vps').shell('ls'), 'ls');
  assert.equal(bashPath('C:\\Users\\me\\a b'), '/c/Users/me/a b'); assert.equal(winPath('/c/Users/me'), 'C:/Users/me'); assert.equal(winPath('/c'), 'C:/');
  w.home = 'C:/Users/me';
  assert.equal(p.save({ ...B, id: 'vw', name: 'win pc', kind: 'windows', baseDir: 'D:\\work\\' }).ok, true); assert.equal(w.base(), '/d/work');
  let sent; w.run = async (_c, o) => { sent = o.input; return { code: 0 }; };
  const line = await w.winLaunch({ id: 'ab', cwd: '/c/My Work' }, { exe: 'claude', args: ['--x', "it's \u2019 $HOME"], env: { AT_REMOTE: '1' }, task: 'hi' });
  assert.match(line, /new-session -A -s at-ab -c "C:\/My Work" "pwsh .*-Command \. \$HOME\/\.aseat\/ab\.ps1"/);
  assert.ok(sent.includes("$a = @('--x', 'it''s \u2019\u2019 $HOME')")); assert.match(sent, /ab\.task/);
  const paths = new Paths({ vps: p }), rec = { host: 'vps', vpsId: 'vw', cwd: '/c/w' };
  assert.equal(paths.resolve(rec, 'C:\\w\\out\\a.png').path, '/c/w/out/a.png');
  assert.equal(paths.resolve(rec, 'src\\a.js').path, '/c/w/src/a.js'); assert.equal(paths.resolve(rec, 'src/a.js').path, '/c/w/src/a.js');
});
