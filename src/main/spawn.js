// `atctl spawn`: an agent starts another session (Claude, Codex or a shell) to work for it.
// It is a normal session in the sidebar, marked with who started it. Rules:
// - never more rights than the caller has at that moment (see level()), never bypassPermissions, no extra args
// - a VPS session can only start sessions on the VPS; a PC session may start one there if the user lets
//   PC agents use the VPS (they have atvps for that already)
// - limits on how many a session can have open, and on spawned sessions spawning more
// - `atctl close` only works on sessions the caller spawned itself
const fs = require('fs');
const path = require('path');
const { resolveExe, clearExeCache, run, shq } = require('./util');
const replies = require('./replies');
const { bashPath } = require('./vps');

const MAX_CHILDREN = 4;   // open at once, per caller
const MAX_TOTAL = 12;     // open at once, all spawned sessions together
const MAX_DEPTH = 2;      // the user's session -> spawned -> spawned by that one
const MAX_PROMPT = 16000; // characters; a Windows command line holds 32k including our instructions
const SHELLS = ['powershell', 'cmd', 'bash'];

// What the caller may do without the user confirming it.
const PLAN = 0, ASK = 1, EDITS = 2, AUTO = 3, FULL = 4;
const CLAUDE_LEVEL = { plan: PLAN, acceptEdits: EDITS, auto: AUTO, bypassPermissions: FULL };
const CLAUDE_MODE = ['plan', 'default', 'acceptEdits', 'auto', 'acceptEdits'];
const CODEX_LEVEL = { 'read-only': ASK, 'workspace-write': EDITS, 'danger-full-access': FULL };

// Questions agents ask before their first prompt. Typing into those would answer them.
const STARTUP_QUESTION = /do you trust|trust this (folder|directory)|hooks? need|review hooks|sign in with|select login|log ?in to/i;
// Screen text without escape codes ("move right" is how full-screen apps draw spaces).
const plain = (s) => s.replace(/\x1b\[\d*C/g, ' ').replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, '').replace(/\x1b\[[0-9;?<>=]*[ -/]*[@-~]/g, '').replace(/\x1b./g, '').replace(/\s+/g, ' ');

const limited = (rec) => /--(disallowed-?tools|tools)\b/i.test(rec.extraArgs || '');
// Terminals have no sandbox and no permission prompts.
const shellOk = (rec, level) => level !== PLAN && !(rec.agent === 'codex' && level < FULL);

class Spawner {
  // publish: writes the session list atctl reads, so the new session is there when the caller looks.
  constructor({ store, sessions, vps, profiles, codexUsage, publish }) {
    Object.assign(this, { store, sessions, vps, profiles, codexUsage, publish });
    this.queue = Promise.resolve();
    this.mark = new Map(); // session id -> output offset where its last startup question was answered
    sessions.on('status', (id, status, _prev, detail) => {
      if (status === 'working' && detail === 'answered') this.mark.set(id, sessions._runtime(id).buf.end);
    });
  }

  _live(rec) { const rt = this.sessions.rt.get(rec.id); return !!(rt?.proc || rt?.starting) || rt?.status === 'reconnecting'; }

  // One at a time, so limits and unique names hold when a caller fires several at once.
  spawn(callerId, p) {
    const r = this.queue.then(() => this._spawn(callerId, p || {})).catch((e) => ({ ok: false, error: e.message || String(e) }));
    this.queue = r;
    return r;
  }

  async _spawn(callerId, p) {
    const no = (error) => ({ ok: false, error });
    const caller = this.sessions.get(callerId);
    if (!caller) return no('spawn only works inside an ASEAT session');
    const host = p.vps || caller.host === 'vps' ? 'vps' : 'local';
    let agent = String(p.agent || 'claude').toLowerCase();
    if (agent === 'shell') agent = host === 'vps' ? 'bash' : 'powershell';
    const agents = ['claude', 'codex', ...(host === 'vps' ? ['bash'] : ['powershell', 'cmd'])];
    if (!agents.includes(agent)) return no(`unknown agent "${agent}" for ${host === 'vps' ? 'the VPS' : 'this PC'} (use ${agents.join(', ')})`);
    const prompt = String(p.prompt || '').replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '').trim();
    if (prompt.length > MAX_PROMPT) return no(`the task is too long (${prompt.length} characters, max ${MAX_PROMPT}). Put the details in a file in the project and refer to it.`);
    const shell = SHELLS.includes(agent);
    if (shell && prompt.includes('\n')) return no('a shell takes one command line; put a longer script in a file');

    // Limits
    const spawned = this.sessions.records().filter((r) => r.spawnedBy && this._live(r));
    const mine = spawned.filter((r) => r.spawnedBy === callerId);
    if (mine.length >= MAX_CHILDREN) return no(`you already have ${mine.length} spawned sessions open (max ${MAX_CHILDREN}): ${mine.map((r) => r.name).join(', ')}. Reuse one with atctl send, or atctl close NAME.`);
    if (spawned.length >= MAX_TOTAL) return no(`${spawned.length} spawned sessions are already open in the app (max ${MAX_TOTAL})`);
    const depth = (caller.spawnDepth || 0) + 1;
    if (depth > MAX_DEPTH) return no('this session was itself started by a spawned session, so it can\'t spawn more. Do the work here, or ask the session that started you.');

    // Where
    if (host === 'vps' && caller.host === 'local' && (!this.vps.main() || this.store.data.settings.vpsAccess === false)) {
      return no('the user hasn\'t allowed PC sessions to use the VPS (Settings > VPS)');
    }
    // Which server: a VPS session stays on its own; a PC session may name one (--vps=NAME), else the default.
    let server = null;
    if (host === 'vps') {
      const named = typeof p.vps === 'string' && p.vps ? this.vps.find(p.vps) : undefined;
      if (named === null) return no(`no VPS called "${p.vps}" (there is: ${this.vps.hosts().map((v) => v.name).join(', ')})`);
      server = caller.host === 'vps' ? this.vps.of(caller) : named || this.vps.main();
      if (named && named !== server) return no('a session on a VPS can only start sessions on that same VPS');
      if (server.state !== 'ok') {
        const c = await server.check();
        if (!c.ok) return no(`VPS not reachable: ${c.error || c.state}`);
      }
      const cant = server.cant?.(agent);
      if (cant) return no(cant);
    }
    let cwd = p.dir || (caller.host === host ? caller.cwd : server.base());
    if (host === 'vps') {
      if (server.windows?.()) cwd = bashPath(cwd);
      if (!cwd.startsWith('/')) return no('--dir must be a full path on the VPS');
      cwd = path.posix.normalize(cwd);
      const t = await server.run(`cd ${shq(cwd)} && pwd -P`);
      if (t.code !== 0) return no(`folder not found on the VPS: ${cwd}`);
      cwd = t.stdout.trim() || cwd;
    } else {
      if (!path.isAbsolute(cwd)) cwd = path.resolve(caller.cwd, cwd);
      try { cwd = fs.realpathSync.native(cwd); if (!fs.statSync(cwd).isDirectory()) throw 0; } catch { return no(`folder not found: ${cwd}`); }
      clearExeCache();
      const exe = resolveExe(agent);
      if (!exe) return no(`${agent} is not installed (not found on PATH)`);
      if (prompt && !shell && /\.(cmd|bat)$/i.test(exe) && !npmEntry(exe)) return no(`can't pass a task to ${exe}; spawn without one, then use atctl send`);
    }

    // Rights
    if (limited(caller)) return no('this session was started with a restricted tool list, so it can\'t start others');
    let level = await this.level(caller);
    if (shell && !shellOk(caller, level)) return no('a shell would let this session run commands it isn\'t allowed to run itself; spawn claude or codex instead');
    // Edits are only pre-approved inside the caller's own folder, so elsewhere the new session asks.
    if (level > ASK && level < FULL && (host !== caller.host || !inside(cwd, [caller.cwd], host))) level = ASK;

    const name = this._name(p.name || `${agent}-${path.basename(cwd) || 'root'}`);
    const opts = { name, autoName: !p.name && !shell, agent, host, vpsId: server?.id, cwd, profileDir: this._profile(caller, agent, host),
      spawnedBy: caller.id, spawnedByName: caller.name, spawnDepth: depth };
    if (agent === 'claude') opts.permissionMode = CLAUDE_MODE[level];
    if (agent === 'codex') Object.assign(opts, { sandbox: level >= EDITS ? 'workspace-write' : 'read-only', sandboxNetwork: level === FULL });

    let tree = null;
    if (p.worktree) {
      const w = await this._worktree(server, cwd, name);
      if (!w.ok) return w;
      opts.cwd = tree = server?.windows?.() ? bashPath(w.dir) : w.dir;
    }
    if (prompt) {
      opts.firstPrompt = shell ? prompt : `[task from session "${caller.name}"]\n${prompt}\n\n(When you finish, end with a short summary: "${caller.name}" reads your last answer.)`;
    }
    server?.startTail();
    const rec = this.sessions.create(opts);
    const rt = this.sessions._runtime(rec.id);
    const banner = `\x1b[90m[started by session "${caller.name}"]\x1b[0m\r\n`;
    rt.buf.push(banner);
    if (!shell) this._watch(rec.id);
    else if (prompt) this._shellCommand(rec.id, prompt);
    await this.publish().catch(() => {});
    return { ok: true, id: rec.id, name, agent, host, vps: this.vps.label(rec), cwd: opts.cwd, worktree: tree, task: !!prompt,
      mode: agent === 'claude' ? opts.permissionMode : opts.sandbox || null };
  }

  // For atctl run (shells.js): may this session use a terminal? Throws if not.
  async checkShell(caller) {
    if (limited(caller)) throw new Error('this session was started with a restricted tool list, so it can\'t use terminals');
    if (!shellOk(caller, await this.level(caller))) throw new Error('a terminal would let this session run commands it isn\'t allowed to run itself (plan mode, or a sandboxed Codex)');
  }

  // The caller's current rights. The mode can change while it runs (Shift+Tab, /permissions), so read it
  // from the end of its conversation log; if that says nothing, assume it has to ask.
  async level(rec) {
    if (SHELLS.includes(rec.agent)) return ASK; // the user typing in a terminal
    const file = rec.transcriptPath || (rec.host === 'local' && this.codexUsage?.files.get(rec.id)?.file);
    let text = '';
    try {
      if (file && rec.host === 'vps') text = (await this.vps.of(rec).run(`tail -c ${replies.TAIL} ${shq(file)}`)).stdout;
      else if (file) text = replies.readTail(file);
    } catch {}
    const last = (re) => [...text.matchAll(re)].pop()?.[1];
    if (rec.agent === 'codex') {
      let mode = null;
      for (const line of text.split('\n')) {
        if (!line.includes('"turn_context"')) continue;
        try { const o = JSON.parse(line); if (o.type === 'turn_context') mode = o.payload?.sandbox_policy?.type || mode; } catch {}
      }
      return CODEX_LEVEL[mode] ?? ASK;
    }
    let mode = null;
    if (text.includes('"permissionMode"')) {
      for (const line of text.split('\n')) {
        if (!line.includes('"permissionMode"')) continue;
        try { mode = JSON.parse(line).permissionMode || mode; } catch {} // top level only: not text someone quoted
      }
    }
    return CLAUDE_LEVEL[mode || rec.permissionMode] ?? ASK;
  }

  _profile(caller, agent, host) {
    if (host === 'vps' || SHELLS.includes(agent)) return null;
    if (caller.agent === agent && caller.host === host) return caller.profileDir || null;
    const def = this.store.data.settings.defaultProfile;
    return def && this.profiles.get(def)?.agent === agent ? def : null;
  }

  // Unique, one line, and without "/" (atctl send user/NAME means a teammate).
  _name(want) {
    return this.sessions.uniqueName(want);
  }

  async _worktree(server, cwd, name) {
    const git = (...a) => (server ? server.run(`git -C ${shq(cwd)} ${a.map(shq).join(' ')}`, { timeout: 60000 }) : run('git', ['-C', cwd, ...a]));
    const top = await git('rev-parse', '--show-toplevel');
    if (top.code !== 0) return { ok: false, error: `--worktree needs a git repository: ${cwd}` };
    const slug = name.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/\.{2,}/g, '.').replace(/^[-.]+|[-.]+$/g, '') || 'spawned';
    const root = top.stdout.trim();
    let err = '';
    for (let i = 1; i <= 20; i++) { // left over from an earlier session with this name: take the next one
      const n = i === 1 ? slug : `${slug}-${i}`;
      const dir = (server ? path.posix : path).join(root, '.worktrees', n);
      const r = await git('worktree', 'add', dir, '-b', n);
      if (r.code === 0) return { ok: true, dir };
      err = r.stderr.trim();
      if (!/already exists|already checked out/i.test(err)) break;
    }
    return { ok: false, error: `couldn't create the worktree: ${err}` };
  }

  // ----- startup -----
  _asking(id) {
    const rt = this.sessions._runtime(id);
    const d = rt.buf.since(Math.max(this.mark.get(id) || 0, rt.buf.end - 8000)).data;
    return STARTUP_QUESTION.test(plain(d));
  }

  // The task is a start argument, so the agent runs it by itself once any startup question is answered.
  // This only keeps the status right meanwhile, since those questions (and a Codex whose hooks aren't
  // trusted yet) send no signal.
  _watch(id) {
    const since = Date.now();
    const timer = setInterval(() => {
      const rt = this.sessions.rt.get(id);
      if (!rt || !this.sessions.get(id) || Date.now() - since > 10 * 60000) return clearInterval(timer);
      if (rt.starting || !rt.proc) { if (['error', 'stopped'].includes(rt.status)) clearInterval(timer); return; }
      if (rt.status === 'needs') return; // the user has been told
      if (rt.status !== 'starting') { if (!rt.awaitingTask) clearInterval(timer); return; }
      const codex = this.sessions.get(id).agent === 'codex';
      const ran = Date.now() - (rt.startedAt || since), quiet = Date.now() - (rt.lastOutput || since);
      if (quiet > 1500 && ran > 3000 && this._asking(id)) this.sessions._setStatus(id, 'needs', 'startup question (e.g. trust this folder)');
      else if (codex && !rt.awaitingTask && quiet > 2000 && ran > 4000) this.sessions._setStatus(id, 'idle'); // at its prompt
      else if (codex && rt.awaitingTask && !rt.queuedSend && !rt.codexHooks && quiet < 1000 && ran > 15000) {
        rt.awaitingTask = false; this.sessions._setStatus(id, 'working');
      } else if (quiet > 30000 && ran > 30000 && !rt.queuedSend) {
        rt.awaitingTask = false;
        this.sessions._setStatus(id, rt.sessionStarted ? 'idle' : 'needs', rt.sessionStarted ? '' : 'hasn\'t started, please check');
      }
    }, 500);
    timer.unref?.();
  }

  _shellCommand(id, cmd) {
    const since = Date.now();
    const timer = setInterval(() => {
      const rt = this.sessions.rt.get(id);
      if (!rt || Date.now() - since > 60000) return clearInterval(timer);
      if (!rt.proc || !rt.lastOutput || Date.now() - rt.lastOutput < 700 || Date.now() - since < 1000) return;
      clearInterval(timer);
      this.sessions.typeAndSubmit(id, cmd);
    }, 100);
  }

  // atctl send to a session that is still starting: type the message once its prompt is there. The
  // session counts as busy until then, so `atctl wait` right after `atctl send` works.
  sendWhenReady(id, msg) {
    const rt = this.sessions._runtime(id);
    (rt.sendQueue ||= []).push(msg);
    if (rt.sendQueue.length > 1) return;
    rt.queuedSend = true;
    rt.awaitingTask = true;
    const codex = this.sessions.get(id).agent === 'codex'; // sends no signal before its first prompt
    const end = Date.now() + 10 * 60000;
    const timer = setInterval(() => {
      const r = this.sessions.rt.get(id);
      const stop = () => { clearInterval(timer); rt.sendQueue = null; rt.queuedSend = false; };
      if (!r || !this.sessions.get(id) || ['error', 'stopped'].includes(r.status) || Date.now() > end) { rt.awaitingTask = false; return stop(); }
      if (!r.proc || r.status === 'needs') return; // a startup question comes first
      const quiet = Date.now() - (r.lastOutput || 0), ran = Date.now() - (r.startedAt || Date.now());
      const ready = r.sessionStarted ? quiet > 1200 : codex ? ran > 4000 && quiet > 1200 : ran > 20000 && quiet > 8000; // last: no hooks at all
      if (!ready || (!r.sessionStarted && this._asking(id))) return;
      const text = rt.sendQueue.join(' ');
      stop();
      this.sessions.typeAndSubmit(id, text);
    }, 250);
  }

  // ----- atctl close -----
  async close(callerId, { to }) {
    const { rec, error } = this.sessions.lookup(to);
    if (!rec) return { ok: false, error };
    if (!rec.spawnedBy || rec.spawnedBy !== callerId) return { ok: false, error: `"${rec.name}" wasn't started by this session, so only the user can close it` };
    await this.sessions.remove(rec.id);
    await this.publish().catch(() => {});
    const tree = /[\\/]\.worktrees[\\/]/.test(rec.cwd || '') ? rec.cwd : null;
    return { ok: true, id: rec.id, to: rec.name, worktree: tree };
  }
}

// npm installs a .cmd wrapper, and cmd.exe can't pass on line breaks or % in arguments. This finds what
// the wrapper runs, so an agent can be started with its task directly. Returns { file, args } or null.
function npmEntry(cmd) {
  try {
    const m = /"%dp0%\\((?!node\.exe")[^"%]+\.(js|cjs|mjs|exe))"/i.exec(fs.readFileSync(cmd, 'utf8'));
    const target = m && path.join(path.dirname(cmd), m[1]);
    if (!target || !fs.existsSync(target)) return null;
    if (/exe$/i.test(m[2])) return { file: target, args: [] };
    const near = path.join(path.dirname(cmd), 'node.exe');
    const node = fs.existsSync(near) ? near : resolveExe('node');
    return node ? { file: node, args: [target] } : null;
  } catch { return null; }
}

function inside(dir, roots, host) {
  const p = host === 'vps' ? path.posix : path;
  const norm = (d) => { let x = p.resolve(d); if (host !== 'vps') { try { x = fs.realpathSync.native(x); } catch {} x = x.toLowerCase(); } return x; };
  return roots.filter(Boolean).some((r) => { const rel = p.relative(norm(r), norm(dir)); return !rel || (rel !== '..' && !rel.startsWith(`..${p.sep}`) && !p.isAbsolute(rel)); });
}

module.exports = { Spawner, npmEntry, STARTUP_QUESTION, plain, inside, MAX_CHILDREN, MAX_TOTAL, MAX_DEPTH, MAX_PROMPT };
