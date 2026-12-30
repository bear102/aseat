// File explorer for a session's folder, on this PC or the VPS. Paths from the UI are relative to that
// folder ('/' separators, '' = the folder itself) and may not leave it. Nothing here overwrites: copies
// get a free name ("a (2).txt"), moves and renames onto an existing name fail.
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { spawn } = require('child_process');
const { shq } = require('./util');

const MAX = 1000; // entries shown per folder
const HIDE = new Set(['.git']);
const exists = (p) => fsp.lstat(p).then(() => true, () => false);
const inside = (dir, p) => { const r = path.relative(dir, p); return r !== '..' && !r.startsWith('..' + path.sep) && !path.isAbsolute(r); };
const badName = (n) => !n || n === '.' || n === '..' || /[\\/\0\r\n]/.test(n);
const tarExe = () => { const t = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe'); return fs.existsSync(t) ? t : 'tar'; };

async function freeName(dir, name, isDir) {
  const ext = isDir ? '' : path.extname(name), base = ext ? name.slice(0, -ext.length) : name;
  let out = name;
  for (let i = 2; await exists(path.join(dir, out)); i++) out = `${base} (${i})${ext}`;
  return out;
}
const sorted = (list) => list.filter((e) => !HIDE.has(e.name))
  .sort((a, b) => (b.dir - a.dir) || a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));

class Files {
  constructor({ vps, trash }) { this.vps = vps; this.trash = trash; }

  abs(rec, rel = '') {
    if (rec.host === 'vps') {
      const root = path.posix.resolve('/', rec.cwd), p = path.posix.resolve(root, rel || '.');
      if (p !== root && !p.startsWith(root === '/' ? '/' : root + '/')) throw new Error('Outside this session\'s folder');
      return p;
    }
    const root = path.resolve(rec.cwd), p = path.resolve(root, rel || '.');
    if (!inside(root, p)) throw new Error('Outside this session\'s folder');
    return p;
  }

  // Several folders at once (one ssh call on the VPS). Returns { dir: [{ name, dir }] | null if unreadable }.
  async list(rec, dirs) {
    const out = {};
    if (rec.host === 'vps') {
      const cmd = dirs.map((d, i) => { const p = shq(this.abs(rec, d)); return `[ -d ${p} ] && { printf '#${i}\\0'; find -H ${p} -mindepth 1 -maxdepth 1 -printf '%Y\\t%f\\0' 2>/dev/null; }`; }).join('; ');
      const r = await this.vps.of(rec).run(`${cmd}; true`);
      if (r.code !== 0) throw new Error(r.stderr.trim() || 'Can\'t reach the VPS');
      let cur;
      for (const l of r.stdout.split('\0')) {
        if (/^#\d+$/.test(l)) cur = out[dirs[+l.slice(1)]] = [];
        else if (l && cur) { const i = l.indexOf('\t'); cur.push({ name: l.slice(i + 1), dir: l.slice(0, i) === 'd' }); }
      }
    } else {
      await Promise.all(dirs.map(async (d) => {
        const p = this.abs(rec, d);
        const list = await fsp.readdir(p, { withFileTypes: true }).catch(() => null);
        out[d] = list && await Promise.all(list.map(async (e) => ({ name: e.name,
          dir: e.isDirectory() || (e.isSymbolicLink() && await fsp.stat(path.join(p, e.name)).then((s) => s.isDirectory(), () => false)) })));
      }));
    }
    for (const d of dirs) {
      if (!out[d]) { out[d] = null; continue; }
      const all = sorted(out[d]);
      out[d] = all.slice(0, MAX);
      if (all.length > MAX) out[d].push({ more: all.length - MAX });
    }
    return out;
  }

  async rename(rec, from, to) {
    if (!from || !to || badName(path.posix.basename(to))) throw new Error('That name can\'t be used');
    const a = this.abs(rec, from), b = this.abs(rec, to);
    if (a === b) return;
    if (rec.host === 'vps') {
      const r = await this.vps.of(rec).run(`if [ -e ${shq(b)} ] || [ -L ${shq(b)} ]; then echo ${shq(`"${path.posix.basename(b)}" already exists there`)} >&2; exit 17; fi; mv -nT -- ${shq(a)} ${shq(b)}`);
      if (r.code !== 0) throw new Error(r.stderr.trim() || 'Couldn\'t move it');
      return;
    }
    if (inside(a, b) && a.toLowerCase() !== b.toLowerCase()) throw new Error('Can\'t move a folder into itself');
    if (a.toLowerCase() !== b.toLowerCase() && await exists(b)) throw new Error(`"${path.basename(b)}" already exists there`);
    await fsp.rename(a, b);
  }

  // Move items into a folder. Returns what was moved, so it can be undone even if a later one failed.
  async move(rec, rels, dest) {
    const done = [];
    for (const rel of rels) {
      const to = (dest ? dest + '/' : '') + path.posix.basename(rel);
      if (to === rel) continue;
      if (dest === rel || dest.startsWith(rel + '/')) return { ok: false, moved: done, error: 'Can\'t move a folder into itself' };
      try { await this.rename(rec, rel, to); done.push({ from: rel, to }); } catch (e) { return { ok: false, moved: done, error: e.message }; }
    }
    return { ok: true, moved: done };
  }

  // Copy files or folders from anywhere on this PC into the session's folder.
  async copyIn(rec, paths, dest) {
    const dir = this.abs(rec, dest), names = [];
    for (const src of paths.map((p) => path.resolve(p))) {
      const st = await fsp.stat(src);
      const name = path.basename(src);
      if (!name) throw new Error('Can\'t copy a whole drive');
      if (rec.host === 'vps') { names.push(await this._upload(rec, src, dir)); continue; }
      if (st.isDirectory() && inside(src, dir)) throw new Error('Can\'t copy a folder into itself');
      const free = await freeName(dir, name, st.isDirectory()), to = path.join(dir, free);
      try { await fsp.cp(src, to, { recursive: true, force: false, errorOnExist: true, verbatimSymlinks: true }); }
      catch (e) {
        if (e.code !== 'ERR_FS_CP_EEXIST' && e.code !== 'EEXIST') await fsp.rm(to, { recursive: true, force: true }).catch(() => {}); // our own half-made copy
        throw e;
      }
      names.push(free);
    }
    return { ok: true, names };
  }

  async create(rec, dest, name, isDir) {
    if (badName(name)) throw new Error('That name can\'t be used');
    const p = this.abs(rec, (dest ? dest + '/' : '') + name);
    if (rec.host === 'vps') {
      const r = await this.vps.of(rec).run(isDir ? `mkdir -- ${shq(p)}` : `set -C; : > ${shq(p)}`);
      if (r.code !== 0) throw new Error(/exist/i.test(r.stderr) ? `"${name}" already exists` : r.stderr.trim() || 'Couldn\'t create it');
      return;
    }
    try { if (isDir) await fsp.mkdir(p); else await fsp.writeFile(p, '', { flag: 'wx' }); }
    catch (e) { throw e.code === 'EEXIST' ? new Error(`"${name}" already exists`) : e; }
  }

  // Recycle Bin. Not offered on the VPS, where a delete couldn't be undone.
  async remove(rec, rels) {
    if (rec.host === 'vps') throw new Error('Not available on the VPS');
    for (const rel of rels) { if (!rel) throw new Error('Not the session\'s own folder'); await this.trash(this.abs(rec, rel)); }
  }

  // ----- VPS transfers: tar over ssh, unpacked in a temp folder first so nothing is overwritten -----
  _ssh(rec, cmd, stdio) {
    const v = this.vps.of(rec);
    return spawn(v._ssh(), [...v.batchArgs(), ...v.sshArgs(), v.shell(cmd)], { windowsHide: true, env: v.sshEnv(), stdio });
  }
  _pipe(from, to) {
    from.stdout.pipe(to.stdin);
    to.stdin.on('error', () => {});
    const end = (p) => new Promise((res) => { let err = '', out = ''; p.stderr?.on('data', (d) => (err += d)); if (p === to) p.stdout?.on('data', (d) => (out += d)); p.on('error', (e) => res({ code: 127, err: e.message, out })); p.on('close', (code) => res({ code, err: err.trim(), out })); });
    return Promise.all([end(from), end(to)]).then(([a, b]) => { if (a.code || b.code) throw new Error(b.err || a.err || 'Transfer failed'); return b.out; });
  }
  _upload(rec, src, dir) {
    const n = shq(path.basename(src));
    const cmd = `set -e; cd ${shq(dir)}; t=$(mktemp -d ./.aseat-XXXXXX); trap 'rm -rf "$t"' EXIT; tar -xf - -C "$t"; n=${n}; b=$n; x=; ` +
      'case "$n" in ?*.*) [ -d "$t/$n" ] || { b=${n%.*}; x=.${n##*.}; } ;; esac; i=1; o=$n; ' +
      'while [ -e "./$o" ] || [ -L "./$o" ]; do i=$((i+1)); o="$b ($i)$x"; done; mv -nT -- "$t/$n" "./$o"; printf %s "$o"';
    const tar = spawn(tarExe(), ['-cf', '-', '-C', path.dirname(src), `./${path.basename(src)}`], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    return this._pipe(tar, this._ssh(rec, cmd, ['pipe', 'pipe', 'pipe']));
  }
  async download(rec, rels, destDir) {
    const names = [];
    for (const rel of rels) {
      const p = this.abs(rec, rel), name = path.posix.basename(p);
      const tmp = await fsp.mkdtemp(path.join(destDir, '.aseat-'));
      try {
        await this._pipe(this._ssh(rec, `tar -cf - -C ${shq(path.posix.dirname(p))} ${shq('./' + name)}`, ['ignore', 'pipe', 'pipe']),
          spawn(tarExe(), ['-xf', '-', '-C', tmp], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }));
        const got = path.join(tmp, name), free = await freeName(destDir, name, (await fsp.lstat(got)).isDirectory());
        await fsp.rename(got, path.join(destDir, free));
        names.push(free);
      } finally { await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {}); }
    }
    return { ok: true, names };
  }
}

module.exports = { Files };
