// Usage for local Codex sessions. Codex has no status-line feed like Claude, but it writes every
// conversation to $CODEX_HOME/sessions/YYYY/MM/DD/rollout-<time>-<id>.jsonl, including
// "token_count" events (tokens, context window, 5-hour/weekly rate limits) and "turn_context"
// (model). We find each session's file and turn its latest numbers into the same usage
// object the Claude status line produces.
const fs = require('fs');
const os = require('os');
const path = require('path');

const TAIL = 512 * 1024;      // read at most this much from the end of a rollout file
const BASELINE = 12000;       // tokens Codex itself counts as fixed overhead when showing context left

class CodexUsage {
  constructor(sessions, profiles) {
    this.sessions = sessions;
    this.profiles = profiles;
    this.files = new Map();    // session id -> { file, size }
  }

  start() { setInterval(() => this.poll(), 5000).unref?.(); }

  home(rec) { return this.profiles.envFor(rec.profileDir, 'codex').CODEX_HOME || path.join(os.homedir(), '.codex'); }

  poll() {
    for (const rec of this.sessions.records()) {
      if (rec.agent !== 'codex' || rec.host !== 'local') continue;
      const rt = this.sessions.rt.get(rec.id);
      if (!rt?.proc) continue;
      try { this.update(rec, rt); } catch {}
    }
  }

  update(rec, rt) {
    let entry = this.files.get(rec.id);
    if (entry && rec.agentSessionId && !entry.file.includes(rec.agentSessionId)) entry = null; // switched conversation
    if (!entry) {
      const file = this.find(rec, rt);
      if (!file) return;
      entry = { file, size: -1 };
      this.files.set(rec.id, entry);
    }
    const size = fs.statSync(entry.file).size;
    if (size === entry.size) return;
    entry.size = size;
    const usage = parse(readTail(entry.file, size));
    if (!usage) return;
    usage.session_id = path.basename(entry.file).match(/([0-9a-f-]{36})\.jsonl$/)?.[1] || usage.session_id; // for resume
    this.sessions.onHook(rec.id, 'Status', usage);
  }

  // The rollout file for a session: by conversation id once known (from Codex's notify hook),
  // else the newest file in the session's folder that was started after the session was.
  find(rec, rt) {
    const root = path.join(this.home(rec), 'sessions');
    const days = dayDirs(root);
    if (rec.agentSessionId) {
      for (const d of days) {
        const f = safeList(d).find((n) => n.endsWith(`${rec.agentSessionId}.jsonl`));
        if (f) return path.join(d, f);
      }
      return null;
    }
    const since = (rt.startedAt || 0) - 10000;
    const taken = new Set([...this.files].filter(([id]) => id !== rec.id).map(([, e]) => e.file));
    const want = norm(rec.cwd);
    let best = null;
    for (const d of days.slice(0, 2)) {
      for (const n of safeList(d)) {
        if (!n.endsWith('.jsonl')) continue;
        const f = path.join(d, n);
        if (taken.has(f)) continue;
        const st = fs.statSync(f);
        if (st.mtimeMs < since) continue;
        const meta = firstLine(f);
        if (!meta?.payload?.cwd || norm(meta.payload.cwd) !== want) continue;
        const t = Date.parse(meta.payload.timestamp || meta.timestamp || '') || st.birthtimeMs;
        if (t < since) continue;
        if (!best || t > best.t) best = { f, t };
      }
    }
    return best?.f || null;
  }
}

// Turn the end of a rollout file into a usage object (null if it has nothing yet).
function parse(text) {
  const lines = text.split('\n');
  let tc = null, rl = null, model = null, id = null;
  for (let i = lines.length - 1; i >= 0 && (!tc || !rl || !model); i--) {
    const l = lines[i];
    if (!l || (!l.includes('token_count') && !l.includes('turn_context') && !l.includes('session_meta'))) continue;
    let o; try { o = JSON.parse(l); } catch { continue; }
    const p = o.payload || {};
    if (o.type === 'event_msg' && p.type === 'token_count') {
      if (!tc && p.info) tc = { info: p.info, ts: Date.parse(o.timestamp) || Date.now() };
      if (!rl && p.rate_limits) rl = { r: p.rate_limits, ts: Date.parse(o.timestamp) || Date.now() };
    } else if (o.type === 'turn_context' && !model) model = p.model || null;
    else if (o.type === 'session_meta' && !id) id = p.id || null;
  }
  if (!tc && !rl && !model) return null;
  const u = { model, contextPct: null, contextSize: null, tokens: null, fiveHour: null, sevenDay: null, session_id: id };
  if (tc) {
    const win = tc.info.model_context_window;
    const last = tc.info.last_token_usage?.total_tokens;
    u.tokens = tc.info.total_token_usage?.total_tokens ?? null;
    if (win && last != null && win > BASELINE) {
      u.contextSize = win;
      u.contextPct = Math.min(100, Math.max(0, (last - BASELINE) / (win - BASELINE) * 100));
    }
  }
  if (rl) {
    // primary/secondary are the short (5-hour) and long (weekly) windows; sort by length to be safe.
    const w = [rl.r.primary, rl.r.secondary].filter((x) => x && typeof x.used_percent === 'number')
      .map((x) => ({ pct: x.used_percent, minutes: x.window_minutes || 0,
        resetsAt: x.resets_at ? x.resets_at * 1000 : x.resets_in_seconds != null ? rl.ts + x.resets_in_seconds * 1000 : null }))
      .sort((a, b) => a.minutes - b.minutes);
    if (w.length === 2) { u.fiveHour = w[0]; u.sevenDay = w[1]; }
    else if (w.length === 1) { if (w[0].minutes >= 1440) u.sevenDay = w[0]; else u.fiveHour = w[0]; }
  }
  return u;
}

function readTail(file, size) {
  const n = Math.min(size, TAIL);
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(n);
    fs.readSync(fd, buf, 0, n, size - n);
    return buf.toString('utf8');
  } finally { fs.closeSync(fd); }
}
// The session_meta line embeds Codex's full instructions (often far past 16 KB), so don't parse it:
// pull cwd and timestamp out of its start with regexes.
function firstLine(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(65536);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    const s = buf.toString('utf8', 0, n);
    const str = (k) => { const m = s.match(new RegExp(`"${k}":"((?:[^"\\\\]|\\\\.)*)"`)); try { return m ? JSON.parse(`"${m[1]}"`) : null; } catch { return null; } };
    if (!s.includes('"session_meta"')) return null;
    return { payload: { cwd: str('cwd'), timestamp: str('timestamp') } };
  } catch { return null; } finally { fs.closeSync(fd); }
}
const safeList = (d) => { try { return fs.readdirSync(d); } catch { return []; } };
// Day folders newest first: sessions/YYYY/MM/DD.
function dayDirs(root) {
  const out = [];
  for (const y of safeList(root).sort().reverse())
    for (const m of safeList(path.join(root, y)).sort().reverse())
      for (const d of safeList(path.join(root, y, m)).sort().reverse()) out.push(path.join(root, y, m, d));
  return out;
}
const norm = (p) => path.resolve(String(p)).replace(/[\\/]+$/, '').toLowerCase();

module.exports = { CodexUsage, parse };
