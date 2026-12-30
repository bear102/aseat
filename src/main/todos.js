// To-dos: what agents need from the user (atctl todo), kept per board, with the user's answers going back to
// the agent. The user can add their own too. Saved in %APPDATA%\aseat\todos: todos.json, and a folder per
// to-do with copies of its pictures and files, so they still open after the agent has cleaned up.
const { EventEmitter } = require('events');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const { shq } = require('./util');

const KEEP_DONE = 100, MAX_FILES = 12, MAX_SIZE = 100 * 1024 * 1024, MAX_TEXT = 40000, MAX_OPEN = 30;
const IMAGE = /^(png|jpe?g|gif|webp|bmp|svg)$/, VIDEO = /^(mp4|webm|mov)$/;
const OPENABLE = /^(png|jpe?g|gif|webp|bmp|pdf|txt|md|csv|json|log|mp4|webm|mov|mp3|wav)$/; // the rest is only shown in its folder: it could run something
const line = (s, max) => String(s ?? '').replace(/[\x00-\x1f\x7f-\x9f]+/g, ' ').trim().slice(0, max);
const extOf = (name) => (/\.([a-z0-9]{1,8})$/i.exec(name)?.[1] || '').toLowerCase();

class Todos extends EventEmitter {
  // boards: () => settings.boards. tell(sid, text): types it into the session, false if it isn't running.
  constructor({ dir, sessions, vps, boards, tell }) {
    super();
    Object.assign(this, { dir: path.join(dir, 'todos'), sessions, vps, boards, tell });
    this.file = path.join(this.dir, 'todos.json');
    this.items = [];
    try { const d = JSON.parse(fs.readFileSync(this.file, 'utf8')); if (Array.isArray(d)) this.items = d; } catch {}
  }

  _save() {
    let done = 0;
    for (const t of [...this.items].sort((a, b) => (b.done?.at || 0) - (a.done?.at || 0))) if (t.done && ++done > KEEP_DONE) this._drop(t);
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      fs.writeFileSync(this.file + '.tmp', JSON.stringify(this.items, null, 1)); fs.renameSync(this.file + '.tmp', this.file);
    } catch (e) { console.error('todos', e); }
    this.emit('changed', this.list());
  }
  _drop(t) {
    this.items = this.items.filter((x) => x !== t);
    if (/^[a-z0-9]+$/.test(t.id)) fs.rm(path.join(this.dir, t.id), { recursive: true, force: true }, () => {});
  }

  get(id) { return this.items.find((t) => t.id === id); }
  _need(id) { const t = this.get(id); if (!t) throw new Error(`There is no to-do ${id}`); return t; }
  boardOf(sid) { return (this.boards() || []).find((b) => b.ids?.includes(sid)); }

  // On the board its session is on now, or was on when it posted it.
  list() {
    return this.items.map((t) => {
      const s = t.sid && this.sessions.get(t.sid);
      return { ...t, from: s?.name || t.name, open: !!s, boardId: (s && this.boardOf(t.sid)?.id) || t.boardId,
        files: t.files.map((f) => ({ ...f, url: pathToFileURL(path.join(this.dir, t.id, f.file)).href })) };
    });
  }

  // From a session (sid), or the user's own (sid null, with boardId). files: absolute paths on that session's machine.
  async add(sid, p) {
    const rec = sid ? this.sessions.get(sid) : null;
    if (sid && !rec) throw new Error('this only works inside an ASEAT session');
    const title = line(p.title, 200), files = Array.isArray(p.files) ? p.files.map(String) : [];
    if (!title) throw new Error('give it a title');
    if (files.length > MAX_FILES) throw new Error(`at most ${MAX_FILES} files`);
    if (files.length && p.sandbox) throw new Error('files can\'t be attached from inside a sandbox. Run this outside it, or give their paths in the text');
    if (sid && this.items.filter((t) => t.sid === sid && !t.done).length >= MAX_OPEN) throw new Error(`you already have ${MAX_OPEN} open to-dos. Take back those that no longer matter: atctl todo done ID`);
    let id; do id = crypto.randomBytes(3).toString('hex').slice(0, 5); while (this.get(id));
    const board = sid ? this.boardOf(sid) : (this.boards() || []).find((b) => b.id === p.boardId);
    const t = { id, sid: sid || null, name: rec?.name || null, boardId: board?.id || null, boardName: board?.name || null, notice: !!p.notice, urgent: !!p.urgent, title,
      text: String(p.text || '').replace(/\r\n?/g, '\n').slice(0, MAX_TEXT), options: (Array.isArray(p.options) ? p.options : []).map((o) => line(o, 120)).filter(Boolean).slice(0, 8), files: [], checks: [], at: Date.now(), done: null };
    const dir = path.join(this.dir, id);
    try {
      for (const [i, src] of files.entries()) t.files.push(await this._take(rec, src, dir, i));
    } catch (e) { fs.rmSync(dir, { recursive: true, force: true }); throw e; }
    this.items.unshift(t);
    this._save();
    this.emit('added', t);
    return t;
  }

  async _take(rec, src, dir, i) {
    const name = line(src.split(/[\\/]/).pop(), 120), ext = extOf(name), file = `${i}${ext ? '.' + ext : ''}`, to = path.join(dir, file);
    fs.mkdirSync(dir, { recursive: true });
    if (rec?.host === 'vps') {
      const v = this.vps.of(rec), r = await v.run(`stat -Lc '%F|%s' -- ${shq(src)}`);
      const [kind, size] = r.stdout.trim().split('|');
      if (r.code !== 0 || !/^regular/.test(kind)) throw new Error(`can't read ${src}`);
      if (+size > MAX_SIZE) throw new Error(`${name} is over 100 MB`);
      await v.fetch(`cat -- ${shq(src)}`, to);
    } else {
      let st; try { st = fs.statSync(src); } catch {}
      if (!st?.isFile()) throw new Error(`can't read ${src}`);
      if (st.size > MAX_SIZE) throw new Error(`${name} is over 100 MB`);
      await fs.promises.copyFile(src, to);
    }
    return { name, file, kind: IMAGE.test(ext) ? 'image' : VIDEO.test(ext) ? 'video' : 'file' };
  }

  // The user's answer. done: tick it off too. Returns { told }: whether the agent got a message (null: none was needed).
  answer(id, { option, note, done } = {}) {
    const t = this._need(id);
    note = String(note || '').trim().slice(0, 4000); option = line(option, 120);
    if (done) t.done = { at: Date.now(), by: 'user' };
    if (note || option) (t.answers ||= []).push({ at: Date.now(), option: option || undefined, note: note || undefined });
    let told = null;
    if (t.sid && (note || option || (done && !t.notice))) {
      const what = option ? `the user chose "${option}"` : done && !t.notice ? 'the user marked it done' : 'the user replied';
      told = !!this.tell(t.sid, `[ASEAT ${t.notice ? 'notice' : 'to-do'} ${t.id} "${t.title}": ${what}]${note ? ` ${note}` : ''}`);
    }
    this._save();
    return { told };
  }
  check(id, i, on) { const t = this._need(id); t.checks = t.checks.filter((x) => x !== i); if (on) t.checks.push(i); this._save(); }
  reopen(id) { this._need(id).done = null; this._save(); }
  remove(id) { this._drop(this._need(id)); this._save(); }
  clearDone(ids) { for (const t of [...this.items]) if (t.done && ids.includes(t.id)) this._drop(t); this._save(); }
  // A closed session was opened again from the history, with a new id.
  adopt(from, to) { let n = 0; for (const t of this.items) if (t.sid === from) { t.sid = to; n++; } if (n) this._save(); }

  // { file, open }: a file to open, or (open: false) only to show in its folder.
  fileOf(id, i) { const f = this._need(id).files[i]; if (!f) throw new Error('no such file'); return { file: path.join(this.dir, id, f.file), open: OPENABLE.test(extOf(f.file)) }; }

  // atctl todo
  async ctl(sid, p) {
    if (p.op === 'add') { const t = await this.add(sid, p); return { ok: true, id: t.id, board: t.boardName, notice: t.notice }; }
    const mine = this.items.filter((t) => t.sid === sid);
    if (p.op === 'list') return { ok: true, items: mine.slice(0, 40).map((t) => ({ id: t.id, title: t.title, notice: t.notice, at: t.at, done: t.done, answers: t.answers || [] })) };
    if (p.op === 'done') {
      const t = mine.find((x) => x.id === p.id);
      if (!t) return { ok: false, error: `you have no to-do ${p.id} (see: atctl todo list)` };
      if (!t.done) { t.done = { at: Date.now(), by: 'agent' }; this._save(); }
      return { ok: true, id: t.id };
    }
    return { ok: false, error: 'unknown atctl todo command' };
  }
}

module.exports = { Todos };
