// Claude / Codex profiles = config folders in your home dir.
// Claude: ~/.claude (default, no env var) and ~/.claude-<name> (CLAUDE_CONFIG_DIR).
// Codex:  ~/.codex  (default)             and ~/.codex-<name>  (CODEX_HOME).
const fs = require('fs');
const os = require('os');
const path = require('path');

const HOME = os.homedir();
const COLORS = ['#d97757', '#4ea1ff', '#5fd068', '#c678dd', '#e5c07b', '#56b6c2', '#e06c75'];

class Profiles {
  constructor(store) { this.store = store; }

  overrides() { return this.store.data.profiles; }
  _override(dir) { return this.overrides().find((o) => samePath(o.dir, dir)) || {}; }

  list() {
    const out = [];
    let entries = [];
    try { entries = fs.readdirSync(HOME, { withFileTypes: true }); } catch {}
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const m = e.name.match(/^\.(claude|codex)(?:-(.+))?$/);
      if (!m) continue;
      const agent = m[1];
      const dir = path.join(HOME, e.name);
      if (agent === 'claude' && !isClaudeConfig(dir)) continue;
      const isDefault = !m[2];
      const ov = this._override(dir);
      out.push({
        dir, agent, isDefault,
        name: ov.name || (isDefault ? `${agent} (default)` : m[2]),
        color: ov.color || COLORS[out.length % COLORS.length],
        hidden: !!ov.hidden,
        account: agent === 'claude' ? accountFor(dir, isDefault) : null,
      });
    }
    return out.sort((a, b) => (a.agent + !a.isDefault + a.name).localeCompare(b.agent + !b.isDefault + b.name));
  }

  get(dir) { return this.list().find((p) => samePath(p.dir, dir)); }

  // Env vars to start an agent with this profile. Default profile = no var.
  envFor(dir, agent) {
    if (!dir) return {};
    const p = this.get(dir);
    if (!p || p.isDefault) return {};
    if (agent === 'codex') return { CODEX_HOME: p.dir };
    if (this.store.data.settings.shareClaudeMd !== false) importGlobalMemory(p.dir);
    return { CLAUDE_CONFIG_DIR: p.dir };
  }

  create(agent, name) {
    const safe = String(name).toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-|-$/g, '');
    if (!safe) throw new Error('invalid name');
    const dir = path.join(HOME, `.${agent}-${safe}`);
    if (fs.existsSync(dir)) throw new Error(`${dir} already exists`);
    fs.mkdirSync(dir);
    if (agent === 'claude') fs.writeFileSync(path.join(dir, 'settings.json'), '{}\n');
    return dir;
  }

  setOverride(dir, patch) {
    let ov = this.overrides().find((o) => samePath(o.dir, dir));
    if (!ov) { ov = { dir }; this.overrides().push(ov); }
    Object.assign(ov, patch);
    this.store.save();
  }
}

// With CLAUDE_CONFIG_DIR set, Claude stops loading ~/.claude/CLAUDE.md. Importing it from the
// profile's own CLAUDE.md keeps your global instructions in every profile (and silences the warning).
const GLOBAL_IMPORT = '@~/.claude/CLAUDE.md';
function importGlobalMemory(dir) {
  if (!fs.existsSync(path.join(HOME, '.claude', 'CLAUDE.md'))) return;
  const f = path.join(dir, 'CLAUDE.md');
  let cur = '';
  try { cur = fs.readFileSync(f, 'utf8'); } catch {}
  if (cur.split(/\r?\n/).some((l) => l.trim() === GLOBAL_IMPORT)) return;
  try { fs.writeFileSync(f, `${GLOBAL_IMPORT}\n${cur ? '\n' + cur : ''}`); } catch {}
}

function isClaudeConfig(dir) {
  return ['settings.json', '.credentials.json', 'projects', 'plugins', '.claude.json'].some((f) => fs.existsSync(path.join(dir, f)));
}

// Logged-in account email, read-only. Default profile keeps its config in ~/.claude.json.
function accountFor(dir, isDefault) {
  const f = isDefault ? path.join(HOME, '.claude.json') : path.join(dir, '.claude.json');
  try {
    const j = JSON.parse(fs.readFileSync(f, 'utf8'));
    return j.oauthAccount?.emailAddress || null;
  } catch { return null; }
}

function samePath(a, b) { return a && b && path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase(); }

module.exports = { Profiles, samePath };
