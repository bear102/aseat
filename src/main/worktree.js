// Removes a session's git worktree without touching what its links point to.
// On Windows `git worktree remove` deletes THROUGH junctions (e.g. node_modules linked to another
// worktree) and still reports success, so every folder link is taken out first.
const fs = require('fs');
const path = require('path');
const { run } = require('./util');
const fsp = fs.promises;

const WORKTREE = /[\\/](\.claude[\\/]worktrees|\.worktrees)[\\/]/;
const isWorktree = (p) => WORKTREE.test(p || '');
const gone = (p) => fsp.lstat(p).then(() => false, (e) => { if (e.code === 'ENOENT') return true; throw e; });
const real = (p) => { const r = fs.realpathSync.native(p); return process.platform === 'win32' ? r.toLowerCase() : r; };

// Every junction or symlink to a folder below dir (dangling ones too), never looking inside one.
// Throws if some folder can't be read: then we can't know it's safe.
async function folderLinks(dir) {
  const links = [], todo = [dir];
  while (todo.length) {
    const d = todo.pop();
    for (const e of await fsp.readdir(d, { withFileTypes: true })) {
      if (e.isFile()) continue;
      const p = path.join(d, e.name), st = await fsp.lstat(p);
      if (st.isSymbolicLink()) {
        const to = await fsp.stat(p).catch(() => null);
        if (!to || to.isDirectory()) links.push(p);
      } else if (st.isDirectory()) todo.push(p);
    }
  }
  return links;
}

// Remove the link itself, never recursively, and check that its target still has its content.
async function unlinkFolder(link) {
  const target = await fsp.realpath(link).catch(() => null); // null: it points nowhere
  const before = target ? (await fsp.readdir(target)).length : 0;
  if (!(await fsp.lstat(link)).isSymbolicLink()) throw new Error('it is not a link any more');
  if (process.platform === 'win32') await fsp.rmdir(link); else await fsp.unlink(link);
  if (!await gone(link)) throw new Error('the link is still there');
  if (target) {
    const after = (await fsp.readdir(target)).length;
    if (before && !after) throw new Error(`its target is empty now: ${target}`);
  }
}

// { ok, links: [removed links], error }. Anything git would refuse is checked before a link is touched.
async function removeWorktree(dir, { git = (args) => run('git', args, { timeout: 600000 }), unlink = unlinkFolder } = {}) {
  const links = [];
  const no = (why) => ({ ok: false, links, error: `The worktree was not removed: ${why}\n${dir}` +
    (links.length ? `\nThese links in it were removed (what they point to was not touched):\n${links.join('\n')}` : '') });
  try {
    if (await gone(dir)) return { ok: true, links };
    if ((await fsp.lstat(dir)).isSymbolicLink()) return no('the folder is itself a link.');
    const r = await git(['-C', dir, 'rev-parse', '--show-toplevel', '--git-common-dir']);
    if (r.code !== 0) return no(r.stderr.trim());
    const [top, common] = r.stdout.trim().split(/\r?\n/);
    if (real(top) !== real(dir)) return no(`the session's folder is not the top of a worktree (that is ${path.resolve(top)}).`);
    const main = path.dirname(path.resolve(dir, common));
    const list = await git(['-C', main, 'worktree', 'list', '--porcelain']);
    if (list.code !== 0) return no(list.stderr.trim());
    const entry = list.stdout.split(/\r?\n\r?\n/).map((b) => b.split(/\r?\n/)).slice(1) // the first one is the main folder
      .find((b) => { try { return real(b[0].replace(/^worktree /, '')) === real(dir); } catch { return false; } });
    if (!entry) return no('git does not list it as a worktree.');
    if (entry.some((l) => /^locked\b/.test(l))) return no('it is locked in git.');
    const st = await git(['-C', dir, 'status', '--porcelain', '--ignore-submodules=none']);
    if (st.code !== 0) return no(st.stderr.trim());
    if (st.stdout.trim()) return no('it has uncommitted changes or new files.');

    let found;
    try { found = await folderLinks(dir); } catch (e) { return no(`couldn't check it for links to other folders (${e.message}).`); }
    for (const l of found) {
      try { await unlink(l); } catch (e) { return no(`a link to another folder couldn't be removed safely: ${l} (${e.message}).`); }
      links.push(l);
    }

    const rm = await git(['-C', main, 'worktree', 'remove', dir]);
    if (await gone(dir)) return rm.code === 0 ? { ok: true, links } : { ok: false, links, error: `The worktree's folder is gone, but git reported a problem:\n${rm.stderr.trim()}\n${dir}` };
    const half = await gone(path.join(dir, '.git'));
    const why = rm.stderr.trim() || 'the folder is still there.';
    return half ? { ok: false, links, error: `The worktree was only partly deleted. What's left is still in the folder:\n${dir}\n${why}` } : no(`${why}\nSome of its files may already be deleted.`);
  } catch (e) { return no(e.message); }
}

module.exports = { removeWorktree, folderLinks, isWorktree };
