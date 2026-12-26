// This PC's CPU, memory, disk and (NVIDIA) GPU use, for the status bar. Only runs while the window is
// showing. The GPU comes from one long-running hidden nvidia-smi; active(gpu=false) leaves it off, since
// asking keeps a laptop's graphics card awake.
const { EventEmitter } = require('events');
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');

const EVERY = 3000;
const cpuTimes = () => os.cpus().reduce((a, { times: t }) => {
  const all = t.user + t.nice + t.sys + t.idle + t.irq;
  return { idle: a.idle + t.idle, all: a.all + all };
}, { idle: 0, all: 0 });

class Perf extends EventEmitter {
  constructor({ smi = 'nvidia-smi', every = EVERY } = {}) { super(); this.smi = smi; this.every = every; this.gpu = null; this.disk = null; this.diskAt = 0; this.last = null; }

  active(on, gpu = true) {
    if (on && !this.timer) {
      this.prev = cpuTimes();
      this.timer = setInterval(() => this._sample(), this.every);
      setTimeout(() => { if (this.timer) this._sample(); }, 500); // first numbers quickly
    } else if (!on && this.timer) { clearInterval(this.timer); this.timer = null; }
    if (on && gpu) this._startGpu(); else this._stopGpu();
  }

  async _sample() {
    const now = cpuTimes(), d = now.all - this.prev.all;
    const cpu = d > 0 ? Math.round(100 * (1 - (now.idle - this.prev.idle) / d)) : this.last?.cpu ?? 0;
    this.prev = now;
    if (Date.now() - this.diskAt > 60000) {
      this.diskAt = Date.now();
      const s = await fs.promises.statfs(os.homedir()).catch(() => null);
      this.disk = s && { free: s.bavail * s.bsize, total: s.blocks * s.bsize };
    }
    const total = os.totalmem(), free = os.freemem();
    this.last = { cpu, cores: os.cpus().length, mem: { used: total - free, total }, disk: this.disk, gpu: this.gpu };
    this.emit('perf', this.last);
  }

  _startGpu() {
    if (this.gpuProc || this.noGpu) return;
    const p = this.gpuProc = spawn(this.smi, ['--query-gpu=utilization.gpu,memory.used,memory.total,temperature.gpu', '--format=csv,noheader,nounits', '-l', String(Math.max(1, Math.round(this.every / 1000)))],
      { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    let buf = '';
    p.stdout.on('data', (b) => {
      buf += b;
      const lines = buf.split('\n');
      buf = lines.pop();
      const v = (lines.filter((l) => l.trim()).pop() || '').split(',').map((x) => parseFloat(x));
      if (p === this.gpuProc && v.length >= 4 && isFinite(v[0]) && v[2] > 0) this.gpu = { pct: v[0], used: v[1] * 1048576, total: v[2] * 1048576, temp: isFinite(v[3]) ? v[3] : null };
    });
    const gone = () => { if (p === this.gpuProc) { this.gpuProc = null; this.gpu = null; this.noGpu = true; } }; // no NVIDIA card, or it stopped working
    p.on('error', gone); p.on('exit', gone);
  }
  _stopGpu() { const p = this.gpuProc; this.gpuProc = null; this.gpu = null; p?.kill(); }
}

module.exports = { Perf };
