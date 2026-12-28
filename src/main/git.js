// Git operations for a session's folder, local or on the VPS (same commands, via ssh).
const { run, shq } = require('./util');
const { VPS_GIT_ENV } = require('./github');

class Git {
  constructor(vps, github) { this.vps = vps; this.github = github; }

  async _git(rec, args, { timeout = 60000 } = {}) {
    if (rec.host === 'vps') {
      return this.vps.of(rec).run(`${VPS_GIT_ENV}cd ${shq(rec.cwd)} && git ${args.map(shq).join(' ')}`, { timeout });
    }
    return run('git', ['-C', rec.cwd, ...args], { timeout, env: { ...process.env, ...this.github?.sessionEnv(process.env) } });
  }

  // Branch, upstream, ahead/behind, and files grouped like VS Code: staged / changes / untracked / conflicts.
  async status(rec) {
    const r = await this._git(rec, ['status', '--porcelain=v1', '-b', '-uall']);
    if (r.code !== 0) {
      const err = (r.stderr || 'not a git repository').trim();
      return { ok: false, error: err, notRepo: /not a git repository/i.test(err) };
    }
    const lines = r.stdout.split('\n').filter(Boolean);
    const head = lines.shift() || '';
    const m = head.match(/^## (?:No commits yet on )?([^.\s]+)(?:\.\.\.(\S+))?(?: \[(.*)\])?/);
    const info = { ok: true, branch: m?.[1] || '?', upstream: m?.[2] || null, ahead: 0, behind: 0,
      staged: [], changes: [], untracked: [], conflicts: [] };
    const ab = m?.[3] || '';
    info.ahead = +(ab.match(/ahead (\d+)/)?.[1] || 0);
    info.behind = +(ab.match(/behind (\d+)/)?.[1] || 0);
    for (const l of lines) {
      const x = l[0], y = l[1];
      let file = l.slice(3);
      if (file.includes(' -> ')) file = file.split(' -> ')[1];
      file = file.replace(/^"(.*)"$/, '$1');
      if (x === '?' && y === '?') info.untracked.push({ file, code: 'U' });
      else if (x === 'U' || y === 'U' || (x === 'A' && y === 'A') || (x === 'D' && y === 'D')) info.conflicts.push({ file, code: '!' });
      else {
        if (x !== ' ') info.staged.push({ file, code: x });
        if (y !== ' ') info.changes.push({ file, code: y });
      }
    }
    Object.assign(info, await this.repo(rec));
    return info;
  }

  // Which repository a session's folder belongs to: its top folder and origin URL (cached per folder,
  // since these rarely change and VPS calls cost an ssh round trip).
  async repo(rec) {
    this.repoCache ||= new Map();
    const key = `${rec.host}|${rec.cwd}`;
    const hit = this.repoCache.get(key);
    if (hit && Date.now() - hit.at < 60000) return hit.v;
    const [top, origin] = await Promise.all([
      this._git(rec, ['rev-parse', '--show-toplevel']), this._git(rec, ['config', '--get', 'remote.origin.url'])]);
    const root = top.code === 0 ? top.stdout.trim() : null;
    const v = { root, repoName: root ? root.split(/[\\/]/).filter(Boolean).pop() : null, origin: origin.stdout.trim() || null };
    this.repoCache.set(key, { at: Date.now(), v });
    return v;
  }

  // Create a GitHub repo for a folder that has none, add it as origin, and push the current branch.
  async publish(rec, { name, description, isPrivate, push }) {
    const st = await this.status(rec);
    if (!st.ok) return { ok: false, error: st.error };
    if (st.origin) return { ok: false, error: `This repo already has an origin: ${st.origin}` };
    if (push && rec.host === 'vps' && !this.github.state().vps) return { ok: false, error: 'This folder is on the VPS. Turn on "Use on my VPS" in Settings > GitHub first, or untick pushing.' };
    const r = await this.github.createRepo({ name, description, isPrivate });
    if (!r.ok) return r;
    const add = await this._git(rec, ['remote', 'add', 'origin', r.cloneUrl]);
    this.repoCache?.delete(`${rec.host}|${rec.cwd}`);
    if (add.code !== 0) return { ...r, warning: `The repo was created, but adding it as origin failed: ${add.stderr.trim()}` };
    const commits = (await this._git(rec, ['rev-parse', '--verify', '-q', 'HEAD'])).code === 0;
    if (!push || !commits) return { ...r, pushed: false, noCommits: !commits };
    if (rec.host === 'vps') await this.github.syncVps(); // the VPS has to know the new repo first
    const p = await this.action(rec, 'push');
    return p.ok ? { ...r, pushed: true } : { ...r, pushed: false, warning: `The repo was created and set as origin, but the push failed:\n${p.output}` };
  }

  // A local folder picked as the source to copy to the VPS: what exactly would be pushed and cloned.
  async inspectLocal(dir) {
    if (!dir) return { ok: false, error: 'No folder chosen.' };
    const g = (...a) => run('git', ['-C', dir, ...a], { timeout: 8000 });
    const top = await g('rev-parse', '--show-toplevel');
    if (top.code !== 0) return { ok: false, error: 'Not a git repository.' };
    const [br, origin, st] = await Promise.all([g('rev-parse', '--abbrev-ref', 'HEAD'), g('config', '--get', 'remote.origin.url'),
      g('status', '--porcelain')]);
    const root = top.stdout.trim();
    return { ok: true, root, name: root.split(/[\\/]/).filter(Boolean).pop(), branch: br.stdout.trim(),
      origin: origin.stdout.trim() || null, dirty: st.stdout.split('\n').filter(Boolean).length };
  }

  async diff(rec, file, { staged = false, untracked = false } = {}) {
    let r;
    if (untracked) r = await this._git(rec, ['diff', '--no-color', '--no-index', '--', '/dev/null', file]);
    else r = await this._git(rec, ['diff', '--no-color', ...(staged ? ['--cached'] : []), '--', file]);
    return r.stdout || r.stderr;
  }

  async log(rec, n = 20) {
    const r = await this._git(rec, ['log', `-${n}`, '--pretty=format:%h%x09%an%x09%ar%x09%s']);
    return r.stdout.split('\n').filter(Boolean).map((l) => { const [hash, author, when, subject] = l.split('\t'); return { hash, author, when, subject }; });
  }

  async branches(rec) {
    const r = await this._git(rec, ['branch', '--format=%(refname:short)']);
    return r.stdout.split('\n').map((s) => s.trim()).filter(Boolean);
  }

  // action: stage | unstage | discard | stageAll | unstageAll | commit | push | pull | fetch | checkout | newBranch
  async action(rec, action, arg) {
    const files = Array.isArray(arg) ? arg : arg ? [arg] : [];
    const map = {
      stage: ['add', '--', ...files],
      unstage: ['restore', '--staged', '--', ...files],
      discard: ['restore', '--', ...files],
      discardUntracked: ['clean', '-f', '--', ...files],
      stageAll: ['add', '-A'],
      unstageAll: ['reset', '-q'],
      commit: ['commit', '-m', String(arg || '')],
      push: ['push', '-u', 'origin', 'HEAD'],
      pull: ['pull', '--ff-only'],
      fetch: ['fetch', '--all', '--prune'],
      checkout: ['checkout', String(arg || '')],
      newBranch: ['checkout', '-b', String(arg || '')],
      init: ['init', '-b', 'main'],
    };
    const args = map[action];
    if (!args) return { ok: false, output: `unknown git action ${action}` };
    if (action === 'commit' && !String(arg || '').trim()) return { ok: false, output: 'Commit message is empty.' };
    const r = await this._git(rec, args, { timeout: 180000 });
    return { ok: r.code === 0, output: (r.stdout + r.stderr).trim() };
  }
}

module.exports = { Git };
