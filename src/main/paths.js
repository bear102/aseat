// File and folder paths that agents print in a terminal: which ones are real, and opening them.
// A click must never run anything: only the types in OPENS go to their default app (Windows would execute
// a .js or .bat). Other text opens in VS Code; the rest is only shown in File Explorer.
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const { fileURLToPath } = require('url');
const { shq } = require('./util');
const { bashPath } = require('./vps');

const OPENS = new Set(('png jpg jpeg jfif gif webp bmp tif tiff ico svg avif heic heif mp4 m4v mov mkv webm avi wmv mpg mpeg ' +
  'mp3 wav m4a aac flac ogg oga opus wma aiff mid midi pdf docx xlsx pptx odt ods odp rtf csv epub html htm zip 7z psd').split(' '));
const VPS_MAX = 300 * 1024 * 1024; // largest VPS file fetched on a click
const ONVPS = /^\/(root|home|var|etc|opt|srv|mnt|usr|tmp)\//;

class Paths {
  // openPath(p) -> error text or '', openCode(p, line) -> { ok }, reveal(p), oldDirs(id) -> folders a session was in
  constructor({ vps, openPath, openCode, reveal, oldDirs = () => [] }) { Object.assign(this, { vps, openPath, openCode, reveal, oldDirs }); }

  // Text on screen -> { host, path, vpsId (for a session on a VPS) }, or null if it can't be a path. Network paths (\\server\share) are
  // refused: only looking at one makes Windows log in to that server.
  resolve(rec, text, base = rec.cwd) {
    let t = String(text || '');
    if (!t || t.length > 1000 || /[\0-\x1f]/.test(t)) return null;
    if (/^file:/i.test(t)) {
      try {
        const u = new URL(t);
        if (/^\/[a-z]:/i.test(u.pathname)) { u.host = ''; t = fileURLToPath(u); } else t = decodeURIComponent(u.pathname);
      } catch { return null; }
    }
    if (rec.host === 'vps' && this.vps.get?.(rec.vpsId)?.windows()) t = t.replace(/^~\\/, '~/').replace(/^(?:[a-z]:[\\/]|\.{0,2}[\\/]|[^\\/:]+\\).*/i, (m) => bashPath(m)); // C:\x -> /c/x
    const drive = /^[a-z]:[\\/]/i.test(t), onVps = rec.host === 'vps';
    if (!drive && (onVps ? !t.includes('\\') : ONVPS.test(t) && this.vps.main() && !/^\/tmp\//.test(t))) {
      const at = onVps ? { vpsId: rec.vpsId } : {}; // a PC session may mean any server: open() looks
      if (/^~\//.test(t)) return { host: 'vps', ...at, path: `~/${path.posix.normalize(t.slice(2))}` };
      return { host: 'vps', ...at, path: path.posix.resolve('/', onVps ? rec.cwd : '/', t).replace(/(.)\/$/, '$1') };
    }
    if (onVps && !drive) return null;
    t = t.replace(/^~(?=$|[\\/])/, () => os.homedir())
      .replace(/^%(\w+)%/, (m, k) => process.env[k] || m)
      .replace(/^\/([a-z])(?=\/|$)/i, (m, d) => `${d.toUpperCase()}:`).replace(/^([a-z]:)$/i, '$1\\') // Git Bash: /c/Users
      .replace(/^\/tmp(?=\/|$)/, () => os.tmpdir());
    if (/^[\\/]/.test(t) || t.slice(2).includes(':') || (t[1] === ':' && !/^[a-z]:[\\/]/i.test(t))) return null;
    const p = path.resolve(base, t);
    return /^[a-z]:\\/i.test(p) ? { host: 'local', path: p } : null;
  }

  // Where a relative path may start: the agent's folder now, the ones it was in before, and the top of its
  // repo (git prints paths from there).
  async _bases(rec) {
    if (rec.host === 'vps') return [rec.cwd];
    const out = [rec.cwd, ...this.oldDirs(rec.id)];
    for (let d = path.resolve(rec.cwd), up; ; d = up) {
      if (await fsp.stat(path.join(d, '.git')).catch(() => null)) { out.push(d); break; }
      if ((up = path.dirname(d)) === d) break;
    }
    return [...new Set(out)];
  }

  // For each spot on screen, a list of texts it could be, longest first: [{ text, plain }]. Returns
  // { i, host, path, dir } for the first one that exists, or null. The VPS isn't asked on every mouse
  // move, so there only the plain one counts, and only if it clearly looks like a path.
  async check(rec, spots) {
    const bases = await this._bases(rec);
    // Most guesses share their first folders, so going down from the top and remembering what isn't there
    // rules out nearly all of them without asking the disk.
    const seen = new Map();
    const stat = (p) => {
      if (!seen.has(p)) {
        const up = path.dirname(p), get = () => fsp.stat(p).catch(() => null);
        seen.set(p, up === p ? get() : stat(up).then((d) => (d ? get() : null)));
      }
      return seen.get(p);
    };
    return Promise.all((spots || []).slice(0, 60).map(async (ends) => {
      for (let i = 0; i < Math.min(ends.length, 800); i++) {
        const { text, plain } = ends[i], r = this.resolve(rec, text);
        if (!r) continue;
        if (r.host === 'vps') {
          const name = path.posix.basename(r.path);
          if (plain && (/^(\/[^/]+\/[^/]|~\/.|\.\.?\/.|file:|[a-z]:[\\/].)/i.test(text) || (/[^/]\/[^/]/.test(text) && /\.[a-z]\w{0,9}$/i.test(name) && !/^[\w-]+(\.[\w-]+)*\.(com|org|net|io|dev|ai|app)\//i.test(text)))) return { i, ...r };
          continue;
        }
        for (const p of new Set(bases.map((b) => this.resolve(rec, text, b)?.path))) {
          const st = p && await stat(p);
          if (st && (st.isDirectory() || st.isFile())) return { i, host: 'local', path: p, dir: st.isDirectory() };
        }
      }
      return null;
    }));
  }

  async open({ host, path: p, vpsId }, line) {
    if (host !== 'vps') return this._openLocal(this._local(p), line);
    const q = this._q(p), servers = vpsId ? [this.vps.get(vpsId)] : this.vps.hosts();
    const seen = await Promise.all(servers.map(async (v) => {
      const r = await v.run(`if [ -d ${q} ]; then echo dir; elif [ -f ${q} ]; then stat -Lc %s -- ${q}; else echo none; fi`);
      return { v, kind: r.stdout.trim(), error: r.code !== 0 && (r.stderr.trim() || 'Can\'t reach the VPS') };
    }));
    const { v, kind } = seen.find((s) => !s.error && s.kind !== 'none') || {};
    if (!v) {
      const errors = seen.filter((s) => s.error).map((s) => (seen.length > 1 ? `${s.v.name}: ${s.error}` : s.error));
      throw new Error(errors.length === seen.length ? errors.join('\n') || 'No VPS is set up' : [`Not found on the VPS:\n${p}`, ...errors].join('\n'));
    }
    if (kind === 'dir') return { ok: true, vpsDir: p };
    if (+kind > VPS_MAX) throw new Error(`That file is ${Math.round(kind / 1048576)} MB, too big to open from here. Download it from the Files panel instead.`);
    return this._openLocal(await this._fetch(v, p, +kind), line);
  }

  show(p) { p = this._local(p); if (!fs.existsSync(p)) throw new Error(`It's not there any more:\n${p}`); this.reveal(p); return { ok: true }; }
  async code(p, line) { const r = await this.openCode(this._local(p), line); if (!r.ok) throw new Error(r.error); return r; }

  _local(p) { if (!/^[a-z]:\\/i.test(p) || p.slice(2).includes(':')) throw new Error('Not a path on this PC'); return p; }
  _q(p) { return p.startsWith('~/') ? `"$HOME"/${shq(p.slice(2))}` : shq(p); }

  async _openLocal(p, line) {
    const st = await fsp.stat(p).catch(() => null);
    if (!st) throw new Error(`It's not there any more:\n${p}`);
    if (st.isDirectory()) { const err = await this.openPath(p); if (err) throw new Error(err); return { ok: true, how: 'folder' }; }
    if (OPENS.has(path.extname(p).slice(1).toLowerCase()) && !(await this.openPath(p))) return { ok: true, how: 'app' };
    if (await this._isText(p) && (await this.openCode(p, line)).ok) return { ok: true, how: 'code' };
    this.reveal(p);
    return { ok: true, how: 'shown' };
  }
  async _isText(p) {
    const f = await fsp.open(p, 'r');
    try { const { bytesRead, buffer } = await f.read(Buffer.alloc(4096), 0, 4096, 0); return !buffer.subarray(0, bytesRead).includes(0); } finally { await f.close(); }
  }

  // Copy of a VPS file in the temp folder, read-only so nobody edits it thinking it's the original.
  async _fetch(vps, p, size) {
    const base = path.join(os.tmpdir(), 'aseat-vps');
    await fsp.mkdir(base, { recursive: true });
    for (const d of await fsp.readdir(base)) { // copies from earlier days
      const old = path.join(base, d), st = await fsp.stat(old).catch(() => null);
      if (st && Date.now() - st.mtimeMs > 864e5) await fsp.rm(old, { recursive: true, force: true }).catch(() => {});
    }
    const name = path.posix.basename(p).replace(/[<>:"\\|?*\x00-\x1f]/g, '_').replace(/[. ]+$/, '') || 'file';
    const to = path.join(await fsp.mkdtemp(path.join(base, 'f-')), name);
    await vps.fetch(`cat -- ${this._q(p)}`, to);
    if ((await fsp.stat(to)).size < size) throw new Error('The download was cut short');
    await fsp.chmod(to, 0o444).catch(() => {});
    return to;
  }
}

module.exports = { Paths, OPENS };
