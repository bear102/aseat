// Live performance of the VPS, for the page behind the "VPS" status in the sidebar. While that page is
// open, one ssh connection runs a small loop there that prints what Linux reports in /proc; nothing is
// installed, and the loop ends with the connection. A Windows server runs a PowerShell loop instead (WIN_SCRIPT).
const { EventEmitter } = require('events');
const { spawn } = require('child_process');
const { winCommand } = require('./vps');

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

// The same for Windows, from its performance counters. The raw ones: the ready-made percentages take seconds to load.
// GPU: how busy its busiest part is (3D, video, ...), like Task Manager.
const WIN_SCRIPT = `$ErrorActionPreference = 'SilentlyContinue'; $ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = New-Object Text.UTF8Encoding $false
$o = Get-CimInstance Win32_OperatingSystem; $boot = $o.LastBootUpTime
$gpus = @(Get-CimInstance Win32_VideoController | Where-Object { $_.PNPDeviceID -like 'PCI*' } | ForEach-Object Name) -join ' + '
"!info $env:NUMBER_OF_PROCESSORS 1 10000000 $env:COMPUTERNAME"; "!os $($o.Caption)"; "!gpuname $gpus"
$eng = @{}; $d = 1
$id = $PID; while ($id) { $q = Get-CimInstance Win32_Process -Filter "ProcessId=$id"; if ($q.Name -like 'sshd*') { break }; $id = $q.ParentProcessId }
while (Get-Process -Id $id) { # Windows leaves this running when the connection ends, so watch the connection's own process
  $s = New-Object Collections.Generic.List[string]
  $c = Get-CimInstance Win32_PerfRawData_PerfOS_Processor -Filter "Name='_Total'"
  $s.Add('!cpu'); $s.Add("$($c.PercentProcessorTime) $($c.Timestamp_Sys100NS) $(((Get-Date) - $boot).TotalSeconds.ToString([Globalization.CultureInfo]::InvariantCulture))")
  $o = Get-CimInstance Win32_OperatingSystem -Property TotalVisibleMemorySize,FreePhysicalMemory,SizeStoredInPagingFiles,FreeSpaceInPagingFiles
  $s.Add('!mem'); $s.Add("$($o.TotalVisibleMemorySize) $($o.FreePhysicalMemory) $($o.SizeStoredInPagingFiles) $($o.FreeSpaceInPagingFiles)")
  $v = Get-CimInstance Win32_LogicalDisk -Filter "DeviceID='$env:SystemDrive'"; $s.Add('!disk'); $s.Add("$($v.Size) $($v.FreeSpace)")
  $s.Add('!net'); foreach ($n in Get-CimInstance Win32_PerfRawData_Tcpip_NetworkInterface) { $s.Add("$($n.BytesReceivedPersec) $($n.BytesSentPersec) $($n.Name)") }
  if ($gpus) {
    $now = @{}; $use = @{}
    foreach ($e in Get-CimInstance Win32_PerfRawData_GPUPerformanceCounters_GPUEngine -Property Name,UtilizationPercentage,Timestamp_Sys100NS) {
      $now[$e.Name] = $e; $old = $eng[$e.Name]
      if ($old -and $e.UtilizationPercentage -gt $old.UtilizationPercentage) { $use[($e.Name -replace '^pid_\\d+_', '')] += 100 * ($e.UtilizationPercentage - $old.UtilizationPercentage) / ($e.Timestamp_Sys100NS - $old.Timestamp_Sys100NS) }
    }
    $eng = $now; $top = ($use.Values | Measure-Object -Maximum).Maximum
    $m = Get-CimInstance Win32_PerfRawData_GPUPerformanceCounters_GPUAdapterMemory
    $s.Add('!gpu'); $s.Add("$([int]$top) $(($m | Measure-Object DedicatedUsage -Sum).Sum + ($m | Measure-Object SharedUsage -Sum).Sum)")
  }
  $s.Add('!ps')
  foreach ($p in Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name,KernelModeTime,UserModeTime,WorkingSetSize,CreationDate) {
    if ($p.ProcessId) { $s.Add("$($p.ProcessId) $($p.ParentProcessId) $($p.KernelModeTime + $p.UserModeTime) $($p.WorkingSetSize) $($p.CreationDate.Ticks) $($p.Name)") }
  }
  $s.Add('!end'); [Console]::Out.Write(($s -join "\`n") + "\`n")
  Start-Sleep $d; $d = 3
}`;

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
  const list = usedBy(procs, prev.procs, sec.tmux, info, secs);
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

// What is using it: programs in the same tmux session count together, others by name.
function usedBy(procs, before, panes, info, secs) {
  const tmux = new Map(panes.map((l) => { const i = l.indexOf(' '); return [+l.slice(0, i), l.slice(i + 1)]; }));
  const groups = new Map();
  for (const [pid, p] of procs) {
    let id = pid, session = null;
    for (let n = 0; id > 1 && n < 40; n++) { if (tmux.has(id)) { session = tmux.get(id); break; } id = procs.get(id)?.ppid; }
    const old = before.get(pid), used = p.ticks - (old && old.start === p.start ? old.ticks : p.ticks);
    if (!p.rss && !used) continue; // kernel threads
    const key = session != null ? `t:${session}` : `p:${p.name}`;
    const g = groups.get(key) || { name: session ?? p.name, tmux: session != null, cpu: 0, mem: 0, count: 0 };
    g.cpu += used; g.mem += p.rss; g.count++;
    groups.set(key, g);
  }
  return [...groups.values()].map((g) => ({ ...g, cpu: secs > 0 ? (g.cpu / info.hz / secs / info.cores) * 100 : 0 }));
}

// The same numbers from a block of the Windows loop.
function parseWin(sec, info, prev) {
  const [idle, all, up] = sec.cpu[0].split(' ').map(Number); // idle: averaged over the cores, in the same unit as the clock
  const [total, free, page, pageFree] = sec.mem[0].split(' ').map((n) => n * 1024);
  const [size, left] = (sec.disk[0] || '').split(' ').map(Number), [busy, gmem] = (sec.gpu[0] || '').split(' ').map(Number);
  let rx = 0, tx = 0;
  for (const l of sec.net) {
    const [r, t, ...name] = l.split(' ');
    if (/loopback|virtual|hyper-v|vethernet|isatap|teredo|wintun|wireguard|tailscale|tap-/i.test(name.join(' '))) continue;
    rx += +r; tx += +t;
  }
  const procs = new Map();
  for (const l of sec.ps) {
    const [pid, ppid, ticks, rss, start, ...name] = l.split(' ');
    if (name.length) procs.set(+pid, { name: name.join(' ').replace(/\.exe$/i, ''), ppid: +ppid, ticks: +ticks, start, rss: +rss });
  }
  const raw = { all, idle, rx, tx, up, procs };
  if (!prev) return { raw };
  const secs = up - prev.up, dAll = all - prev.all;
  return { raw, out: {
    at: Date.now(), host: info.host, os: info.os, cores: info.cores, uptime: up, load: null, processes: procs.size,
    cpu: dAll > 0 ? Math.min(100, Math.max(0, 100 * (1 - (idle - prev.idle) / dAll))) : 0,
    mem: { used: total - free, total }, swap: { used: page - pageFree, total: page },
    disk: size ? { used: size - left, free: left, total: size } : null,
    net: secs > 0 ? { down: Math.max(0, rx - prev.rx) / secs, up: Math.max(0, tx - prev.tx) / secs } : { down: 0, up: 0 },
    gpu: sec.gpu.length ? { name: info.gpu, busy: Math.min(100, busy || 0), mem: gmem || 0 } : null,
    groups: usedBy(procs, prev.procs, [], info, secs),
  } };
}

class VpsPerf extends EventEmitter {
  constructor() { super(); this.vps = null; this.proc = null; this.on_ = false; }

  // One server at a time. What it emits carries that server's id.
  start(vps) { this.stop(); this.vps = vps; this.on_ = true; this._open(); }
  stop() { this.on_ = false; clearTimeout(this.timer); const p = this.proc; this.proc = null; p?.kill(); }

  _open() {
    if (!this.vps?.enabled()) return;
    const win = this.vps.windows(), id = this.vps.id, emit = (r) => this.emit('perf', { ...r, vpsId: id });
    const p = this.proc = spawn(this.vps._ssh(), [...this.vps.batchArgs(), ...this.vps.sshArgs(), win ? winCommand(WIN_SCRIPT) : SCRIPT], { windowsHide: true, env: this.vps.sshEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
    let buf = '', err = '', info = {}, sec = null, cur = null, prev = null, linux = true;
    p.stdout.setEncoding('utf8');
    p.stdout.on('data', (d) => {
      if (p !== this.proc) return;
      buf += d;
      const lines = buf.split(/\r?\n/); buf = lines.pop();
      for (const l of lines) {
        if (l === '!end') {
          try { const r = (win ? parseWin : parse)(sec, info, prev); prev = r.raw; if (r.out) emit(r.out); } catch {} // a cut-off block: wait for the next
          sec = null;
        } else if (l === '!nolinux') { linux = false; emit({ error: 'This isn\'t a Linux server. If it runs Windows, set its type in Settings.' }); }
        else if (l.startsWith('!info ')) { const [, cores, page, hz, host] = l.split(' '); Object.assign(info, { cores: +cores || 1, page: +page || 4096, hz: +hz || 100, host }); }
        else if (l.startsWith('!os ')) info.os = l.slice(4).trim();
        else if (l.startsWith('!gpuname ')) info.gpu = l.slice(9);
        else if (/^!(cpu|load|mem|disk|net|tmux|gpu|ps)$/.test(l)) { sec ||= { cpu: [], load: [], mem: [], disk: [], net: [], tmux: [], gpu: [], ps: [] }; cur = l.slice(1); }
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

module.exports = { VpsPerf, parse, parseWin, SCRIPT, WIN_SCRIPT };
