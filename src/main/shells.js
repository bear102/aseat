// `atctl run` / `atctl output`: an agent uses a terminal (PowerShell, cmd, bash) that is already open.
// - It only types when the terminal is at an empty prompt, so it never adds to something the user is
//   typing or answers a program that is running. That is read from the terminal's screen.
// - Same rights as `atctl spawn` with a shell: a terminal has no sandbox and no permission prompts, so
//   plan mode and sandboxed Codex can't use one. Sessions on the VPS can only use terminals there.
const { shq, run } = require('./util');

const SHELLS = ['powershell', 'cmd', 'bash'];
const MAX_CMD = 4000;     // characters (cmd.exe holds 8191)
const TAIL = 400000;      // how much of the terminal's output is drawn to read its screen
const VPS_LINES = 2000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Prompts we know for sure. Others (oh-my-posh, starship, ...) count if they end in a usual prompt
// character and the shell has no program running.
const PROMPT = { powershell: /^(\([^)]*\) ?)?(\[[^\]]*\]: ?)?PS [^>]+>+ ?$/, cmd: /^(\([^)]*\) ?)?[A-Za-z]:\\[^>]*>$/ };
const ANY_PROMPT = /[>$#%❯➜λ»] ?$/;
const CONTINUES = /^\s*>+ ?$/; // ">>": the shell waits for the rest of a command

class Shells {
  constructor({ store, sessions, vps, spawner, onRun }) {
    Object.assign(this, { store, sessions, vps, spawner, onRun });
    this.busy = new Set(); // terminals a command is being typed into right now
  }

  _target(to) {
    const all = this.sessions.records(), q = String(to || '').toLowerCase();
    const byId = all.find((r) => r.id === to);
    const hits = byId ? [byId] : all.filter((r) => r.name.toLowerCase() === q);
    const shells = hits.filter((r) => SHELLS.includes(r.agent));
    if (!hits.length) throw new Error(`no session named "${to}". Try: atctl list`);
    if (!shells.length) throw new Error(`"${hits[0].name}" is an agent, not a terminal (use atctl send / atctl reply)`);
    if (shells.length > 1) throw new Error(`${shells.length} terminals are named "${to}". Use an id: ${shells.map((r) => `${r.id} (${r.cwd})`).join(', ')}`);
    if (!this.sessions.rt.get(shells[0].id)?.proc) throw new Error(`"${shells[0].name}" is not running`);
    return shells[0];
  }

  _access(caller, rec) {
    if (!caller) throw new Error('this only works inside an ASEAT session');
    if (caller.host === 'vps' && (rec.host !== 'vps' || rec.vpsId !== caller.vpsId)) throw new Error('a session on a VPS can only use terminals on that same VPS');
    if (caller.host !== 'vps' && rec.host === 'vps' && this.store.data.settings.vpsAccess === false) throw new Error('the user hasn\'t allowed PC sessions to use the VPS (Settings > VPS)');
  }

  // The terminal's screen: { rows, start, prompt } where rows are its lines (oldest first), start is the
  // first line at or after `mark`, and prompt is the prompt it is waiting at, or null.
  async screen(rec, mark) {
    const s = rec.host === 'vps' ? await this._vpsScreen(rec, mark) : await this._localScreen(rec, mark);
    const row = s.rows[s.y] || '';
    let left = row.slice(0, s.x);
    s.prompt = null;
    if (!row.slice(s.x).trim() && !CONTINUES.test(left)) {
      const known = PROMPT[rec.agent];
      // A long folder makes the prompt wrap: add the lines above while they are full.
      for (let i = s.y, t = left; known && i >= 0 && i > s.y - 5; i--) {
        if (known.test(t)) { s.prompt = t.trim(); break; }
        const up = s.rows[i - 1];
        if (!up || up.length < s.cols) break;
        t = up + t;
      }
      if (!s.prompt && left.trim() && ANY_PROMPT.test(left) && await this._noProgram(rec, s)) s.prompt = left.trim();
    }
    return s;
  }

  async _localScreen(rec, mark) {
    const { Terminal } = require('@xterm/xterm'); // only its parser and buffer: nothing is drawn
    const rt = this.sessions._runtime(rec.id);
    const end = rt.buf.end, from = Math.max(rt.buf.start, end - TAIL);
    const data = rt.buf.since(from).data, cut = mark == null ? 0 : Math.min(data.length, Math.max(0, mark - from));
    const cols = Math.max(rt.cols || 120, 10);
    const t = new Terminal({ cols, rows: Math.max(rt.rows || 30, 4), scrollback: 5000, allowProposedApi: true });
    try {
      await new Promise((r) => t.write(data.slice(0, cut), r));
      const m = cut ? t.registerMarker(0) : null;
      await new Promise((r) => t.write(data.slice(cut), r));
      const b = t.buffer.active, rows = [];
      for (let i = 0; i < b.length; i++) rows.push(b.getLine(i).translateToString(false).replace(/ +$/, (x, at) => (at < cols - 1 ? '' : x)));
      const y = b.baseY + b.cursorY, x = b.cursorX;
      rows[y] = b.getLine(y).translateToString(false); // with its spaces: "PS C:\> " ends in one
      return { rows, x, y, cols, end, start: m ? (m.line >= 0 ? m.line : b.baseY) : 0 };
    } finally { t.dispose(); }
  }

  async _vpsScreen(rec, mark) {
    const id = `at-${rec.id}`;
    const r = await this.vps.of(rec).run(`tmux display-message -p -t ${id} '#{cursor_x} #{cursor_y} #{history_size} #{pane_width} #{pane_current_command}' && tmux capture-pane -p -S -${VPS_LINES} -t ${id}`);
    if (r.code !== 0) throw new Error(`couldn't read the terminal on the VPS: ${r.stderr.trim() || 'ssh failed'}`);
    const i = r.stdout.indexOf('\n');
    const [x, cy, hist, cols, ...cmd] = r.stdout.slice(0, i).trim().split(' ');
    const above = Math.min(+hist, VPS_LINES), rows = r.stdout.slice(i + 1).split('\n');
    const y = above + +cy;
    rows[y] = (rows[y] || '').padEnd(+x);
    return { rows, x: +x, y, cols: +cols, end: +hist + +cy, start: mark == null ? 0 : Math.max(0, mark - (+hist - above)), program: cmd.join(' ') };
  }

  async _noProgram(rec, s) {
    if (rec.host === 'vps') return /^-?(ba|z|fi|da|pw)?sh(\.exe)?$/i.test(s.program);
    const pid = this.sessions._runtime(rec.id).proc?.pid;
    const r = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      `@(Get-CimInstance Win32_Process -Filter 'ParentProcessId=${+pid}' | Where-Object Name -ne 'conhost.exe').Count`], { timeout: 15000 });
    return r.code === 0 && r.stdout.trim() === '0';
  }

  _text(s, max) {
    const rows = s.rows.slice(s.start).map((l) => l.trimEnd());
    while (rows.length && !rows[rows.length - 1]) rows.pop();
    while (rows.length && !rows[0]) rows.shift();
    return { text: rows.slice(-max).join('\n').slice(-20000), more: Math.max(0, rows.length - max) };
  }

  async run(callerId, p = {}) {
    const caller = this.sessions.get(callerId), rec = this._target(p.to);
    this._access(caller, rec);
    const cmd = String(p.text || '').trim();
    if (!cmd) throw new Error('no command given');
    if (/[\r\n]/.test(cmd)) throw new Error('one command line at a time; put a longer script in a file and run that');
    if (cmd.length > MAX_CMD) throw new Error(`the command is too long (max ${MAX_CMD} characters); put it in a file and run that`);
    if (/[\x00-\x1f\x7f]/.test(cmd)) throw new Error('the command contains control characters');
    await this.spawner.checkShell(caller);

    if (this.busy.has(rec.id)) throw new Error(`another session is starting a command in "${rec.name}" right now`);
    this.busy.add(rec.id);
    const rt = this.sessions._runtime(rec.id), vps = rec.host === 'vps';
    let before, sent;
    try {
      const until = Date.now() + 4000; // it may only just have opened, or be finishing something
      while (!(before = await this.screen(rec)).prompt) {
        if (Date.now() > until) throw new Error(`"${rec.name}" is busy: it isn't at an empty prompt (a program is running, or the user has typed something). See: atctl output ${rec.id}. Use another terminal, or open one: atctl spawn --agent ${rec.agent} "..."`);
        await sleep(400);
      }
      const typed = rt.buf.end;
      this.sessions.input(rec.id, cmd);
      const t0 = Date.now(); // Enter goes in once the command has appeared
      while (rt.proc && Date.now() - t0 < 5000 + cmd.length * 3 && !(rt.buf.end > typed && Date.now() - t0 > 150 && Date.now() - rt.lastOutput > 150)) await sleep(40);
      sent = rt.buf.end;
      this.sessions.input(rec.id, '\r');
      await sleep(300);
    } finally { this.busy.delete(rec.id); }
    this.sessions._setStatus(rec.id, 'idle', `"${caller.name}" ran: ${cmd.length > 60 ? cmd.slice(0, 59) + '…' : cmd}`, { quiet: true });

    this.onRun?.(caller.id, rec.id, cmd);

    // Watch it for a moment, so the caller sees the result, or an error right after the start.
    const wait = Math.min(600, Math.max(0, Number.isFinite(+p.wait) ? +p.wait : 5)) * 1000, end = Date.now() + wait;
    let s = null, seen = -1;
    for (;;) {
      const last = Date.now() >= end || !rt.proc;
      const quiet = Date.now() - rt.lastOutput > 300;
      if (last || (quiet && rt.buf.end > sent && seen !== rt.buf.end)) {
        seen = rt.buf.end;
        s = await this.screen(rec, before.end);
        if (last || s.prompt) break;
      }
      await sleep(vps ? 500 : 150);
    }
    return { ok: true, id: rec.id, to: rec.name, at: before.prompt, finished: !!s.prompt && rt.buf.end > sent, closed: !rt.proc, ...this._text(s, 100) };
  }

  async output(callerId, p = {}) {
    const rec = this._target(p.to);
    this._access(this.sessions.get(callerId), rec);
    const s = await this.screen(rec);
    return { ok: true, id: rec.id, to: rec.name, prompt: s.prompt, ...this._text(s, Math.min(1000, Math.max(1, Math.round(+p.lines) || 60))) };
  }
}

module.exports = { Shells, SHELLS };
