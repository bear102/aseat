// ASEAT (Another Shitty Electron Agent Terminal) main process: wires the modules together and exposes them to the UI.
const { app, BrowserWindow, ipcMain, dialog, Notification, shell, Menu, nativeImage, safeStorage, powerSaveBlocker, powerMonitor } = require('electron');
const fs = require('fs');
const path = require('path');
const { Store } = require('./main/store');
const { Hooks } = require('./main/hooks');
const { Profiles } = require('./main/profiles');
const { VpsPool, bashPath } = require('./main/vps');
const { SessionManager } = require('./main/sessions');
const { CodexUsage } = require('./main/codex-usage');
const { Extensions } = require('./main/extensions');
const { healthCheck } = require('./main/health');
const { run, resolveExe, clearExeCache, shq } = require('./main/util');
const { Git } = require('./main/git');
const { removeWorktree, isWorktree } = require('./main/worktree');
const { Github } = require('./main/github');
const { Files } = require('./main/files');
const { Paths } = require('./main/paths');
const { Perf } = require('./main/perf');
const { Shells, SHELLS } = require('./main/shells');
const { VpsPerf } = require('./main/vps-perf');
const replies = require('./main/replies');
const { Spawner } = require('./main/spawn');
const { PtyClient } = require('./main/ptyclient');
const { Namer } = require('./main/namer');
const { History } = require('./main/history');
const { Todos } = require('./main/todos');
const { Flow, USER, teamNode } = require('./main/flow');
const { Team, normRepo, decode: decodeInvite } = require('./main/team');

// Data folder (state, hooks, logs). Electron's own data (Local Storage, caches, the single-instance
// lock) goes there too.
const dataDir = path.join(app.getPath('appData'), 'aseat');
app.setPath('userData', dataDir);
// One instance only: a second launch focuses the first window.
if (!app.requestSingleInstanceLock()) { app.quit(); process.exit(0); }
app.setAppUserModelId('ASEAT'); // taskbar grouping and notification identity on Windows (matches the shortcuts)
const APP_NAME = 'ASEAT';
app.setName(APP_NAME);

const ICON = path.join(__dirname, '..', 'assets', process.platform === 'win32' ? 'icon.ico' : 'icon.png');
const store = new Store(dataDir);
const hooks = new Hooks(dataDir);
const profiles = new Profiles(store);
const vps = new VpsPool(store, hooks); // the user's servers
const github = new Github({ store, vps, crypt: safeStorage, dir: dataDir });
vps.github = github;
const ptyHost = new PtyClient();
const sessions = new SessionManager({ store, hooks, profiles, vps, host: ptyHost, github });
hooks.ownerOf = (sid) => { const r = sessions.get(sid); return r ? (r.host === 'vps' ? r.vpsId : 'local') : null; };
const flow = new Flow(dataDir, sessions); // who messages whom, for the Flow board
flow.vpsLabel = (r) => vps.label(r);
const codexUsage = new CodexUsage(sessions, profiles);
const namer = new Namer({ store, sessions, hooks, vps, profiles, codexUsage, dir: dataDir }); // names sessions after their work
const history = new History({ dir: dataDir, sessions, vps, profiles }); // closed sessions, to resume later
sessions.on('closed', (rec, task) => history.add(rec, task));
history.on('changed', () => send('history'));
const todos = new Todos({ dir: dataDir, sessions, vps, boards: () => store.data.settings.boards, tell: (sid, text) => { // what agents need from the user
  const rec = sessions.get(sid);
  if (!rec || SHELLS.includes(rec.agent) || !sessions.rt.get(sid)?.proc) return false; // a shell would run it
  flow.message('user', USER, sid, text);
  sessions.typeAndSubmit(sid, oneLine(text));
  return true;
} });
todos.on('changed', (list) => send('todos', list));
todos.on('added', (t) => { if (t.sid) alertTodo(t); });
const ext = new Extensions(profiles);
const git = new Git(vps, github);
const files = new Files({ vps, trash: (p) => shell.trashItem(p) });
const paths = new Paths({ vps, openPath: (p) => shell.openPath(p), openCode, reveal: (p) => shell.showItemInFolder(p), oldDirs: (id) => sessions.rt.get(id)?.oldDirs || [] }); // paths printed in a terminal
const team = new Team(store);
const perf = new Perf();

// Usage: latest per session + latest rate limits per profile. Sent to the UI at most twice a second.
// Both are kept in the store so the status bar isn't empty after a restart until the next reply.
const limitsByProfile = (store.data.limits ||= {}); // profileKey -> { fiveHour, sevenDay, at }
let usageSavedAt = 0;
let usageTimer = null;
const pendingUsage = {};

let win;
const send = (ch, ...a) => { if (win && !win.isDestroyed()) win.webContents.send(ch, ...a); };

function createWindow() {
  Menu.setApplicationMenu(null); // no default menu: frees Ctrl+Shift+I etc. for the app's shortcuts
  win = new BrowserWindow({
    width: 1400, height: 900, minWidth: 700, minHeight: 400,
    show: false, // shown by maximize() below, so it doesn't flash at the smaller size first
    backgroundColor: '#0c0c0c',
    title: APP_NAME,
    autoHideMenuBar: true,
    icon: ICON,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false,
      autoplayPolicy: 'no-user-gesture-required' }, // the chime plays without a click first
  });
  // Without this the taskbar shows electron.exe's icon (and a pin would launch bare Electron).
  if (process.platform === 'win32') {
    const root = path.join(__dirname, '..');
    win.setAppDetails({ appId: 'ASEAT', appIconPath: path.join(root, 'assets', 'icon.ico'), appIconIndex: 0,
      relaunchCommand: `"${process.execPath}" "${root}"`, relaunchDisplayName: APP_NAME });
  }
  win.maximize(); // 1400x900 is the size after un-maximizing
  win.loadFile(path.join(__dirname, 'ui', 'index.html'));
  for (const ev of ['show', 'hide', 'minimize', 'restore', 'focus', 'blur']) win.on(ev, updatePerf);
  updatePerf();
  win.on('focus', () => { pollVps({ maxAge: 15000 }); win.flashFrame(false); markRead((n) => sessions.visible.has(n.sid)); });
  // UI errors go to a log file so problems can be diagnosed without DevTools.
  const logFile = path.join(dataDir, 'ui.log');
  win.webContents.on('console-message', (e) => {
    const { level, message, sourceId, lineNumber } = e;
    if (level === 'error' || level === 'warning' || level >= 2) {
      fs.appendFileSync(logFile, `${new Date().toISOString()} ${message} (${path.basename(sourceId || '')}:${lineNumber})\n`);
    }
  });
}

// PC performance in the status bar: only while it can be seen; the GPU only while in front and plugged in.
function updatePerf() {
  const on = !!win && !win.isDestroyed() && win.isVisible() && !win.isMinimized();
  perf.active(on, on && win.isFocused() && !powerMonitor.isOnBatteryPower());
}
perf.on('perf', (p) => send('perf', p));

// ---------- events -> UI ----------
sessions.on('data', (id, data, end) => send('session:data', id, data, end));
sessions.on('changed', (list) => { send('sessions:changed', list); updateTitle(list); });
hooks.on('hook', (sid, event, payload, ts, reply) => sessions.onHook(sid, event, payload, ts, reply));

// Peer awareness: a small snapshot file that `atctl` reads (no polling of the app needed).
const peersFile = path.join(dataDir, 'peers.json');
let peersTimer = null;
function writePeers(now) { // now: also update the VPS copy at once, and resolve when it's there
  peersTimer = null;
  const list = sessions.list().map((s) => ({
    id: s.id, name: s.name, aliases: s.aliases || [], agent: s.agent, host: s.host, vps: vps.label(s), status: s.status, detail: s.detail || '',
    cwd: s.cwd, branch: s.branch || null, changes: s.changes ?? null, task: s.task || null,
    spawnedBy: s.spawnedBy || null, spawnedByName: s.spawnedByName || null,
    conflicts: s.conflicts || [], lastActivity: s.lastActivity, repo: s.repoUrl || null,
  }));
  const json = JSON.stringify({ at: Date.now(), sessions: list, team: teamDigest() }, null, 1);
  try { fs.writeFileSync(peersFile + '.tmp', json); fs.renameSync(peersFile + '.tmp', peersFile); } catch {}
  // A copy on each VPS with sessions, for atctl there, at most every 3 s.
  const servers = [...new Set(sessions.records().filter((s) => s.host === 'vps').map((s) => vps.of(s)))];
  const push = () => { writePeers.vpsAt = Date.now(); return Promise.all(servers.map((v) => v.pushPeers(json).catch(() => {}))); };
  if (!servers.length) return;
  if (now === true) return push();
  if (Date.now() - (writePeers.vpsAt || 0) > 3000) push();
  else if (!writePeers.vpsTimer) {
    writePeers.vpsTimer = setTimeout(() => { writePeers.vpsTimer = null; writePeers(); }, 3000);
  }
}
sessions.on('changed', () => { if (!peersTimer) peersTimer = setTimeout(writePeers, 1000); });

// atctl send: type a message into another session (marked with the sender's name).
hooks.on('vps-ctl-send', (fromId, p, vid) => ctlSend(fromId, p, (r) => vps.get(vid).reply(p.nonce, r).catch(() => {})));
hooks.on('ctl-send', (fromId, p, reply) => ctlSend(fromId, p, reply));
// atctl spawn / close (src/main/spawn.js).
const spawner = new Spawner({ store, sessions, vps, profiles, codexUsage, publish: async () => { refreshGit().catch(() => {}); await writePeers(true); } });
// atctl run / output: use a terminal that is already open (src/main/shells.js).
const shells = new Shells({ store, sessions, vps, spawner, onRun: (from, to, cmd) => flow.message('run', from, to, cmd) });
const logged = (kind, r, from, text) => { if (r.ok) flow.message(kind, from, r.id, text); return r; };
for (const [ev, fn] of [['ctl-spawn', async (id, p) => logged('spawn', await spawner.spawn(id, p), id, p.prompt)], ['ctl-close', async (id, p) => logged('close', await spawner.close(id, p), id)],
  ['ctl-run', (id, p) => shells.run(id, p)], ['ctl-output', (id, p) => shells.output(id, p)]]) {
  const safe = (id, p) => fn(id, p).catch((e) => ({ ok: false, error: e.message || String(e) }));
  hooks.on(ev, (fromId, p, reply) => safe(fromId, p).then(reply));
  hooks.on(`vps-${ev}`, (fromId, p, vid) => safe(sessions.get(fromId)?.host === 'vps' ? fromId : null, p).then((r) => vps.get(vid).reply(p.nonce, r)).catch(() => {}));
}
// atctl name: an agent names its own session, or switches its automatic name off / on.
function ctlName(fromId, { name, auto }, reply) {
  const rec = sessions.get(fromId);
  if (!rec) return reply({ ok: false, error: 'this only works inside an ASEAT session' });
  if (typeof auto === 'boolean') sessions.setAutoName(fromId, auto);
  else if (!String(name || '').trim()) return reply({ ok: false, error: 'no name given' });
  else sessions.rename(fromId, sessions.uniqueName(name, fromId));
  reply({ ok: true, name: rec.name, auto: sessions.autoNamed(rec) });
}
hooks.on('ctl-name', (fromId, p, reply) => ctlName(fromId, p, reply));
hooks.on('vps-ctl-name', (fromId, p, vid) => ctlName(fromId, p, (r) => vps.get(vid).reply(p.nonce, r).catch(() => {})));
const ctlTodo = (id, p, reply) => todos.ctl(id, p).then(reply, (e) => reply({ ok: false, error: e.message }));
hooks.on('ctl-todo', ctlTodo);
hooks.on('vps-ctl-todo', (id, p, vid) => ctlTodo(id, p, (r) => vps.get(vid).reply(p.nonce, r).catch(() => {})));
hooks.on('ctl-note', (fromId, p, reply) => teamNote(fromId, p, reply));
hooks.on('ctl-reply', (fromId, p, reply) => ctlReply(fromId, p, reply));
hooks.on('vps-ctl-reply', (fromId, p, vid) => ctlReply(fromId, p, (r) => vps.get(vid).reply(p.nonce, r).catch(() => {})));

// atctl reply: another session's latest answer, from its conversation log (on the PC or the VPS).
async function ctlReply(fromId, { to }, reply) {
  const { rec: target, error } = sessions.lookup(to);
  if (!target) return reply({ ok: false, error });
  if (!['claude', 'codex'].includes(target.agent)) return reply({ ok: false, error: `"${target.name}" is a shell, not an agent` });
  const status = sessions.list().find((s) => s.id === target.id)?.status;
  const file = target.transcriptPath || (target.host === 'local' && codexUsage.files.get(target.id)?.file);
  if (!file) return reply({ ok: false, error: `no conversation log for "${target.name}" yet (has it answered anything?)` });
  let text = null;
  try {
    if (target.host === 'vps') {
      const r = await vps.of(target).run(`tail -c ${replies.TAIL} ${shq(file)}`, { timeout: 20000 });
      if (r.code !== 0) return reply({ ok: false, error: `couldn't read its log on the VPS: ${r.stderr.trim() || 'ssh failed'}` });
      const cut = Buffer.byteLength(r.stdout) >= replies.TAIL; // got only the end: its first line is partial
      text = replies.lastReply(cut ? r.stdout.slice(r.stdout.indexOf('\n') + 1) : r.stdout, target.agent);
    } else text = replies.lastReply(replies.readTail(file), target.agent);
  } catch (e) { return reply({ ok: false, error: `couldn't read its log: ${e.message}` }); }
  flow.message('reply', target.id, fromId, text);
  reply({ ok: true, to: target.name, status, text });
}
hooks.on('vps-ctl-note', (fromId, p, vid) => teamNote(fromId, p, (r) => vps.get(vid).reply(p.nonce, r).catch(() => {})));
// Messages from agents are typed into a terminal: no Enter, Esc or other control keys in them.
const oneLine = (text) => String(text).replace(/[\x00-\x1f\x7f-\x9f]+/g, ' ');
function ctlSend(fromId, { to, text, sandbox }, reply) {
  const from = sessions.get(fromId);
  // user/session: a teammate's session, relayed through the team hub.
  const tm = /^([^/]+)\/(.+)$/.exec(String(to));
  if (tm && team.cfg()) {
    if (tm[1] === team.me()) to = tm[2];
    else if (sandbox) return reply({ ok: false, error: 'messages to teammates leave this PC, so they can\'t be sent from inside a sandbox' });
    else return team.send(tm[1], tm[2], String(text), from?.name || fromId)
      .then(() => { flow.message('team', fromId, teamNode(String(to)), text); reply({ ok: true, to, via: 'team' }); }, (e) => reply({ ok: false, error: e.message }));
  }
  const { rec: target, error } = sessions.lookup(to);
  if (!target) return reply({ ok: false, error });
  // A shell would run the message as a command, without the checks in shells.js.
  if (SHELLS.includes(target.agent)) return reply({ ok: false, error: `"${target.name}" is a terminal, not an agent. To run a command in it: atctl run ${target.id} "command"` });
  const rt = sessions.rt.get(target.id);
  if (!rt?.proc && !rt?.starting) return reply({ ok: false, error: `"${target.name}" is not running` });
  const msg = `[message from session "${from?.name || fromId}"] ${oneLine(text)}`;
  flow.message('send', fromId, target.id, text);
  // Still starting: it gets the message once its prompt is there (typing now could answer a startup question).
  if (['claude', 'codex'].includes(target.agent) && (rt.starting || (rt.startedAt && (rt.awaitingTask || rt.status === 'starting')))) {
    spawner.sendWhenReady(target.id, msg);
    return reply({ ok: true, to: target.name, status: rt.status, queued: true });
  }
  sessions.typeAndSubmit(target.id, msg);
  reply({ ok: true, to: target.name, status: sessions.list().find((s) => s.id === target.id)?.status });
}
github.on('state', (s) => send('github:state', s));
// git and gh inside sessions ask for the login here (bin/git-credential-aseat.js, bin/gh-aseat.js).
hooks.on('ctl-github', async (p, reply) => {
  try {
    const c = p.gh ? await github.token().then((t) => t && { password: t.access }) : await github.credentialFor(p.path);
    reply(c ? { ok: true, ...c } : { ok: false });
  } catch { reply({ ok: false }); }
});
const sendVps = () => send('vps:state', vps.states());
vps.on('state', sendVps);
const vpsPerf = new VpsPerf(); // runs only while its page is open
vpsPerf.on('perf', (p) => send('vps:perf', p));
// Check every VPS (or the one with this id) and, the first time it answers, reattach its sessions (it may
// have been down at launch).
async function pollVps({ id, ...opts } = {}) {
  await Promise.all(vps.all().filter((v) => !id || v.id === id).map(async (v) => {
    await v.poll(opts);
    if (v.state !== 'ok' || v.restored) return;
    v.restored = true;
    if (sessions.records().some((s) => s.host === 'vps' && vps.of(s) === v)) { v.startTail(); sessions.restoreVps(v); }
  }));
}

// ---------- team sync (src/main/team.js, hub/hub.js) ----------
// Token budget: agents get team info only (1) at session start, if a teammate is active in the
// same repo or left a note there; (2) once per file a teammate also edited; (3) when they run atctl.
const LIVE = ['starting', 'idle', 'working', 'needs', 'done'];
const recent = (t, ms) => Date.now() - (t || 0) < ms;
function publishPresence() {
  if (!team.cfg()) return;
  team.publish(sessions.list()
    .filter((s) => ['claude', 'codex'].includes(s.agent) && !s.teamPrivate && LIVE.includes(s.status))
    .map((s) => ({ name: s.name, agent: s.agent, host: s.host, status: s.status, task: s.task || null,
      repo: s.repoUrl || null, branch: s.branch || null, files: sessions.recentFiles(s.id, s.repoTop), at: s.lastActivity })));
}
sessions.on('changed', publishPresence);
setInterval(() => team.heartbeat(), 60000).unref();
team.on('state', (st) => { send('team:state', st); if (st.state === 'ok') publishPresence(); });
team.on('board', (b) => { send('team:board', b); if (!peersTimer) peersTimer = setTimeout(writePeers, 1000); });

// For atctl (in peers.json): teammates' live sessions and notes from the last 3 days.
function teamDigest() {
  if (!team.cfg()) return null;
  return { me: team.me(), state: team.state,
    sessions: team.others().filter((s) => recent(s.at, 6 * 3600e3)),
    notes: (team.board?.notes || []).filter((n) => recent(n.at, 3 * 864e5)).slice(-30) };
}

const ago = (t) => { const m = Math.round((Date.now() - t) / 60000); return m < 60 ? `${m}m` : `${Math.round(m / 60)}h`; };
const cut = (s, n) => (s && s.length > n ? s.slice(0, n - 1) + '…' : s || '');
const teamWarned = new Set();
sessions.teamHints = (rec, kind, file) => {
  if (!team.board || !rec.repoUrl) return null;
  const mates = team.others().filter((s) => s.repo === rec.repoUrl && recent(s.at, 3 * 3600e3));
  if (kind === 'file') {
    const rel = rec.repoTop && path.relative(rec.repoTop, file).replace(/\\/g, '/');
    const hit = rel && mates.filter((s) => s.files?.includes(rel) && !teamWarned.has(`${rec.id}|${rel}|${s.user}/${s.name}`));
    if (!hit?.length) return null;
    hit.forEach((s) => teamWarned.add(`${rec.id}|${rel}|${s.user}/${s.name}`));
    return `Team: ${hit.map((s) => `${s.user}/${s.name}${s.branch ? ` (${s.branch})` : ''}`).join(', ')} also edited ${rel} recently. Don't overwrite their work; coordinate if needed (atctl team).`;
  }
  const notes = (team.board.notes || []).filter((n) => n.repo === rec.repoUrl && recent(n.at, 864e5)).slice(-3);
  if (!mates.length && !notes.length) return null;
  const lines = ['Team activity in this repo (other people\'s agents; `atctl team` for more):'];
  for (const s of mates.slice(0, 4)) {
    const f = s.files?.length ? `; files: ${s.files.slice(0, 3).join(', ')}${s.files.length > 3 ? ` +${s.files.length - 3}` : ''}` : '';
    lines.push(`- ${s.user}/${s.name} [${s.status}${s.branch ? ', ' + s.branch : ''}]: ${cut(s.task, 80) || '(no task yet)'}${f}`);
  }
  if (mates.length > 4) lines.push(`- +${mates.length - 4} more`);
  for (const n of notes) lines.push(`- note from ${n.user} (${ago(n.at)} ago): ${cut(n.text, 120)}`);
  return lines.join('\n');
};

function teamNote(fromId, { text }, reply) {
  if (!team.cfg()) return reply({ ok: false, error: 'not in a team (Settings > Team)' });
  const rec = sessions.get(fromId);
  team.note(String(text || '').slice(0, 500), rec?.repoUrl || null).then(() => reply({ ok: true }), (e) => reply({ ok: false, error: e.message }));
}

// A teammate's agent messaged one of our sessions. Off unless the user allowed it in Settings.
team.on('message', ({ from, session, text }) => {
  const target = session && sessions.lookup(session).rec;
  hooks.log(`team message from ${from} to ${session}: ${store.data.settings.teamInbound ? 'accepted' : 'blocked'}`);
  if (!store.data.settings.teamInbound || !target || SHELLS.includes(target.agent) || !sessions.rt.get(target.id)?.proc) return; // never into a shell: it would run it
  flow.message('team', teamNode(from), target.id, text);
  sessions.typeAndSubmit(target.id, `[team message from ${oneLine(from)}] ${oneLine(text)}`);
});
sessions.on('usage', (id, usage, profileKey) => {
  pendingUsage[id] = usage;
  if (usage.fiveHour || usage.sevenDay) {
    const prev = limitsByProfile[profileKey] || {};
    limitsByProfile[profileKey] = { fiveHour: usage.fiveHour || prev.fiveHour, sevenDay: usage.sevenDay || prev.sevenDay, at: Date.now() };
  }
  if (Date.now() - usageSavedAt > 15000) { usageSavedAt = Date.now(); store.save(); } // status lines tick often: save at most every 15 s
  if (!usageTimer) usageTimer = setTimeout(() => {
    usageTimer = null;
    send('usage', { ...pendingUsage }, limitsByProfile);
    for (const k of Object.keys(pendingUsage)) delete pendingUsage[k];
  }, 500);
});

// Notification feed: every "needs you" / "done" / "error", newest first, kept across restarts (last 150).
const notifs = (store.data.notifications ||= []);
function pushNotif(id, status, detail) {
  const rec = sessions.get(id);
  if (!rec) return;
  const last = notifs[0];
  if (last && last.sid === id && last.status === status && last.detail === detail && Date.now() - last.at < 5000) return; // dedupe bursts
  notifs.unshift({ n: Date.now() + Math.random(), sid: id, name: rec.name, status, detail: detail || '', at: Date.now(), read: sessions.visible.has(id) && !!win?.isFocused() });
  notifs.length = Math.min(notifs.length, 150);
  store.save();
  send('notifs', notifs);
}
function markRead(pred) {
  let changed = false;
  for (const n of notifs) if (!n.read && pred(n)) { n.read = true; changed = true; }
  if (changed) { store.save(); send('notifs', notifs); }
}
sessions.on('status', (id, status, prev, detail, quiet) => {
  if (quiet) return;
  if (['needs', 'done', 'error'].includes(status) && (status !== prev || status === 'needs')) pushNotif(id, status, detail);
});
sessions.on('changed', () => { for (const id of sessions.visible) if (win?.isFocused()) markRead((n) => n.sid === id); });

// Alerts: settings.alerts picks which events alert ('all' | 'needs' | 'off'); settings.notify shows a
// Windows popup, settings.flash flashes the taskbar button, settings.chime plays a sound (from the UI, so popups stay silent and sounds don't double).
sessions.on('status', (id, status, prev, detail, quiet) => {
  if (quiet) return;
  const st = store.data.settings;
  const alerts = st.alerts || 'all';
  if (alerts === 'off') return;
  if (status !== 'needs' && status !== 'done') return;
  if (status === 'done' && alerts === 'needs') return;
  if (status === prev && status !== 'needs') return;
  const visible = sessions.visible.has(id) && win?.isFocused();
  if (visible) return;
  const rec = sessions.get(id);
  if (!rec) return;
  if (st.flash !== false) win?.flashFrame(true);
  if (st.chime !== false) send('ui:chime', status);
  if (st.notify !== false && Notification.isSupported()) {
    const n = new Notification({
      title: `${status === 'needs' ? '🟠 Needs you' : '🟢 Done'}: ${rec.name}`,
      body: detail || (status === 'done' ? 'Finished its turn' : 'Waiting for input'),
      silent: true,
    });
    n.on('click', () => { win.show(); win.focus(); send('ui:focusSession', id); });
    n.show();
  }
});

// A new to-do from an agent: in the notifications, and an alert like "needs you" (a notice: like "done").
function alertTodo(t) {
  const st = store.data.settings, alerts = st.alerts || 'all', rec = sessions.get(t.sid);
  notifs.unshift({ n: Date.now() + Math.random(), sid: t.sid, todo: t.id, name: rec?.name || t.name, status: t.notice ? 'notice' : 'todo', detail: t.title, at: Date.now(), read: false });
  notifs.length = Math.min(notifs.length, 150);
  store.save(); send('notifs', notifs);
  if (alerts === 'off' || (t.notice && alerts === 'needs')) return;
  if (st.flash !== false && !win?.isFocused()) win?.flashFrame(true);
  if (st.chime !== false) send('ui:chime', t.notice ? 'done' : 'needs');
  if (st.notify === false || win?.isFocused() || !Notification.isSupported()) return;
  const n = new Notification({ title: `${t.notice ? 'Notice' : t.urgent ? '🟠 Urgent to-do' : '☑ To-do'} from ${rec?.name || t.name}`, body: t.title, silent: true });
  n.on('click', () => { win.show(); win.focus(); send('ui:openTodo', t.id); });
  n.show();
}

// settings.keepAwake: no idle sleep while a local agent is working (the screen can still turn off).
// VPS agents don't count: they keep running without this PC. While Codex's hooks aren't trusted it
// never reports "working", so recent terminal output (it animates while working) stands in for it.
let awakeId = null;
function updateAwake() {
  const on = !!store.data.settings.keepAwake && sessions.records().some((r) => {
    const rt = sessions.rt.get(r.id);
    if (r.host !== 'local' || !rt?.proc) return false;
    if (r.agent === 'codex' && !rt.codexHooks) return rt.status !== 'needs' && Date.now() - (rt.lastOutput || 0) < 60000;
    return ['claude', 'codex'].includes(r.agent) && rt.status === 'working';
  });
  if (on && awakeId === null) awakeId = powerSaveBlocker.start('prevent-app-suspension');
  else if (!on && awakeId !== null) { powerSaveBlocker.stop(awakeId); awakeId = null; }
}
sessions.on('status', () => { if (app.isReady()) updateAwake(); });

function updateTitle(list) {
  const n = list.filter((s) => s.status === 'needs').length;
  win?.setTitle(n ? `(${n}) ${APP_NAME}` : APP_NAME);
}

// ---------- git info per session (repo, branch, changed files), every 10 s ----------
// Local: plain git. VPS: one ssh call per session that prints the same three things.
async function refreshGit() {
  for (const rec of sessions.records()) {
    if (!rec.cwd || ['powershell', 'cmd', 'bash'].includes(rec.agent) && rec.host === 'vps') continue;
    let branch = null, changes = null, repo = null, url = null;
    if (rec.host === 'local') {
      const b = await run('git', ['-C', rec.cwd, 'rev-parse', '--abbrev-ref', 'HEAD', '--show-toplevel'], { timeout: 5000 });
      if (b.code === 0) {
        [branch, repo] = b.stdout.trim().split(/\r?\n/);
        // Remote URL only when the repo changes (one less git call every 10 s).
        url = repo !== rec.repoTop ? (await run('git', ['-C', rec.cwd, 'config', '--get', 'remote.origin.url'], { timeout: 5000 })).stdout : undefined;
        const s = await run('git', ['-C', rec.cwd, 'status', '--porcelain'], { timeout: 5000 });
        changes = s.stdout.split('\n').filter(Boolean).length;
      }
    } else {
      const v = vps.of(rec);
      if (v.state !== 'ok') continue;
      const r = await v.run(`cd ${shq(rec.cwd)} 2>/dev/null && git rev-parse --abbrev-ref HEAD --show-toplevel 2>/dev/null && git status --porcelain | wc -l; git config --get remote.origin.url`, { timeout: 8000 });
      const l = r.stdout.trim().split('\n');
      if (r.code === 0 && l.length >= 3) { branch = l[0]; repo = l[1]; changes = +l[2] || 0; url = l[3] || null; }
    }
    const repoName = repo ? repo.split(/[\\/]/).filter(Boolean).pop() : null;
    const repoUrl = url === undefined ? rec.repoUrl ?? null : normRepo(url);
    if (branch !== rec.branch || changes !== rec.changes || repoName !== (rec.repoName ?? null) ||
        repo !== (rec.repoTop ?? null) || repoUrl !== (rec.repoUrl ?? null)) {
      sessions.update(rec.id, { branch, changes, repoName, repoTop: repo, repoUrl });
    }
  }
}

// ---------- IPC ----------
const h = (ch, fn) => ipcMain.handle(ch, (_e, ...a) => fn(...a));

h('app:init', () => (vpsPerf.stop(), { sessions: sessions.list(), settings: store.data.settings, profiles: profiles.list(), vps: vps.states(), home: require('os').homedir() }));

h('session:create', createSession);
async function createSession(opts) {
  if (opts.host === 'local') {
    clearExeCache(); // pick up tools installed since the app started
    if (!resolveExe(opts.agent)) return { ok: false, error: `${opts.agent} is not installed (not found on PATH).` +
      (opts.agent === 'codex' ? '\nInstall it with: npm i -g @openai/codex' : '') };
    if (!opts.cwd || !fs.existsSync(opts.cwd)) return { ok: false, error: `Folder not found: ${opts.cwd}` };
  }
  // Codex has no built-in worktree flag: create one ourselves.
  if (opts.agent === 'codex' && opts.worktree && opts.host === 'local') {
    const dir = path.join(opts.cwd, '.worktrees', opts.worktree);
    const r = await run('git', ['-C', opts.cwd, 'worktree', 'add', dir, '-b', opts.worktree]);
    if (r.code !== 0) return { ok: false, error: r.stderr };
    opts.cwd = dir;
  }
  const server = opts.host === 'vps' ? (opts.vpsId ? vps.get(opts.vpsId) : vps.main()) : null;
  if (opts.host === 'vps') {
    if (!server?.enabled()) return { ok: false, error: 'No Linux VPS is set up. Add one in Settings.' };
    if (server.windows()) opts.cwd = bashPath(opts.cwd || '');
    opts.vpsId = server.id;
    if (server.state !== 'ok') {
      const c = await server.check();
      if (!c.ok) return { ok: false, error: `VPS not reachable: ${c.error || c.state}` };
    }
    const cant = server.cant(opts.agent);
    if (cant) return { ok: false, error: cant };
    server.startTail();
  }
  if (server && opts.offloadFrom) {
    const s = await server.syncRepo(opts.offloadFrom, opts.cwd);
    if (!s.ok) return { ok: false, error: `sync failed: ${s.error}` };
  }
  if (server) await server.run(`mkdir -p '${opts.cwd.replace(/'/g, `'\\''`)}'`);
  const rec = sessions.create(opts);
  refreshGit(); // learn the repo before the agent's SessionStart hook asks for team context
  return { ok: true, id: rec.id };
}
h('session:start', (id, cols, rows, resume) => {
  const rec = sessions.get(id), rt = sessions.rt.get(id);
  // "Start fresh" leaves the old conversation behind: keep it in the history.
  if (rec && !resume && !rt?.proc && !rt?.starting && sessions.canResume(rec)) history.add(rec, rt?.task);
  return sessions.start(id, cols, rows, { resume });
});
const todoOp = (ch, fn) => h(`todos:${ch}`, async (...a) => { try { return { ok: true, ...(await fn(...a)) }; } catch (e) { return { ok: false, error: e.message }; } });
h('todos:list', () => todos.list());
todoOp('add', async (p) => { await todos.add(null, { title: p.title, boardId: p.boardId }); });
todoOp('answer', (id, a) => todos.answer(id, a));
todoOp('check', (id, i, on) => todos.check(id, i, on));
todoOp('reopen', (id) => todos.reopen(id));
todoOp('remove', (id) => todos.remove(id));
todoOp('clearDone', (ids) => todos.clearDone(ids));
todoOp('file', async (id, i) => { const { file, open } = todos.fileOf(id, i); if (!open) return shell.showItemInFolder(file); const err = await shell.openPath(file); if (err) throw new Error(err); });
h('history:list', () => history.list());
h('history:remove', (id) => history.remove(id));
h('history:clear', () => history.clear());
h('history:open', async (id) => {
  const e = history.get(id);
  if (!e) return { ok: false, error: 'It is no longer in the history.' };
  const open = history.openAs(e);
  if (open) return { ok: true, id: open.id };
  try { const r = await createSession(await history.reopen(e)); if (r.ok) todos.adopt(id.split('-')[0], r.id); return r; } catch (err) { return { ok: false, error: err.message }; }
});
h('session:stop', (id) => sessions.stop(id));
h('session:restartAll', () => sessions.restartAll());
// { ok, error }: the session is always removed; error says why its worktree wasn't.
h('session:remove', async (id, withWorktree) => {
  const rec = sessions.get(id);
  const tree = withWorktree && rec?.host === 'local' && isWorktree(rec.cwd) ? rec.cwd : null;
  let exited = true;
  if (tree) { // a running agent keeps its folder open, which would leave it half deleted
    await sessions.stop(id);
    for (const end = Date.now() + 10000; !(exited = !sessions._runtime(id).proc) && Date.now() < end;) await new Promise((r) => setTimeout(r, 50));
  }
  await sessions.remove(id);
  if (!tree) return { ok: true };
  if (!exited) return { ok: false, error: `The worktree was not removed: the agent in it hasn't stopped yet.\n${tree}` };
  return removeWorktree(tree);
});
h('session:update', (id, patch) => sessions.update(id, patch));
h('session:autoName', (id, on) => sessions.setAutoName(id, on));
h('session:rename', (id, name) => sessions.rename(id, name));
h('session:visible', (ids, offsets) => sessions.setVisible(ids, offsets));
h('session:info', (id) => sessions.info(id));
ipcMain.on('session:input', (_e, id, data) => sessions.input(id, data));
ipcMain.on('session:submit', (_e, id, text, enter = true) => { if (enter) flow.message('user', USER, id, text); sessions.typeAndSubmit(id, String(text), enter); }); // Broadcast
ipcMain.on('session:resize', (_e, id, c, r) => sessions.resize(id, c, r));

h('settings:update', (patch) => {
  delete patch.vpsList; // changed through vps:save and friends
  if (patch.flash === false) win?.flashFrame(false);
  Object.assign(store.data.settings, patch); store.save(); updateAwake();
  if ('githubVps' in patch) github.syncVps();
  return store.data.settings;
});

h('github:state', () => github.state());
h('github:connect', () => github.connect());
h('github:cancel', () => github.cancel());
h('github:disconnect', () => github.disconnect());
h('github:repos', () => github.loadRepos().then(() => ({ ok: true }), (e) => ({ ok: false, error: e.message })));
h('github:publish', (id, opts) => git.publish(recOf(id), opts || {}));

h('profiles:list', () => profiles.list());
h('profiles:create', (agent, name) => { try { return { ok: true, dir: profiles.create(agent, name) }; } catch (e) { return { ok: false, error: e.message }; } });
h('profiles:update', (dir, patch) => { profiles.setOverride(dir, patch); return profiles.list(); });

h('ext:plugins', (p) => ext.plugins(p));
h('ext:marketplaces', (p) => ext.marketplaces(p));
h('ext:pluginAction', (p, action, target, opts) => ext.pluginAction(p, action, target, opts));
h('ext:skills', (p, project) => ext.skills(p, project));
h('ext:toggleSkill', (dir, enable) => { try { return ext.toggleSkill(dir, enable); } catch (e) { return { ok: false, error: e.message }; } });
h('ext:copySkill', (dir, dest) => { try { return ext.copySkill(dir, dest); } catch (e) { return { ok: false, error: e.message }; } });
h('shell:open', (p) => shell.openPath(p));
// Web links only (e.g. a repo's page on GitHub).
h('shell:external', (url) => (/^https?:\/\//i.test(url) ? shell.openExternal(url).then(() => ({ ok: true })) : { ok: false, error: 'not a web link' }));
// Open a local folder or file (at a line) in VS Code (its `code` command must be on PATH).
h('shell:code', (dir) => openCode(dir));
function openCode(dir, line) { return new Promise((resolve) => {
  if (!dir || /["\r\n%]/.test(dir)) return resolve({ ok: false, error: 'VS Code can\'t be given that path' });
  const p = require('child_process').spawn('code', line > 0 ? ['-g', `"${dir}:${+line}"`] : [`"${dir}"`], { shell: true, windowsHide: true, detached: true, stdio: 'ignore' });
  const t = setTimeout(() => resolve({ ok: true }), 5000);
  p.on('error', (e) => { clearTimeout(t); resolve({ ok: false, error: e.message }); });
  p.on('exit', (c) => { clearTimeout(t); resolve(c ? { ok: false, error: 'VS Code\'s "code" command was not found on PATH' } : { ok: true }); });
  p.unref();
}); }

h('fs:existingDirs', (dirs) => (dirs || []).filter((d) => { try { return fs.statSync(d).isDirectory(); } catch { return false; } }));
h('dialog:folder', async (start) => {
  const r = await dialog.showOpenDialog(win, { properties: ['openDirectory'], defaultPath: start });
  return r.canceled ? null : r.filePaths[0];
});
flow.on('event', (ev) => send('flow:event', ev));
h('flow:load', () => flow.load());
h('flow:links', () => flow.links());
h('flow:clear', () => flow.clear());
h('health:check', () => healthCheck());
h('usage:limits', () => limitsByProfile);
h('notifs:list', () => notifs);
h('notifs:read', (n) => markRead((x) => n == null || x.n === n || x.sid === n));
h('notifs:clear', () => { notifs.length = 0; store.save(); send('notifs', notifs); });

// Git for a session's folder (local or VPS).
const recOf = (id) => { const r = sessions.get(id); if (!r) throw new Error('no such session'); return r; };
// File explorer in the sidebar (src/main/files.js). Errors come back as { ok: false, error }.
const fileOp = (ch, fn) => h(`files:${ch}`, async (id, ...a) => {
  try { return (await fn(recOf(id), ...a)) || { ok: true }; } catch (e) { return { ok: false, error: e.message }; }
});
fileOp('list', async (rec, dirs) => ({ ok: true, dirs: await files.list(rec, dirs) }));
fileOp('move', (rec, rels, dest) => files.move(rec, rels, dest));
fileOp('rename', (rec, from, to) => files.rename(rec, from, to));
fileOp('copyIn', (rec, paths, dest) => files.copyIn(rec, paths, dest));
fileOp('create', (rec, dest, name, isDir) => files.create(rec, dest, name, isDir));
fileOp('remove', (rec, rels) => files.remove(rec, rels));
fileOp('reveal', (rec, rel) => { shell.showItemInFolder(files.abs(rec, rel)); });
fileOp('download', async (rec, rels) => {
  const r = await dialog.showOpenDialog(win, { title: 'Download to', properties: ['openDirectory', 'createDirectory'] });
  return r.canceled ? { ok: true, canceled: true } : { ...await files.download(rec, rels, r.filePaths[0]), folder: r.filePaths[0] };
});
// Paths printed in a terminal (src/main/paths.js).
h('paths:check', (id, spots) => paths.check(recOf(id), spots));
const pathOp = (ch, fn) => h(`paths:${ch}`, async (id, ...a) => { try { return await fn(...a); } catch (e) { return { ok: false, error: e.message }; } });
pathOp('open', (ref, line) => paths.open(ref, line));
pathOp('show', (p) => paths.show(p));
pathOp('code', (p, line) => paths.code(p, line));
// Drag local files out of the window as real files, so Explorer and other apps take them. Others can only
// copy them (Electron never offers a move), so dragging out never removes anything here.
let dragIcon = null;
ipcMain.on('files:drag', (e, id, rels) => {
  try {
    const rec = recOf(id);
    const list = rels.map((r) => files.abs(rec, r)).filter((p) => fs.existsSync(p));
    dragIcon ||= nativeImage.createFromPath(path.join(__dirname, '..', 'assets', 'icon.png')).resize({ width: 32 });
    if (list.length) e.sender.startDrag({ file: list[0], files: list, icon: dragIcon });
  } catch (err) { console.error('drag', err); }
  send('files:dragEnd');
});

h('git:status', (id) => git.status(recOf(id)));
h('git:diff', (id, file, opts) => git.diff(recOf(id), file, opts));
h('git:log', (id) => git.log(recOf(id)));
h('git:branches', (id) => git.branches(recOf(id)));
h('git:action', async (id, action, arg) => { const r = await git.action(recOf(id), action, arg); refreshGit(); return r; });
// Servers in Settings. Each answer has the settings as they are now.
const vpsAnswer = (r) => { sendVps(); return { ...r, settings: store.data.settings }; };
h('vps:save', ({ password, ...cfg }) => {
  // The password is kept encrypted (Windows DPAPI via safeStorage), never in plain text.
  const r = vps.save({ ...cfg, passwordEnc: password ? safeStorage.encryptString(password).toString('base64') : undefined });
  if (r.ok && r.changed) pollVps({ id: r.id, force: true });
  return vpsAnswer(r);
});
h('vps:default', (id) => { vps.makeDefault(id); return vpsAnswer({ ok: true }); });
h('vps:remove', async (id) => {
  const on = sessions.records().filter((s) => s.host === 'vps' && s.vpsId === id);
  if (on.length) return vpsAnswer({ ok: false, error: `Remove its sessions first: ${on.map((s) => s.name).join(', ')}` });
  if (vpsPerf.vps?.id === id) vpsPerf.stop();
  await github.leaveVps(vps.get(id));
  vps.remove(id);
  return vpsAnswer({ ok: true });
});
const server = (id) => (id ? vps.get(id) : vps.main());
h('vps:check', async (id) => { const v = server(id); if (!v) return { ok: false, state: 'off', error: 'No VPS is set up' }; const r = await v.check(); if (r.ok) v.startTail(); return r; });
h('vps:poll', (opts) => pollVps(opts));
h('vps:projects', (id) => server(id)?.listProjects() || []);
h('vps:perf', (on, id) => { if (on) vpsPerf.start(server(id)); else vpsPerf.stop(); });
h('git:inspect', (dir) => git.inspectLocal(dir));
h('team:join', (code) => {
  const c = decodeInvite(code);
  if (!c) return { ok: false, error: 'Not a valid invite code (it starts with at-team:).' };
  store.data.settings.teamCode = String(code).trim(); store.save(); team.restart();
  return { ok: true, user: c.user, url: c.url };
});
// Host a team on one of this user's servers (settings.teamVps): same steps as `atvps hub install` + `atvps hub invite NAME`.
const HUB_DIR = path.join(__dirname, '..', 'hub');
const validName = (n) => /^[a-z0-9_-]{1,24}$/i.test(n || '');
async function hubInvite(name) {
  if (!validName(name)) return { ok: false, error: 'Name: letters, digits, - or _ (max 24).' };
  const v = vps.get(store.data.settings.teamVps || 'vps'); // 'vps': teams from before there could be several
  const r = await v.run(`node ~/.aseat-hub/hub.js invite ${shq(name)}`);
  const code = r.stdout.trim().split('\n').pop();
  return r.code === 0 && code.startsWith('at-team:') ? { ok: true, code } : { ok: false, error: (r.stderr || r.stdout).trim() || 'invite failed (is the hub installed?)' };
}
h('team:host', async (name, port, vpsId) => {
  if (!validName(name)) return { ok: false, error: 'Your name: letters, digits, - or _ (max 24).' };
  const v = server(vpsId);
  if (!v) return { ok: false, error: 'No VPS is set up. Add one in Settings.' };
  const c = await v.check();
  if (!c.ok) return { ok: false, error: `VPS not reachable: ${c.error || c.state}` };
  const up = await v.run('mkdir -p ~/.aseat-hub && chmod 700 ~/.aseat-hub && cat > ~/.aseat-hub/hub.js',
    { input: fs.readFileSync(path.join(HUB_DIR, 'hub.js'), 'utf8') });
  if (up.code !== 0) return { ok: false, error: up.stderr.trim() || 'upload failed' };
  const inst = await v.run(`bash -s ${shq(String(port || 7433))}`,
    { input: fs.readFileSync(path.join(HUB_DIR, 'install.sh'), 'utf8').replace(/\r/g, ''), timeout: 60000 });
  if (inst.code !== 0) return { ok: false, error: (inst.stderr || inst.stdout).trim() };
  store.data.settings.teamVps = v.id; store.save();
  const inv = await hubInvite(name);
  if (!inv.ok) return inv;
  store.data.settings.teamCode = inv.code; store.data.settings.teamHost = true; store.save(); team.restart();
  return { ok: true, info: inst.stdout.trim() };
});
h('team:invite', (name) => hubInvite(name));
h('team:leave', () => { delete store.data.settings.teamCode; store.save(); team.restart(); return { ok: true }; });
h('team:state', () => ({ state: team.state, error: team.error, user: team.me(), url: team.cfg()?.url || null, board: team.board }));

// ---------- lifecycle ----------
app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });

app.whenReady().then(async () => {
  hooks.isLocal = (id) => sessions.get(id)?.host === 'local';
  hooks.listen();
  github.start();
  // Connect to the pty host first and pick up sessions that kept running while the app was closed.
  try {
    const hello = await ptyHost.connect();
    await sessions.reattachAll(hello);
  } catch (e) { console.error('pty host:', e); }
  ptyHost.on('disconnected', () => setTimeout(() => ptyHost.connect().catch(() => {}), 1000));
  createWindow();
  for (const ev of ['on-ac', 'on-battery']) powerMonitor.on(ev, updatePerf);
  setInterval(refreshGit, 10000);
  setInterval(updateAwake, 10000);
  codexUsage.start();
  namer.start();
  team.restart();
  refreshGit();
  pollVps();
  setInterval(() => pollVps({ maxAge: 30000 }), 60000);
});

app.on('window-all-closed', () => {
  // Default: agents keep running in the background pty host; reopening the app reattaches.
  sessions.shutdown(store.data.settings.keepRunning !== false);
  vps.stopTails();
  vpsPerf.stop();
  perf.active(false);
  team.stop();
  store.flush();
  app.quit();
});
