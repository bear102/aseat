// Plugins and skills manager, per profile (and per project for skills).
// Plugins go through `claude plugin ...` so Claude stays the source of truth.
// Skills are folders with a SKILL.md; disabling moves them to skills-disabled/.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { resolveExe, cleanEnv, run } = require('./util');

class Extensions {
  constructor(profiles) { this.profiles = profiles; }

  _env(profileDir) {
    const env = cleanEnv();
    Object.assign(env, this.profiles.envFor(profileDir, 'claude'));
    return env;
  }

  async _claude(profileDir, args, cwd) {
    const exe = resolveExe('claude');
    if (!exe) return { code: 127, stdout: '', stderr: 'claude not found on PATH' };
    return run(exe, args, { env: this._env(profileDir), cwd: cwd || os.homedir(), timeout: 180000 });
  }

  async plugins(profileDir) {
    const r = await this._claude(profileDir, ['plugin', 'list', '--json']);
    try { return { ok: true, plugins: JSON.parse(r.stdout) }; }
    catch { return { ok: false, error: (r.stderr || r.stdout).trim().slice(0, 2000), plugins: [] }; }
  }

  async marketplaces(profileDir) {
    const r = await this._claude(profileDir, ['plugin', 'marketplace', 'list', '--json']);
    try { return { ok: true, list: JSON.parse(r.stdout) }; }
    catch { return { ok: true, list: [], raw: r.stdout.trim() }; }
  }

  // action: enable | disable | uninstall | install | update | marketplace-add | marketplace-remove
  async pluginAction(profileDir, action, target, { scope, cwd } = {}) {
    const map = {
      enable: ['plugin', 'enable', target],
      disable: ['plugin', 'disable', target],
      uninstall: ['plugin', 'uninstall', target],
      install: ['plugin', 'install', target],
      update: ['plugin', 'update', target],
      'marketplace-add': ['plugin', 'marketplace', 'add', target],
      'marketplace-remove': ['plugin', 'marketplace', 'remove', target],
    };
    const args = map[action];
    if (!args) return { ok: false, error: `unknown action ${action}` };
    if (scope && ['enable', 'disable', 'uninstall', 'install'].includes(action)) args.push('--scope', scope);
    const r = await this._claude(profileDir, args, cwd);
    return { ok: r.code === 0, output: (r.stdout + r.stderr).trim().slice(0, 4000) };
  }

  // Skill roots: the profile's skills, the project's .claude/skills, and enabled plugins' skills.
  async skills(profileDir, projectDir) {
    const prof = this.profiles.get(profileDir) || this.profiles.list().find((p) => p.agent === 'claude' && p.isDefault);
    const out = [];
    if (prof) {
      out.push(...scanSkills(path.join(prof.dir, 'skills'), { source: 'profile', enabled: true, editable: true }));
      out.push(...scanSkills(path.join(prof.dir, 'skills-disabled'), { source: 'profile', enabled: false, editable: true }));
    }
    if (projectDir) {
      out.push(...scanSkills(path.join(projectDir, '.claude', 'skills'), { source: 'project', enabled: true, editable: true }));
      out.push(...scanSkills(path.join(projectDir, '.claude', 'skills-disabled'), { source: 'project', enabled: false, editable: true }));
    }
    const pl = await this.plugins(profileDir);
    for (const p of pl.plugins || []) {
      const root = p.readFromFolder || p.installPath;
      if (!root) continue;
      out.push(...scanSkills(path.join(root, 'skills'), { source: `plugin:${p.id}`, enabled: !!p.enabled, editable: false }));
    }
    return out;
  }

  // Enable/disable a profile or project skill by moving its folder.
  toggleSkill(skillDir, enable) {
    const parent = path.dirname(skillDir);
    const base = path.basename(parent);
    const root = path.dirname(parent);
    const target = path.join(root, enable ? 'skills' : 'skills-disabled', path.basename(skillDir));
    if ((enable && base !== 'skills-disabled') || (!enable && base !== 'skills')) return { ok: false, error: 'not a movable skill' };
    if (fs.existsSync(target)) return { ok: false, error: `${target} already exists` };
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.renameSync(skillDir, target);
    return { ok: true, dir: target };
  }

  // Copy a skill folder into another profile or project (never overwrites).
  copySkill(skillDir, destRoot) {
    const target = path.join(destRoot, 'skills', path.basename(skillDir));
    if (fs.existsSync(target)) return { ok: false, error: `${target} already exists` };
    fs.cpSync(skillDir, target, { recursive: true });
    return { ok: true, dir: target };
  }
}

function scanSkills(root, meta) {
  let dirs = [];
  try { dirs = fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()); } catch { return []; }
  const out = [];
  for (const d of dirs) {
    const dir = path.join(root, d.name);
    const file = path.join(dir, 'SKILL.md');
    if (!fs.existsSync(file)) continue;
    const fm = frontmatter(fs.readFileSync(file, 'utf8'));
    out.push({ name: fm.name || d.name, description: fm.description || '', dir, file, ...meta });
  }
  return out;
}

function frontmatter(text) {
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  const out = {};
  if (!m) return out;
  for (const line of m[1].split(/\r?\n/)) {
    const kv = line.match(/^([A-Za-z_-]+):\s*(.*)$/);
    if (kv) out[kv[1]] = kv[2].replace(/^["']|["']$/g, '');
  }
  return out;
}

module.exports = { Extensions };
