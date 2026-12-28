// Live performance of the VPS, for the page behind the "VPS" status in the sidebar. While that page is
// open, one ssh connection runs a small loop there that prints what Linux reports in /proc; nothing is
// installed, and the loop ends with the connection.
const { EventEmitter } = require('events');
const { spawn } = require('child_process');

const SCRIPT = `[ -r /proc/stat ] || { echo '!nolinux'; exit 0; }
echo "!info $(nproc) $(getconf PAGESIZE) $(getconf CLK_TCK) $(uname -n)"
echo "!os $(. /etc/os-release 2>/dev/null; echo "$PRETTY_NAME")"
d=1
while :; do
echo '!cpu'; head -n1 /proc/stat; echo '!load'; cat /proc/loadavg /proc/uptime; echo '!mem'; head -n30 /proc/meminfo
echo '!disk'; df -Pk / | tail -n1; echo '!net'; cat /proc/net/dev; echo '!tmux'; tmux list-panes -a -F '#{pane_pid} #{session_name}' 2>/dev/null
echo '!ps'; cat /proc/[0-9]*/stat 2>/dev/null; echo '!end' || exit
sleep $d; d=3
done`;

const VIRTUAL = /^(lo|docker|veth|br-|virbr|tailscale|wg|tun|tap|cni|flannel|cali|dummy|ifb)/; // would count traffic twice

// One block of the loop's output -> numbers. Rates need the previous block.
function parse(sec, info, prev) {
  const cpu = sec.cpu[0].trim().split(/\s+/).slice(1, 9).map(Number);
  const all = cpu.reduce((a, b) => a + b, 0), idle = cpu[3] + (cpu[4] || 0);
  const load = sec.load[0].split(' ').slice(0, 3).map(Number), up = parseFloat(sec.load[1]);
  const kb = {}; for (const l of sec.mem) { const m = /^(\w+):\s+(\d+)/.exec(l); if (m) kb[m[1]] = m[2] * 1024; }
  const df = (sec.disk[0] || '').trim().split(/\s+/);
  let rx = 0, tx = 0;
  for (const l of sec.net) {
    const m = /^\s*([^:\s]+):\s*(.*)$/.exec(l);
    if (!m || VIRTUAL.test(m[1])) continue;
    const v = m[2].trim().split(/\s+/).map(Number); rx += v[0]; tx += v[8];
  }
  const procs = new Map();
  for (const l of sec.ps) { // pid (name) state ppid ...: the name may contain spaces and brackets
    const a = l.indexOf('('), b = l.lastIndexOf(')'), f = l.slice(b + 2).split(' ');
    if (a < 0 || f.length < 22) continue;
    procs.set(+l.slice(0, a), { name: l.slice(a + 1, b), ppid: +f[1], ticks: +f[11] + +f[12], start: f[19], rss: Math.max(0, +f[21]) * info.page });
  }
  const raw = { all, idle, rx, tx, up, procs };
  if (!prev) return { raw };

  const secs = up - prev.up, dAll = all - prev.all;
  // What is using it: programs in the same tmux session count together, others by name.
  const tmux = new Map(sec.tmux.map((l) => { const i = l.indexOf(' '); return [+l.slice(0, i), l.slice(i + 1)]; }));
  const groups = new Map();
  for (const [pid, p] of procs) {
    let id = pid, session = null;
    for (let n = 0; id > 1 && n < 40; n++) { if (tmux.has(id)) { session = tmux.get(id); break; } id = procs.get(id)?.ppid; }
    const old = prev.procs.get(pid), used = p.ticks - (old && old.start === p.start ? old.ticks : p.ticks);
    if (!p.rss && !used) continue; // kernel threads
    const key = session != null ? `t:${session}` : `p:${p.name}`;
    const g = groups.get(key) || { name: session ?? p.name, tmux: session != null, cpu: 0, mem: 0, count: 0 };
    g.cpu += used; g.mem += p.rss; g.count++;
    groups.set(key, g);
  }
  const list = [...groups.values()].map((g) => ({ ...g, cpu: secs > 0 ? (g.cpu / info.hz / secs / info.cores) * 100 : 0 }));
  const free = kb.MemAvailable ?? (kb.MemFree || 0) + (kb.Cached || 0) + (kb.Buffers || 0);
  return { raw, out: {
    at: Date.now(), host: info.host, os: info.os, cores: info.cores, uptime: up, load,
    cpu: dAll > 0 ? Math.min(100, Math.max(0, 100 * (1 - (idle - prev.idle) / dAll))) : 0,
    mem: { used: kb.MemTotal - free, total: kb.MemTotal }, swap: { used: (kb.SwapTotal || 0) - (kb.SwapFree || 0), total: kb.SwapTotal || 0 },
    disk: df.length > 4 ? { used: df[2] * 1024, free: df[3] * 1024, total: df[2] * 1024 + df[3] * 1024 } : null,
    net: secs > 0 ? { down: Math.max(0, rx - prev.rx) / secs, up: Math.max(0, tx - prev.tx) / secs } : { down: 0, up: 0 },
    groups: list,
  } };
}

class VpsPerf extends EventEmitter {
  constructor() { super(); this.vps = null; this.proc = null; this.on_ = false; }

  // One server at a time. What it emits carries that server's id.
  start(vps) { this.stop(); this.vps = vps; this.on_ = true; this._open(); }
  stop() { this.on_ = false; clearTimeout(this.timer); const p = this.proc; this.proc = null; p?.kill(); }

  _open() {
    if (!this.vps?.enabled()) return;
    const id = this.vps.id, emit = (r) => this.emit('perf', { ...r, vpsId: id });
    const p = this.proc = spawn(this.vps._ssh(), [...this.vps.batchArgs(), ...this.vps.sshArgs(), SCRIPT], { windowsHide: true, env: this.vps.sshEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
    let buf = '', err = '', info = {}, sec = null, cur = null, prev = null, linux = true;
    p.stdout.setEncoding('utf8');
    p.stdout.on('data', (d) => {
      if (p !== this.proc) return;
      buf += d;
      const lines = buf.split('\n'); buf = lines.pop();
      for (const l of lines) {
        if (l === '!end') {
          try { const r = parse(sec, info, prev); prev = r.raw; if (r.out) emit(r.out); } catch {} // a cut-off block: wait for the next
          sec = null;
        } else if (l === '!nolinux') { linux = false; emit({ error: 'This page only works with Linux servers.' }); }
        else if (l.startsWith('!info ')) { const [, cores, page, hz, host] = l.split(' '); Object.assign(info, { cores: +cores || 1, page: +page || 4096, hz: +hz || 100, host }); }
        else if (l.startsWith('!os ')) info.os = l.slice(4);
        else if (/^!(cpu|load|mem|disk|net|tmux|ps)$/.test(l)) { sec ||= { cpu: [], load: [], mem: [], disk: [], net: [], tmux: [], ps: [] }; cur = l.slice(1); }
        else if (sec) sec[cur].push(l);
      }
    });
    p.stderr.on('data', (d) => { err = (err + d).slice(-2000); });
    const closed = () => {
      if (p !== this.proc) return;
      this.proc = null;
      if (!linux) return;
      const why = err.trim().split('\n').pop() || 'the connection closed';
      const denied = /permission denied|host key verification/i.test(err); // retrying could get this PC banned
      emit({ error: `Can't reach the VPS: ${why}`, retry: !denied });
      if (this.on_ && !denied) this.timer = setTimeout(() => this._open(), 10000);
    };
    p.on('error', (e) => { err = e.message; closed(); });
    p.on('close', closed);
  }
}

module.exports = { VpsPerf, parse, SCRIPT };
