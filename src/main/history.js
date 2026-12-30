// Closed sessions: what was closed, when, and how to resume it. Newest first, in history.json.
const { EventEmitter } = require('events');
const fs = require('fs');
const path = require('path');
const { shq } = require('./util');

const MAX = 500;
const AGENTS = ['claude', 'codex'];
const psq = (s) => `'${String(s).replace(/'/g, "''")}'`; // PowerShell single-quote
const isDir = (d) => { try { return fs.statSync(d).isDirectory(); } catch { return false; } };

class History extends EventEmitter {
  constructor({ dir, sessions, vps, profiles }) {
    super();
    Object.assign(this, { sessions, vps, profiles, file: path.join(dir, 'history.json') });
    this.items = [];
    try { const d = JSON.parse(fs.readFileSync(this.file, 'utf8')); if (Array.isArray(d)) this.items = d; } catch {}
  }

  _save() {
    try { fs.writeFileSync(this.file + '.tmp', JSON.stringify(this.items, null, 1)); fs.renameSync(this.file + '.tmp', this.file); }
    catch (e) { console.error('history', e); }
    this.emit('changed');
  }

  // rec: the session record as it was. A conversation is listed once, where it was last closed.
  add(rec, task = null) {
    const conv = rec.agentSessionId || null;
    const id = `${rec.id}-${Date.now().toString(36)}`;
    const old = conv && this.items.find((e) => e.agentSessionId === conv);
    this.items = this.items.filter((e) => e !== old);
    this.items.unshift({ ...rec, id, autoName: this.sessions.autoNamed(rec), task: task || old?.task || null, closedAt: Date.now() });
    this.items.length = Math.min(this.items.length, MAX);
    this._save();
  }

  get(id) { return this.items.find((e) => e.id === id); }
  remove(id) { this.items = this.items.filter((e) => e.id !== id); this._save(); }
  clear() { this.items = []; this._save(); }

  // The open session that has this conversation, if any.
  openAs(e) { return e.agentSessionId ? this.sessions.records().find((r) => r.agentSessionId === e.agentSessionId) : null; }

  // Where to open it again: its folder, or the repo if it was a worktree that's gone. null: neither exists.
  folder(e) {
    if (e.host === 'vps' || isDir(e.cwd)) return e.cwd;
    const repo = String(e.cwd).replace(/[\\/](\.claude[\\/]worktrees|\.worktrees)[\\/].*$/, '');
    return repo !== e.cwd && isDir(repo) ? repo : null;
  }

  // What to type to resume it without ASEAT: { short, full }. full also goes to its folder and picks its
  // profile (PowerShell; bash for a VPS). null for terminals and conversations that weren't saved.
  command(e) {
    if (!AGENTS.includes(e.agent) || !this.sessions.canResume(e)) return null;
    const short = e.agent === 'codex' ? `codex resume ${e.agentSessionId}` : `claude --resume ${e.agentSessionId}`;
    if (e.host === 'vps') return { short, full: `cd ${shq(e.cwd)} && ${short}` };
    const dir = this.folder(e), p = e.profileDir && this.profiles.get(e.profileDir);
    const parts = [];
    if (dir) parts.push(`cd ${psq(dir)}`);
    if (p && !p.isDefault) parts.push(`$env:${e.agent === 'codex' ? 'CODEX_HOME' : 'CLAUDE_CONFIG_DIR'}=${psq(p.dir)}`);
    return { short, full: [...parts, short].join('; ') };
  }

  // For the UI. Conversations that are open again are left out until they're closed.
  list() {
    return this.items.filter((e) => !this.openAs(e)).map((e) => ({
      id: e.id, name: e.name, agent: e.agent, host: e.host, vpsId: e.vpsId, cwd: e.cwd, branch: e.branch || null, profileDir: e.profileDir,
      task: e.task, closedAt: e.closedAt, command: this.command(e), gone: !this.folder(e),
    }));
  }

  // Options for a new session that carries on where this one stopped (the same settings, and its
  // conversation if there is one). Throws if that can't work.
  async reopen(e) {
    if (e.host === 'vps' && !this.vps.configs().some((c) => c.id === (e.vpsId || 'vps'))) throw new Error('Its VPS was removed from Settings.');
    const cwd = this.folder(e);
    if (!cwd) throw new Error(`Its folder no longer exists: ${e.cwd}`);
    const resume = this.sessions.canResume(e);
    if (resume && e.host === 'vps' && await this.sessions.goneOnVps(e)) throw new Error('This conversation isn\'t on the VPS (deleted, or no message was sent in it).');
    const { id, createdAt, closedAt, task, branch, worktree, aliases, ...rest } = e;
    if (!resume) { delete rest.agentSessionId; delete rest.transcriptPath; }
    return { ...rest, cwd, name: this.sessions.uniqueName(e.name), resume };
  }
}

module.exports = { History };
