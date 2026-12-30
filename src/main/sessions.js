// SessionManager: starts, tracks and stops agent sessions (local ConPTY or VPS
// over ssh+tmux). Owns output buffers and status. The UI only renders.
const { EventEmitter } = require('events');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { vpsPrompt, peersPrompt, terminalPrompt, pathsPrompt, githubPrompt, todoPrompt } = require('./vps-prompt');
const { CodexBox, holds } = require('./composer');
// Plain terminals. 'bash' is the VPS shell (runs in tmux on the server like VPS agents, so it survives disconnects).
const AGENTS = ['claude', 'codex'];
// Rate limits are per account: Claude and Codex limits never share a key, and each profile has its own.
const limitsKey = (rec) => `${rec.agent === 'codex' ? 'codex:' : ''}${rec.profileDir || (rec.host === 'vps' ? rec.vpsId || 'vps' : 'default')}`;
const SHELLS = { powershell: { exe: 'powershell', args: ['-NoLogo'] }, cmd: { exe: 'cmd', args: [] }, bash: { exe: 'bash', args: ['-l'] } };
const BIN_DIR = path.join(__dirname, '..', '..', 'bin');
const { RingBuffer } = require('./ringbuffer');
const { npmEntry } = require('./spawn');
const { resolveExe, cleanEnv, shq } = require('./util');

// Status values: starting | idle | working | needs | done | error | exited | stopped | reconnecting
class SessionManager extends EventEmitter {
  constructor({ store, hooks, profiles, vps, host, github }) {
    super();
    this.store = store;
    this.host = host;         // pty host client (terminals live in a background process)
    this.hooks = hooks;       // builds per-session hook settings, emits hook events
    this.profiles = profiles; // resolves profile dir -> env
    this.vps = vps;           // ssh helpers, one per server (VpsPool)
    this.github = github;     // GitHub login for git inside sessions
    this.rt = new Map();      // id -> runtime { proc, buf, status, detail, unread, timer, pending, userKilled, retries }
    this.visible = new Set();
    for (const rec of this.records()) this._runtime(rec.id).status = 'stopped';
    setInterval(() => this._idleCheck(), 10000).unref?.();
  }

  records() { return this.store.data.sessions; }
  get(id) { return this.records().find((r) => r.id === id); }

  // A session by id, name, or a name it had before (names change with the work, see namer.js).
  // Returns { rec } or { error }: with several candidates it's better to ask than to pick the wrong one.
  lookup(q) {
    const want = String(q ?? '').toLowerCase(), byId = this.get(q);
    if (byId) return { rec: byId };
    const hits = this.records().filter((r) => r.name.toLowerCase() === want || r.aliases?.some((a) => a.toLowerCase() === want));
    if (hits.length === 1) return { rec: hits[0] };
    if (!hits.length) return { error: `no session named "${q}"` };
    return { error: `"${q}" fits ${hits.length} sessions. Use an id: ${hits.map((r) => `${r.id} ("${r.name}" in ${r.cwd})`).join(', ')}` };
  }

  // Free name in one line, without "/" (atctl send user/NAME means a teammate).
  uniqueName(want, exceptId = null) {
    let base = String(want).replace(/[\x00-\x1f\x7f/\\"]+/g, ' ').replace(/\s+/g, ' ').trim();
    if (base.length > 40) base = base.slice(0, 41).replace(/\s+\S*$/, '').slice(0, 40).trim(); // cut between words
    base ||= 'session';
    const taken = new Set(this.records().filter((r) => r.id !== exceptId).flatMap((r) => [r.id, r.name.toLowerCase(), ...(r.aliases || []).map((a) => a.toLowerCase())]));
    let name = base;
    for (let i = 2; taken.has(name.toLowerCase()); i++) name = `${base}-${i}`;
    return name;
  }

  // Does ASEAT pick this session's name? Records from before this existed: yes if it's just called
  // after a folder it's in.
  autoNamed(rec) {
    if (!rec || !AGENTS.includes(rec.agent)) return false;
    return rec.autoName ?? String(rec.cwd || '').toLowerCase().split(/[\\/]/).includes(rec.name.toLowerCase());
  }

  // Automatic naming for one session. Off keeps the name it has now; on names it again right away.
  setAutoName(id, on) {
    const rec = this.get(id);
    if (!rec || !AGENTS.includes(rec.agent)) return;
    this.update(id, { autoName: !!on });
    if (on) this.emit('autoname', id);
  }

  // auto: by namer.js. Otherwise by the user, which sticks; an empty name hands it back to namer.js.
  rename(id, name, auto = false) {
    const rec = this.get(id);
    if (!rec) return;
    if (!auto && !String(name).trim()) return this.setAutoName(id, true);
    const old = rec.name, next = auto ? this.uniqueName(name, id) : String(name).trim();
    if (!auto) for (const r of this.records()) if (r.id !== id && r.aliases) r.aliases = r.aliases.filter((a) => a.toLowerCase() !== next.toLowerCase());
    const aliases = next === old ? rec.aliases || [] : [...(rec.aliases || []), old].filter((a, i, l) => a !== next && l.indexOf(a) === i).slice(-10);
    this.update(id, { name: next, aliases, autoName: auto });
    if (next !== old) this.emit('renamed', id, next);
  }

  _runtime(id) {
    if (!this.rt.has(id)) {
      this.rt.set(id, { proc: null, buf: new RingBuffer(), status: 'stopped', detail: '', unread: false,
        timer: null, pending: '', userKilled: false, retries: 0, lastActivity: Date.now(),
        usage: this.store.data.usage?.[id] || null }); // last known usage survives app restarts
    }
    return this.rt.get(id);
  }

  // Snapshot for the UI.
  list() {
    return this.records().map((r) => {
      const rt = this._runtime(r.id);
      return { ...r, status: rt.status, detail: rt.detail, unread: rt.unread, running: !!rt.proc,
        lastActivity: rt.lastActivity, usage: rt.usage || null, resumable: this.canResume(r),
        spawnedByName: this.get(r.spawnedBy)?.name || r.spawnedByName, autoNamed: this.autoNamed(r), task: rt.task || null, conflicts: this.conflicts(r.id) };
    });
  }
  _changed() { this.emit('changed', this.list()); }

  create(opts) {
    const rec = {
      id: crypto.randomBytes(4).toString('hex'),
      name: opts.name || 'session',
      autoName: !!opts.autoName, // named after its work (namer.js) until the user names it
      agent: opts.agent || 'claude',
      host: opts.host || 'local',
      ...(opts.host === 'vps' ? { vpsId: opts.vpsId || this.vps.main()?.id || 'vps' } : {}), // which server
      cwd: opts.cwd,
      profileDir: opts.profileDir || null,
      worktree: opts.worktree || null,
      permissionMode: opts.permissionMode || null,
      extraArgs: opts.extraArgs || '',
      agentSessionId: null, // claude session id (from hooks), used for --resume
      branch: null,
      createdAt: new Date().toISOString(),
    };
    // Started by another session (spawn.js): who, and the sandbox a Codex gets. Opened from the history
    // (history.js): its conversation too.
    for (const k of ['spawnedBy', 'spawnedByName', 'spawnDepth', 'sandbox', 'sandboxNetwork', 'agentSessionId', 'transcriptPath', 'teamPrivate', 'managedBy', 'mapGroup']) if (opts[k] != null) rec[k] = opts[k];
    this.records().push(rec);
    // Its task. Given once, on the first launch; "awaiting" keeps the status at "starting" until it begins.
    if (opts.firstPrompt && AGENTS.includes(rec.agent)) Object.assign(this._runtime(rec.id), { firstPrompt: opts.firstPrompt, awaitingTask: true });
    this.store.save();
    this.start(rec.id, opts.cols, opts.rows, { resume: !!opts.resume });
    return rec;
  }

  update(id, patch) {
    const rec = this.get(id);
    if (!rec) return;
    Object.assign(rec, patch);
    this.store.save();
    this._changed();
  }

  // Extra instructions for agents: plain-text math, clickable paths, other sessions (atctl), and for local sessions
  // direct VPS access (atvps on PATH + instructions). Sets the VPS env vars too.
  _instructions(rec, env) {
    const st = this.store.data.settings;
    const extra = [terminalPrompt(), pathsPrompt(rec.host), peersPrompt(!!st.teamCode), todoPrompt()]; // VPS sessions get atctl too (installed in ~/.aseat/bin)
    const servers = rec.host === 'local' && st.vpsAccess !== false ? [...this.vps.configs()].sort((a, b) => (a.kind === 'windows') - (b.kind === 'windows')) : []; // the default first
    if (servers.length) {
      extra.push(vpsPrompt(servers));
      const key = (c) => (c.key || '').replace(/\\/g, '/');
      Object.assign(env, { AT_VPS_HOST: servers[0].host, AT_VPS_KEY: key(servers[0]), AT_VPS_BASE: servers[0].baseDir });
      servers.forEach((c, i) => { env[`AT_VPS_${i + 1}`] = [c.name, c.host, key(c), c.baseDir, c.kind || 'linux'].join('|'); }); // for atvps --on NAME
    }
    const gh = this.github?.state();
    if (gh?.connected && (rec.host === 'local' || (gh.vps && !this.vps.of(rec).windows()))) extra.push(githubPrompt(gh));
    return extra.join('\n\n');
  }

  // Build the command line for a session. resume=true continues the saved conversation.
  _command(rec, resume) {
    const args = [];
    const env = { AT_SESSION_ID: rec.id };
    if (rec.agent === 'claude') {
      if (resume && rec.agentSessionId) args.push('--resume', rec.agentSessionId);
      else if (rec.worktree && rec.host === 'local') args.push('-w', rec.worktree);
      if (rec.permissionMode) args.push('--permission-mode', rec.permissionMode);
      const settings = this.hooks.settingsArg(rec);
      if (settings) args.push('--settings', settings);
      Object.assign(env, this.profiles.envFor(rec.profileDir, 'claude'));
      const userLine = rec.host === 'local' && this.hooks.userStatusLine(rec.profileDir);
      if (userLine) env.AT_USER_STATUSLINE = userLine;
      args.push('--append-system-prompt', this._instructions(rec, env));
    } else if (rec.agent === 'codex') {
      // Resume this session's own conversation (--last would pick whichever Codex ran last, anywhere).
      if (resume) args.push('resume', rec.agentSessionId || '--last');
      args.push(...this.hooks.codexArgs(rec));
      if (rec.sandbox) {
        args.push('-c', `sandbox_mode='${rec.sandbox}'`, '-c', "approval_policy='on-request'");
        if (rec.sandbox === 'workspace-write') args.push('-c', `sandbox_workspace_write.network_access=${!!rec.sandboxNetwork}`);
      }
      // The same instructions Claude gets, as Codex developer instructions.
      args.push('-c', `developer_instructions=${tomlString(this._instructions(rec, env))}`);
      Object.assign(env, this.profiles.envFor(rec.profileDir, 'codex'));
    }
    if (SHELLS[rec.agent]) return { exe: SHELLS[rec.agent].exe, args: [...SHELLS[rec.agent].args], env };
    if (rec.extraArgs) args.push(...splitArgs(rec.extraArgs));
    return { exe: rec.agent, args, env };
  }

  // A claude conversation is only saved after its first message. Resume only if the transcript exists.
  canResume(rec) {
    if (!AGENTS.includes(rec.agent) || !rec.agentSessionId) return false;
    if (rec.agent === 'codex') return true; // id comes from Codex's own conversation log, so it exists
    if (rec.host === 'vps') return true; // can't cheaply check; claude reports if it's missing
    return !!rec.transcriptPath && fs.existsSync(rec.transcriptPath);
  }

  // For a VPS session canResume says yes to: true if its conversation is known not to be there.
  async goneOnVps(rec) {
    if (rec.agent !== 'claude' || !rec.transcriptPath) return false;
    const r = await this.vps.of(rec).run(`test -e ${shq(rec.transcriptPath)} && echo yes || echo no`).catch(() => null);
    return r?.code === 0 && r.stdout.trim() === 'no';
  }

  async start(id, cols, rows, { resume = false } = {}) {
    const rec = this.get(id);
    const rt = this._runtime(id);
    if (!rec || rt.proc || rt.starting) return;
    if (resume && rec.agent === 'claude' && !this.canResume(rec)) {
      resume = false;
      const note = '\r\n\x1b[33m[no saved conversation to resume (no message was sent), starting fresh]\x1b[0m\r\n';
      rt.buf.push(note);
      if (this.visible.has(id)) this.emit('data', id, note, rt.buf.end);
    }
    // Remember the pane's size; resizes that arrive while we prepare (VPS: a few seconds of ssh)
    // update rt.cols/rows, and the spawn below uses the latest values.
    if (cols) rt.cols = cols;
    if (rows) rt.rows = rows;
    rt.userKilled = false;
    if (rec.host === 'vps' && rec.agent !== 'claude') await this.vps.of(rec).installAtctl().catch(() => {});
    if (rec.host === 'vps' && rec.agent === 'claude') {
      rt.starting = true;
      this._setStatus(id, 'starting', 'preparing VPS');
      const ok = await this.vps.of(rec).prepareSession(rec).catch(() => false);
      rt.starting = false;
      if (!ok) { this._setStatus(id, 'error', `can't reach VPS (${this.vps.of(rec).host()})`); return; }
    }
    const { exe, args, env } = this._command(rec, resume);
    const task = !resume && rt.firstPrompt;
    if (task && rec.host === 'vps') { // as a file: tmux and ssh limit how long a command can be
      rt.starting = true;
      const r = await this.vps.of(rec).run(`umask 077; mkdir -p ~/.aseat && cat > ~/.aseat/${rec.id}.task`, { input: task });
      rt.starting = false;
      if (r.code !== 0) { this._setStatus(id, 'error', `can't reach VPS (${this.vps.of(rec).host()})`); return; }
    }
    let file, fargs, cwd, fenv;

    if (rec.host === 'vps') {
      // ssh -t vps "tmux new -A -s at-<id> -c <dir> '<env> claude ...'"  (-A: attach if it already exists)
      env.AT_REMOTE = '1';
      // git: include ~/.aseat/github/gitconfig, which exists only while GitHub is connected for the VPS.
      const inner = 'PATH="$HOME/.aseat/github/bin:$HOME/.aseat/bin:$PATH" GIT_CONFIG_PARAMETERS="\'include.path=$HOME/.aseat/github/gitconfig\'" ' + ['env', ...Object.entries(env).map(([k, v]) => `${k}=${shq(v)}`), exe, ...args.map(shq)].join(' ') +
        (task ? ` "$(cat ~/.aseat/${rec.id}.task; rm -f ~/.aseat/${rec.id}.task)"` : '');
      const tmux = `tmux new-session -A -s at-${rec.id} -c ${shq(rec.cwd)} ${shq(inner)}` +
        ` \\; set-option -t at-${rec.id} mouse on \\; set-option -t at-${rec.id} status off` +
        ' \\; set-option -s focus-events on' + // Claude Code uses focus events (and warns without them)
        ' \\; set-option -s set-clipboard on'; // programs in it can copy to the PC's clipboard (setupRemoteCopy in app.js)
      file = resolveExe('ssh');
      const server = this.vps.of(rec);
      let launch = tmux;
      if (server.windows()) {
        rt.starting = true;
        launch = await server.winLaunch(rec, { exe, args, env, task }).catch(() => null);
        rt.starting = false;
        if (!launch) { this._setStatus(id, 'error', `can't reach VPS (${server.host()})`); return; }
      }
      fargs = ['-t', ...server.sshArgs(), launch];
      cwd = process.env.USERPROFILE;
      fenv = this.vps.of(rec).sshEnv({ ...cleanEnv(), TERM: 'xterm-256color' });
    } else {
      const resolved = resolveExe(exe);
      if (!resolved) { this._setStatus(id, 'error', `${exe} not found on PATH`); return; }
      const direct = task && /\.(cmd|bat)$/i.test(resolved) && npmEntry(resolved); // cmd.exe would mangle the task
      if (task) args.push(task);
      if (direct) { file = direct.file; fargs = [...direct.args, ...args]; }
      else if (/\.(cmd|bat)$/i.test(resolved)) { file = 'cmd.exe'; fargs = ['/d', '/s', '/c', resolved, ...args]; }
      else { file = resolved; fargs = args; }
      cwd = rec.cwd;
      fenv = { ...cleanEnv(), COLORTERM: 'truecolor', TERM: 'xterm-256color', ...env };
      if (!fenv.CLAUDE_CONFIG_DIR) delete fenv.CLAUDE_CONFIG_DIR;
      // Put bin/ (atvps) first on PATH. Windows env keys are case-insensitive: reuse the existing key ("Path").
      const pathKey = Object.keys(fenv).find((k) => k.toLowerCase() === 'path') || 'PATH';
      fenv[pathKey] = `${this.github ? this.github.binDir() + ';' : ''}${BIN_DIR};${fenv[pathKey] || ''}`;
      if (this.github) Object.assign(fenv, this.github.sessionEnv(fenv));
    }

    // Terminals live in the pty host (a background process) so they survive the app closing.
    let proc;
    rt.starting = true;
    try {
      cols = rt.cols || 120; rows = rt.rows || 30;
      proc = await this.host.spawn(id, file, fargs, { cols, rows, cwd, env: fenv });
    } catch (e) {
      rt.starting = false;
      this._setStatus(id, 'error', String(e.message || e));
      return;
    }
    rt.starting = false;
    if (task) rt.firstPrompt = null;
    this._wire(id, proc, [file, ...fargs].join(' '));
    rt.startedAt = Date.now(); // codex-usage matches the conversation log started after this
    // The pane may have been resized while the spawn was in flight: catch up, or the remote
    // side (tmux on the VPS) keeps drawing for the old width and the screen wraps into a mess.
    if (rt.cols && rt.rows && (rt.cols !== cols || rt.rows !== rows)) this.resize(id, rt.cols, rt.rows);
    this._setStatus(id, SHELLS[rec.agent] ? 'idle' : 'starting', SHELLS[rec.agent] ? 'shell' : ''); // shells send no hooks
  }

  _wire(id, proc, launch) {
    const rt = this._runtime(id);
    rt.proc = proc;
    if (launch) rt.launch = launch;
    proc.onData((d) => this._onData(id, d));
    proc.onExit(({ exitCode }) => this._onExit(id, exitCode));
  }

  // After the app (re)starts: pick up terminals that kept running in the pty host.
  async reattachAll(hello) {
    const saved = this.store.data.lastStatus || {};
    for (const p of hello.ptys) {
      const rec = this.get(p.id);
      if (!rec) { this.host.forget(p.id); continue; }
      const rt = this._runtime(p.id);
      const { proxy, data } = await this.host.reattach(p.id, p.pid);
      rt.buf = new RingBuffer();
      if (data) rt.buf.push(data);
      if (p.cols) { rt.cols = p.cols; rt.rows = p.rows; proxy.size = `${p.cols}x${p.rows}`; }
      if (p.alive) {
        this._wire(p.id, proxy);
        const last = saved[p.id];
        // Restoring the saved status isn't news: no popup, chime or feed entry.
        this._setStatus(p.id, last?.status && last.status !== 'stopped' ? last.status : 'idle', last?.detail || '', { quiet: true });
      } else {
        this.host.forget(p.id);
        this.host.procs.delete(p.id);
        rt.buf.push(`\r\n\x1b[90m[process exited with code ${p.code} while the app was closed]\x1b[0m\r\n`);
        this._setStatus(p.id, p.code === 0 ? 'stopped' : 'error', p.code ? `exit ${p.code}` : '');
      }
    }
  }

  _onData(id, d) {
    const rt = this._runtime(id);
    rt.lastOutput = Date.now();
    rt.buf.push(d);
    if (!this.visible.has(id)) return; // hidden panes: buffer only, no IPC
    rt.pending += d;
    if (!rt.timer) {
      rt.timer = setTimeout(() => {
        const data = rt.pending; rt.pending = ''; rt.timer = null;
        this.emit('data', id, data, rt.buf.end);
      }, 16);
    }
  }

  _onExit(id, code) {
    const rt = this._runtime(id);
    const rec = this.get(id);
    rt.proc = null;
    if (rt.timer) { clearTimeout(rt.timer); rt.timer = null; this.emit('data', id, rt.pending, rt.buf.end); rt.pending = ''; }
    const msg = `\r\n\x1b[90m[process exited with code ${code}]\x1b[0m\r\n`;
    rt.buf.push(msg);
    if (this.visible.has(id)) this.emit('data', id, msg, rt.buf.end);
    if (!rec) return;

    // VPS: a dropped connection is not the end. If tmux still has the session, reattach with backoff.
    if (rec.host === 'vps' && !rt.userKilled) { this._reconnect(id); return; }
    rt.sessionStarted = false;
    this._setStatus(id, code === 0 || rt.userKilled ? 'stopped' : 'error', code ? `exit ${code}` : '');
  }

  _reconnect(id) {
    const rt = this._runtime(id);
    this._setStatus(id, 'reconnecting', 'connection lost, retrying');
    const delay = Math.min(30000, 1000 * 2 ** rt.retries++);
    setTimeout(async () => {
      const rec = this.get(id);
      if (rt.userKilled || rt.proc || rt.starting || rt.restarting || !rec) return;
      const alive = await this.vps.of(rec).tmuxAlive(`at-${id}`);
      if (alive === true) this.start(id);                       // reattach
      else if (alive === false) this._setStatus(id, 'stopped', 'agent ended on VPS');
      else this._reconnect(id);                                 // VPS unreachable: keep trying
    }, delay);
  }

  _setStatus(id, status, detail = '', { quiet = false } = {}) {
    const rt = this._runtime(id);
    const prev = rt.status;
    rt.status = status;
    rt.detail = detail;
    rt.lastActivity = Date.now();
    if (status === 'starting' || status === 'idle') rt.retries = 0;
    if ((status === 'needs' || status === 'done') && !this.visible.has(id)) rt.unread = true;
    if (prev !== status || detail) this.emit('status', id, status, prev, detail, quiet);
    (this.store.data.lastStatus ||= {})[id] = { status, detail };
    this.store.save();
    this._changed();
  }

  // Hook events (from hooks.js) -> status. Claude event names; codex mapped by hooks.js.
  // Files edited by a session (from PostToolUse), for cross-session conflict warnings.
  _touch(id, file) {
    const rt = this._runtime(id);
    rt.touched ||= new Map();
    const key = path.resolve(file).toLowerCase();
    rt.touched.delete(key);
    rt.touched.set(key, { file, ts: Date.now() });
    if (rt.touched.size > 200) rt.touched.delete(rt.touched.keys().next().value);
    return key;
  }

  // Other sessions that edited the same file within the last 3 hours.
  _sharers(id, key) {
    const out = [];
    const since = Date.now() - 3 * 3600e3;
    for (const [oid, ort] of this.rt) {
      if (oid === id || !this.get(oid)) continue;
      const t = ort.touched?.get(key);
      if (t && t.ts > since) out.push(this.get(oid));
    }
    return out;
  }

  // For the sidebar: names of sessions sharing edited files with this one.
  conflicts(id) {
    const rt = this._runtime(id);
    const names = new Set();
    const since = Date.now() - 3 * 3600e3;
    for (const [key, t] of rt.touched || []) {
      if (t.ts < since) continue;
      for (const o of this._sharers(id, key)) names.add(o.name);
    }
    return [...names];
  }

  // Repo-relative paths (posix) this session edited in the last 3 hours, newest first (for team presence).
  recentFiles(id, top, max = 30) {
    const rt = this._runtime(id);
    if (!rt.touched || !top) return [];
    const since = Date.now() - 3 * 3600e3, out = [];
    for (const t of [...rt.touched.values()].reverse()) {
      if (t.ts < since || out.length >= max) break;
      const rel = path.relative(top, t.file);
      if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) out.push(rel.replace(/\\/g, '/'));
    }
    return out;
  }

  onHook(id, event, p = {}, ts = Date.now(), reply = () => {}) {
    const rec = this.get(id);
    if (!rec) return;
    if (event === 'Status') {   // usage data from the status line, not a state change
      const rt = this._runtime(id);
      rt.usage = { ...p, at: Date.now() };
      (this.store.data.usage ||= {})[id] = rt.usage; // saved with the next store write (and on quit)
      if (p.session_id && AGENTS.includes(rec.agent) && p.session_id !== rec.agentSessionId) this.update(id, { agentSessionId: p.session_id });
      this.emit('usage', id, rt.usage, limitsKey(rec));
      return;
    }
    if (rec.agent === 'codex') {
      // notify also fires for Codex's internal side threads (e.g. naming the conversation), which
      // looked like a false "done" with the wrong conversation id. Use it only while hooks don't run.
      const rt0 = this._runtime(id);
      if (!event.startsWith('codex-')) rt0.codexHooks = true;
      else if (rt0.codexHooks) return;
    }
    const patch = {};
    if (p.session_id && AGENTS.includes(rec.agent) && p.session_id !== rec.agentSessionId) patch.agentSessionId = p.session_id;
    if (p.transcript_path && p.transcript_path !== rec.transcriptPath) patch.transcriptPath = p.transcript_path;
    if (p.cwd && rec.host === 'local' && p.cwd !== rec.cwd) {
      patch.cwd = p.cwd;
      const rt0 = this._runtime(id); // paths it printed before moving were relative to the old folder
      rt0.oldDirs = [rec.cwd, ...(rt0.oldDirs || []).filter((d) => d !== rec.cwd && d !== p.cwd)].slice(0, 8);
    }
    if (Object.keys(patch).length) this.update(id, patch);

    // Team hints (main.js sets this.teamHints): a few lines at session start, a note on shared files.
    // They return null unless a teammate is active in the same repo, so they cost no tokens otherwise.
    const notes = [];
    if (event === 'SessionStart' && this.teamHints) { const t = this.teamHints(rec, 'start'); if (t) notes.push(t); }
    // Claude also reports its own background-task notices as prompts; those aren't the message typeAndSubmit waits for.
    if (event === 'UserPromptSubmit' && !/^\s*<task-notification>/.test(p.prompt || '')) this._runtime(id).submitSeen = true;
    if (event === 'UserPromptSubmit' && p.prompt) this._runtime(id).task = p.prompt.replace(/\s+/g, ' ').slice(0, 160);
    if (event === 'PostToolUse' && p.file_path && rec.host === 'local') {
      const key = this._touch(id, p.file_path);
      const others = this._sharers(id, key);
      const rt0 = this._runtime(id);
      rt0.warned ||= new Set();
      const fresh = others.filter((o) => !rt0.warned.has(`${key}|${o.id}`));
      if (fresh.length) {
        fresh.forEach((o) => rt0.warned.add(`${key}|${o.id}`));
        const names = fresh.map((o) => `"${o.name}"`).join(', ');
        notes.push(`ASEAT: session ${names} also edited ${path.basename(p.file_path)} in the last few hours. ` +
          `Make sure you aren't overwriting its work (check \`atctl show ${fresh[0].name}\` or git diff).`);
        this._changed();
      }
      const t = this.teamHints?.(rec, 'file', p.file_path);
      if (t) notes.push(t);
    }
    if (notes.length) reply({ context: notes.join('\n') });

    // Each hook is its own process, so a late PostToolUse can arrive after Stop.
    // Apply status only from events fired at or after the last applied one.
    const rt = this._runtime(id);
    // Claude's "waiting for permission" notification comes ~6 s after the prompt; if the user
    // already answered, it's stale.
    if (event === 'Notification' && p.notification_type === 'permission_prompt' && rt.answeredAt && Date.now() - rt.answeredAt < 15000) return;
    if (event !== 'SessionStart' && rt.lastHookTs && ts < rt.lastHookTs) return;
    rt.lastHookTs = ts;
    if (event === 'SessionStart') rt.sessionStarted = true;
    else if (event !== 'Notification') rt.awaitingTask = false;

    switch (event) {
      case 'SessionStart': if (p.source !== 'compact') this._setStatus(id, rt.awaitingTask ? 'starting' : 'idle'); break; // compaction can happen mid-turn
      case 'UserPromptSubmit':
      case 'PreToolUse':
      case 'PostToolUse': this._setStatus(id, 'working', p.tool_name || ''); break;
      // SubagentStop can fire after the turn ended (background/internal subagents finishing).
      // It never means the main agent is working again, and treating it so made the idle
      // fallback send a second, false "Done" notification ~45 s later.
      case 'SubagentStop': break;
      case 'PermissionRequest': this._setStatus(id, 'needs', `permission: ${p.tool_name || 'tool'}`); break;
      case 'Notification':
        if (p.notification_type === 'idle_prompt') { if (this._runtime(id).status !== 'done') this._setStatus(id, 'done', ''); }
        else this._setStatus(id, 'needs', (p.message || 'needs input').slice(0, 120));
        break;
      case 'Stop': this._setStatus(id, 'done', ''); break;
      case 'Interrupt': this._setStatus(id, 'idle'); break; // codex: the user stopped it, so no alert
      case 'SessionEnd': break; // pty exit handles it
      case 'codex-turn-complete': this._setStatus(id, 'done', ''); break;
      case 'codex-approval': this._setStatus(id, 'needs', 'approval requested'); break;
    }
  }

  input(id, data) {
    const rt = this._runtime(id);
    if (!rt.proc) return;
    rt.proc.write(data);
    // Answering a question/permission (Enter or Esc) doesn't always produce a hook,
    // so treat it as "working again"; later hooks or the idle check correct it.
    // Codex approvals are also answered with a single key (y, p).
    if (rt.status === 'needs' && (/[\r\x1b]/.test(data) || (this.get(id)?.agent === 'codex' && /^[yp]$/.test(data)))) {
      rt.lastHookTs = Date.now();
      rt.answeredAt = Date.now();
      this._setStatus(id, 'working', 'answered');
    }
  }

  // Type a message into an agent and submit it. Enter goes separately so the message isn't one paste.
  // Codex: see _enterCodex. Others: wait until the screen has stopped changing, press Enter, and if no
  // UserPromptSubmit hook follows, press it again (Enter on an empty prompt does nothing).
  // A busy Claude sometimes swallows the first Enter, and the message then sat in its prompt until the
  // next one arrived. It fires the hook for queued messages too, so it's retried while working as well.
  // An open permission prompt or question would take the text and the Enter as its answer, so the
  // message is held until the user has answered it. submit = false: type it without pressing Enter.
  typeAndSubmit(id, text, submit = true) {
    const rt = this._runtime(id), proc = rt.proc;
    if (!proc) return;
    if (!rt.held && !this._mayBeAsking(id)) return this._type(id, text, submit);
    if (rt.held?.proc === proc) { rt.held.texts.push(text); rt.held.submit ||= submit; return; }
    const held = rt.held = { proc, texts: [text], submit };
    const timer = setInterval(() => {
      const gone = rt.proc !== proc || rt.held !== held;
      if (!gone && this._mayBeAsking(id)) return;
      clearInterval(timer);
      if (rt.held === held) rt.held = null;
      if (!gone) this._type(id, held.texts.join(' '), held.submit);
    }, 250);
    timer.unref?.();
  }

  // A prompt is open, or one may be about to show: PreToolUse comes just before it, PermissionRequest slightly after.
  _mayBeAsking(id) {
    const rt = this._runtime(id);
    return AGENTS.includes(this.get(id)?.agent) && (rt.status === 'needs' || Date.now() - (rt.lastHookTs || 0) < 1000);
  }

  _type(id, text, submit) {
    const rt = this._runtime(id);
    if (!submit) return this.input(id, text);
    const agent = this.get(id)?.agent, codex = agent === 'codex';
    // Shells have no hooks: never retry. A busy Codex may take the message as a steer with no hook.
    const retry = agent === 'claude' || (codex && rt.status !== 'working');
    const quiet = codex ? 350 : 150, minWait = codex ? 600 : 150;
    const cap = Math.min(10000, 1500 + text.length * 3); // a working agent's spinner never goes quiet
    const start = Date.now();
    const token = (rt.submitToken = (rt.submitToken || 0) + 1);
    rt.submitSeen = false;
    this.input(id, text);
    const enter = (tries, again = false) => {
      if (rt.submitToken !== token || !rt.proc || rt.submitSeen) return;
      if (this._mayBeAsking(id)) { // it opened after the text was typed
        if (!again || Date.now() - start < 10 * 60000) setTimeout(() => enter(tries, again), 500);
        return;
      }
      this.input(id, '\r');
      if (tries > 0 && retry) setTimeout(() => enter(tries - 1, true), 2500);
    };
    const tick = () => {
      if (rt.submitToken !== token || !rt.proc) return;
      const now = Date.now();
      const settled = now - start >= minWait && now - (rt.lastOutput || 0) >= quiet;
      if (settled || now - start >= cap) enter(2);
      else setTimeout(tick, 50);
    };
    const byTime = () => setTimeout(tick, Math.min(minWait, 150));
    if (codex) this._enterCodex(id, text, token, byTime); else byTime();
  }

  // Codex takes fast typing as a paste, and an Enter that arrives while it is still reading becomes part
  // of it. On a busy PC that took over 5 s, with nothing on the screen meanwhile. So wait until the whole
  // message is in its prompt box, press Enter, and again for as long as the message stays there. That
  // also works while Codex is busy (a queued message sends no hook), and an open approval has no box.
  // If the prompt box can't be read, byTime() goes by timing instead.
  async _enterCodex(id, text, token, byTime) { // the text has just been typed
    const rt = this._runtime(id), proc = rt.proc;
    const mine = () => rt.submitToken === token && rt.proc === proc;
    const start = Date.now(), screen = new CodexBox(rt);
    let read = false, landed = 0, gone = 0, enters = 0, pressed = 0;
    try {
      while (mine() && Date.now() - start < 10 * 60000) {
        await new Promise((r) => setTimeout(r, 400));
        const box = await screen.read();
        if (!mine()) return;
        if (box == null) {
          if (box === undefined && !read && Date.now() - start > 1500 && !this._mayBeAsking(id)) return byTime();
          landed = gone = 0;
          continue;
        }
        read = true;
        if (!holds(box, text)) {
          landed = 0;
          // Taken once it has left the box (seen twice: the screen may be half drawn).
          if ((enters || rt.submitSeen) && ++gone >= 2) return;
          continue;
        }
        gone = 0;
        if (++landed < 2 || this._mayBeAsking(id) || Date.now() - pressed < 2000) continue;
        if (enters >= 10) return;
        this.input(id, '\r');
        enters++; pressed = Date.now();
      }
    } finally { screen.close(); }
  }

  // Fallback for a missing Stop hook: a working Claude or Codex session redraws its spinner constantly,
  // so 45 s without any output means it's sitting at its prompt.
  _idleCheck() {
    const now = Date.now();
    for (const [id, rt] of this.rt) {
      const rec = this.get(id);
      if (!rec || !AGENTS.includes(rec.agent) || !rt.proc || rt.status !== 'working') continue;
      if (rt.lastOutput && now - rt.lastOutput > 45000) this._setStatus(id, 'done', '');
    }
  }
  resize(id, cols, rows) {
    const rt = this._runtime(id);
    rt.cols = cols; rt.rows = rows;
    if (!rt.proc || rt.proc.size === `${cols}x${rows}`) return; // even the same size makes some programs draw everything again
    rt.proc.size = `${cols}x${rows}`;
    try { rt.proc.resize(Math.max(cols, 10), Math.max(rows, 4)); } catch {}
  }

  // UI tells us which panes are on screen; returns catch-up data for newly visible ones.
  setVisible(ids, offsets = {}) {
    this.visible = new Set(ids);
    const out = {};
    for (const id of ids) {
      const rt = this._runtime(id);
      rt.unread = false;
      out[id] = { ...rt.buf.since(offsets[id] ?? 0), cols: rt.cols, rows: rt.rows };
    }
    this._changed();
    return out;
  }

  info(id) {
    const rt = this._runtime(id);
    return { launch: rt.launch || null, pid: rt.proc?.pid || null };
  }

  // Stop the agent. For VPS this also kills the tmux session.
  async stop(id) {
    const rec = this.get(id);
    const rt = this._runtime(id);
    rt.userKilled = true;
    if (rec?.host === 'vps') await this.vps.of(rec).run(`tmux kill-session -t at-${id} 2>/dev/null; true`).catch(() => {});
    try { rt.proc?.kill(); } catch {}
  }

  // Close a session if it's running and start it again, resuming the agent's conversation if there
  // is one. Returns false if it couldn't be started.
  async restart(id) {
    const rec = this.get(id);
    const rt = this._runtime(id);
    if (!rec || rt.restarting) return true;
    const until = async (ok, ms) => { for (const end = Date.now() + ms; !ok() && Date.now() < end;) await new Promise((r) => setTimeout(r, 50)); return ok(); };
    rt.restarting = true;
    try {
      if (!await until(() => !rt.starting, 30000)) return false; // e.g. still connecting to the VPS
      await this.stop(id);
      if (!await until(() => !rt.proc, 10000)) return false;
      if (!this.get(id)) return true; // removed meanwhile
      let resume = this.canResume(rec);
      // canResume can't see VPS files, and claude exits at once if the conversation was never saved.
      if (resume && rec.host === 'vps' && await this.goneOnVps(rec)) resume = false;
      // Full terminal reset: a killed agent leaves mouse mode, alternate screen etc. switched on.
      const clear = '\x1bc';
      rt.buf.push(clear);
      if (this.visible.has(id)) this.emit('data', id, clear, rt.buf.end);
      await this.start(id, rt.cols, rt.rows, { resume });
      return !!rt.proc;
    } finally { rt.restarting = false; }
  }

  // Restart every session, slightly staggered so they don't all launch at the same moment.
  // Returns the names of those that failed.
  async restartAll() {
    const recs = [...this.records()];
    const ok = await Promise.all(recs.map(async (rec, i) => {
      await new Promise((r) => setTimeout(r, i * 250));
      return this.restart(rec.id).catch(() => false);
    }));
    return recs.filter((_, i) => !ok[i]).map((r) => r.name);
  }

  async remove(id) {
    await this.stop(id);
    const i = this.records().findIndex((r) => r.id === id);
    if (i >= 0) {
      const [rec] = this.records().splice(i, 1);
      this.emit('closed', rec, this.rt.get(id)?.task); // history.js
    }
    this.rt.delete(id);
    this.emit('removed', id);
    if (this.store.data.usage) delete this.store.data.usage[id];
    this.hooks.cleanup(id);
    this.store.save();
    this._changed();
  }

  // On app start: reattach the sessions on this server whose tmux session is still alive.
  async restoreVps(vps) {
    for (const rec of this.records().filter((r) => r.host === 'vps' && this.vps.of(r) === vps)) {
      const rt = this._runtime(rec.id);
      if (rt.proc || rt.starting) continue; // already attached
      const alive = await vps.tmuxAlive(`at-${rec.id}`);
      if (alive) this.start(rec.id);
      else this._setStatus(rec.id, alive === false ? 'stopped' : 'error', alive === false ? '' : 'VPS unreachable');
    }
  }

  // App closing. keep=true: leave everything running in the pty host (default).
  // keep=false: stop local agents (VPS agents keep running in tmux either way).
  shutdown(keep) {
    if (keep) { this.host.disconnect(); return; }
    for (const [, rt] of this.rt) { rt.userKilled = true; try { rt.proc?.kill(); } catch {} }
  }
}

// Split "a b 'c d'" into args (simple shell-like quoting).
function splitArgs(s) {
  const out = []; let cur = ''; let q = null; let has = false;
  for (const ch of s) {
    if (q) { if (ch === q) q = null; else cur += ch; continue; }
    if (ch === '"' || ch === "'") { q = ch; has = true; continue; }
    if (/\s/.test(ch)) { if (cur || has) out.push(cur); cur = ''; has = false; continue; }
    cur += ch;
  }
  if (cur || has) out.push(cur);
  return out;
}

// A one-line TOML string for codex -c. Local Codex starts through cmd.exe, which acts on & | < > ^ %
// even inside quotes, so those (and quotes, backslashes, newlines) go in as \u escapes; TOML decodes them.
function tomlString(text) {
  return '"' + String(text).replace(/[\\"&|<>^%\x00-\x1f]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')) + '"';
}

module.exports = { SessionManager, splitArgs, tomlString };
