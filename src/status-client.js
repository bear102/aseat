// Claude Code statusLine command for app sessions.
// Claude pipes a JSON blob (model, context window, cost, rate limits) on every update.
// We forward the useful bits to the app, then print a status line: the user's own
// statusLine command if they had one (AT_USER_STATUSLINE), otherwise a compact default.
const net = require('net');
const os = require('os');
const { spawnSync } = require('child_process');

const PIPE = process.env.AT_PIPE || `\\\\.\\pipe\\aseat-hooks-${os.userInfo().username}`;
const sid = process.env.AT_SESSION_ID;

let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => (raw += d));
process.stdin.on('end', main);
setTimeout(main, 1500);

let ran = false;
function main() {
  if (ran) return; ran = true;
  let p = {};
  try { p = JSON.parse(raw); } catch {}
  const cw = p.context_window || {};
  const rl = p.rate_limits || {};
  const usage = {
    model: p.model?.display_name || p.model?.id || null,
    contextPct: num(cw.used_percentage),
    contextSize: num(cw.context_window_size),
    cost: num(p.cost?.total_cost_usd),
    linesAdded: num(p.cost?.total_lines_added),
    linesRemoved: num(p.cost?.total_lines_removed),
    fiveHour: win(rl.five_hour),
    sevenDay: win(rl.seven_day),
    session_id: p.session_id || null,
  };

  let line = '';
  const user = process.env.AT_USER_STATUSLINE;
  if (user) {
    const r = spawnSync(user, { input: raw, shell: true, encoding: 'utf8', timeout: 3000, windowsHide: true });
    line = (r.stdout || '').replace(/\s+$/, '');
  }
  if (!line) {
    const bits = [];
    if (usage.model) bits.push(usage.model);
    if (usage.contextPct != null) bits.push(`ctx ${Math.round(usage.contextPct)}%`);
    if (usage.fiveHour) bits.push(`5h ${Math.round(usage.fiveHour.pct)}%`);
    if (usage.cost != null) bits.push(`$${usage.cost.toFixed(2)}`);
    line = `\x1b[2m${bits.join(' · ')}\x1b[0m`;
  }
  process.stdout.write(line + '\n');

  if (!sid) return process.exit(0);
  const sock = net.connect(PIPE);
  const done = () => process.exit(0);
  sock.on('error', done);
  sock.setTimeout(500, done);
  sock.on('connect', () => sock.write(JSON.stringify({ sid, event: 'Status', payload: usage }) + '\n', done));
}

function num(v) { return typeof v === 'number' && isFinite(v) ? v : null; }
function win(w) {
  if (!w || num(w.used_percentage) == null) return null;
  let reset = w.resets_at;
  if (typeof reset === 'number') reset = reset < 1e12 ? reset * 1000 : reset; // epoch seconds -> ms
  else if (typeof reset === 'string') reset = Date.parse(reset) || null;
  return { pct: w.used_percentage, resetsAt: reset || null };
}
