// Status signals from agents.
// Local: each claude session gets --settings <file> with hooks that run
// hook-client.js, which writes one JSON line to our named pipe.
// VPS: hooks append a line to ~/.aseat/events.log; vps.js tails it.
const { EventEmitter } = require('events');
const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');

const PIPE = process.env.AT_PIPE || `\\\\.\\pipe\\aseat-hooks-${os.userInfo().username}`;
const EVENTS = ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PermissionRequest',
  'Notification', 'Stop', 'SubagentStop', 'SessionEnd'];
// Codex's own hooks (same names and payloads as Claude's). Interrupt: the user pressed Esc mid-turn (no Stop then).
const CODEX_EVENTS = ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PermissionRequest', 'Stop', 'Interrupt'];
// atctl commands that go through the app.
const CTL = ['ctl-send', 'ctl-note', 'ctl-reply', 'ctl-spawn', 'ctl-close', 'ctl-run', 'ctl-output', 'ctl-name', 'ctl-todo'];
// The only ones a sandboxed agent may use (see listenMsg): they pass text on, and never run a command,
// start a session or return a login.
const MSG = ['ctl-send', 'ctl-reply', 'ctl-name', 'ctl-todo'];
// VPS: skip PostToolUse (large payloads, PreToolUse already says "working").
const VPS_EVENTS = EVENTS.filter((e) => e !== 'PostToolUse');

class Hooks extends EventEmitter {
  constructor(dataDir) {
    super();
    this.dir = path.join(dataDir, 'hooks');
    fs.mkdirSync(this.dir, { recursive: true });
    this.client = path.join(__dirname, '..', 'hook-client.js').replace(/\\/g, '/');
    this.statusClient = path.join(__dirname, '..', 'status-client.js').replace(/\\/g, '/');
  }

  // Event log for debugging status problems: %APPDATA%\aseat\hooks.log (reset past 1 MB).
  log(line) {
    const f = path.join(this.dir, '..', 'hooks.log');
    try {
      if (fs.existsSync(f) && fs.statSync(f).size > 1_000_000) fs.writeFileSync(f, '');
      fs.appendFileSync(f, `${new Date().toISOString()} ${line}\n`);
    } catch {}
  }

  // The user's own statusLine command for a profile (so ours can run it and keep their line).
  userStatusLine(profileDir) {
    const dir = profileDir || path.join(os.homedir(), '.claude');
    try {
      const s = JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8'));
      return s.statusLine?.type === 'command' && s.statusLine.command ? s.statusLine.command : null;
    } catch { return null; }
  }

  listen() {
    this.server = net.createServer((sock) => {
      let buf = '';
      sock.setEncoding('utf8');
      sock.on('data', (d) => {
        buf += d;
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i); buf = buf.slice(i + 1);
          try {
            const m = JSON.parse(line);
            if (!m.sid) continue;
            if (m.event !== 'Status') this.log(`${m.sid} ${m.event} ts=${m.ts || '-'} ${m.payload?.tool_name || m.payload?.notification_type || ''}`);
            if (m.event === 'ctl-github') { this.emit(m.event, m.payload || {}, (r) => { try { sock.write(JSON.stringify(r) + '\n'); } catch {} }); continue; }
            if (CTL.includes(m.event)) { this.emit(m.event, m.sid, m.payload || {}, (r) => sock.write(JSON.stringify(r) + '\n')); continue; }
            // reply(obj): answer a hook that waits (wantReply), e.g. { context: '...' }
            let replied = false;
            const reply = (r) => { if (m.wantReply && !replied) { replied = true; try { sock.write(JSON.stringify(r || {}) + '\n'); } catch {} } };
            this.emit('hook', m.sid, m.event, m.payload || {}, m.ts || Date.now(), reply);
            reply({});
          } catch {}
        }
      });
      sock.on('error', () => {});
    });
    this.server.on('error', (e) => console.error('hook pipe error', e));
    this.server.listen(PIPE);
    this.listenMsg();
  }

  // Codex runs commands in a sandbox that may not write to the pipe above (EPERM), so `atctl send` failed there.
  // This second pipe is open to it, but takes only MSG, from a local session, with the key in msg.json: other
  // Windows accounts can't read that file, and the sandbox can read but not change it.
  listenMsg() {
    if (process.platform !== 'win32') return;
    const pipe = `${PIPE}-msg-${crypto.randomBytes(8).toString('hex')}`, key = crypto.randomBytes(32).toString('hex');
    this.msgServer = net.createServer((sock) => {
      let buf = '';
      const end = (r) => { try { sock.end(JSON.stringify(r) + '\n'); } catch {} };
      sock.setEncoding('utf8');
      sock.on('error', () => {});
      sock.setTimeout(60000, () => sock.destroy());
      sock.on('data', (d) => {
        if (buf === null) return; // one request per connection
        buf += d;
        const i = buf.indexOf('\n');
        if (i < 0) { if (buf.length > 1e6) sock.destroy(); return; }
        let m = null;
        try { m = JSON.parse(buf.slice(0, i)); } catch {}
        buf = null;
        if (!m || m.key !== key) return end({ ok: false, error: 'not allowed' });
        if (!MSG.includes(m.event)) return end({ ok: false, error: 'not allowed from inside a sandbox' });
        if (!this.isLocal?.(m.sid)) return end({ ok: false, error: 'this only works inside an ASEAT session' });
        this.log(`${m.sid} ${m.event} (sandbox)`);
        this.emit(m.event, m.sid, { ...m.payload, sandbox: true }, end);
      });
    });
    this.msgServer.on('error', (e) => console.error('message pipe error', e));
    this.msgServer.listen({ path: pipe, readableAll: true, writableAll: true }, () => {
      try { fs.writeFileSync(path.join(this.dir, '..', 'msg.json'), JSON.stringify({ pipe, key })); } catch (e) { console.error('msg.json', e); }
    });
  }

  _settings(cmdFor, events) {
    const hooks = {};
    for (const ev of events) hooks[ev] = [{ hooks: [{ type: 'command', command: cmdFor(ev), timeout: 5 }] }];
    return { hooks };
  }

  // Returns the --settings argument for a session (a local file path, or a remote path for VPS).
  settingsArg(rec) {
    if (rec.agent !== 'claude') return null;
    if (rec.host === 'vps') return `${this.homeOf(rec)}/.aseat/${rec.id}.json`;
    const file = path.join(this.dir, `${rec.id}.json`);
    const json = this._settings((ev) => `node "${this.client}" ${ev}`, EVENTS);
    json.statusLine = { type: 'command', command: `node "${this.statusClient}"`, padding: 0 };
    fs.writeFileSync(file, JSON.stringify(json, null, 2));
    return file;
  }

  // Remote settings JSON for a VPS session: a shell one-liner per event appends
  // "<sid>\t<event>\t<payload, single line, truncated>" to the events log.
  vpsSettingsJson() {
    const cmd = (ev) => `x=$(head -c 4000 | tr -d '\\r\\n'); printf '%s\\t%s\\t%s\\n' "$AT_SESSION_ID" ${ev} "$x" >> "$HOME/.aseat/events.log"`;
    const json = this._settings(cmd, VPS_EVENTS);
    // Status line on the VPS: log the payload (log is reset past 5 MB; tail -F follows), print a short line.
    const f = '"$HOME/.aseat/events.log"';
    json.statusLine = { type: 'command', padding: 0, command:
      `x=$(head -c 8000 | tr -d '\\r\\n'); [ $(stat -c%s ${f} 2>/dev/null || echo 0) -gt 5000000 ] && : > ${f}; ` +
      `printf '%s\\tStatus\\t%s\\n' "$AT_SESSION_ID" "$x" >> ${f}; ` +
      `printf '%s' "$x" | grep -o '"display_name":"[^"]*"' | head -1 | cut -d'"' -f4` };
    return JSON.stringify(json, null, 2);
  }

  codexArgs(rec) {
    // Codex asks the user to trust these hooks once and remembers them by content, so keep them
    // identical for every session (the session id travels in AT_SESSION_ID). Until they're trusted
    // they don't run, and notify (turn finished) is the only signal.
    // VPS: bin/codex-hook (installed by vps.js) appends to events.log instead.
    const remote = rec.host === 'vps' && `${this.homeOf(rec)}/.aseat/bin/codex-hook`;
    const args = ['-c', remote ? `notify=['${remote}','notify']` : `notify=["node","${this.client}","codex"]`];
    for (const ev of CODEX_EVENTS) {
      if (remote && ev === 'PostToolUse') continue; // as for Claude on the VPS
      const cmd = remote ? `${remote} ${ev}` : `node "${this.client}" ${ev}`;
      args.push('-c', `hooks.${ev}=[{hooks=[{type='command',command='${cmd}',timeout=${ev === 'Interrupt' ? 3 : 5}}]}]`);
    }
    return args;
  }

  // Parse one events.log line from the VPS with this id and emit it like a local hook. A server only
  // speaks for its own sessions (ownerOf: 'local', a VPS id, or null for an unknown session).
  vpsLine(line, vpsId) {
    const [sid, event, raw = ''] = line.split('\t');
    if (!sid || !event) return;
    const owner = this.ownerOf?.(sid);
    if (owner && owner !== vpsId) return;
    let p = {};
    if (event === 'Status') { this.emit('hook', sid, 'Status', statusFromRaw(raw), Date.now()); return; }
    if (CTL.includes(event)) { try { this.emit(`vps-${event}`, sid, JSON.parse(raw), vpsId); } catch {} return; }
    this.log(`${sid} ${event} (vps)`);
    try { p = JSON.parse(raw); } catch {
      // Truncated payload: pull out the fields we need with regexes.
      for (const k of ['session_id', 'tool_name', 'notification_type', 'message', 'cwd', 'source', 'prompt']) {
        const m = raw.match(new RegExp(`"${k}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"`));
        if (m) p[k] = m[1];
      }
    }
    this.emit('hook', sid, event, p, Date.now()); // VPS lines arrive in file order already
  }

  cleanup(id) { try { fs.unlinkSync(path.join(this.dir, `${id}.json`)); } catch {} }
}

// Turn a raw statusLine JSON payload (VPS) into the same shape status-client.js sends.
function statusFromRaw(raw) {
  let p = {};
  try { p = JSON.parse(raw); } catch { return {}; }
  const n = (v) => (typeof v === 'number' && isFinite(v) ? v : null);
  const w = (x) => {
    if (!x || n(x.used_percentage) == null) return null;
    let r = x.resets_at;
    if (typeof r === 'number') r = r < 1e12 ? r * 1000 : r; else if (typeof r === 'string') r = Date.parse(r) || null;
    return { pct: x.used_percentage, resetsAt: r || null };
  };
  return {
    model: p.model?.display_name || null, contextPct: n(p.context_window?.used_percentage),
    contextSize: n(p.context_window?.context_window_size), cost: n(p.cost?.total_cost_usd),
    linesAdded: n(p.cost?.total_lines_added), linesRemoved: n(p.cost?.total_lines_removed),
    fiveHour: w(p.rate_limits?.five_hour), sevenDay: w(p.rate_limits?.seven_day), session_id: p.session_id || null,
  };
}

module.exports = { Hooks, EVENTS };
