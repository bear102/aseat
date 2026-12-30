// Persistent app state in one JSON file, written atomically (temp file + rename)
// so a crash can never leave it half-written. Writes are debounced.
const fs = require('fs');
const path = require('path');

class Store {
  constructor(dir) {
    this.dir = dir;
    this.file = path.join(dir, 'state.json');
    fs.mkdirSync(dir, { recursive: true });
    this.data = this._load();
    this._timer = null;
  }

  _load() {
    const defaults = {
      version: 1,
      sessions: [],          // saved session records (see sessions.js)
      profiles: [],          // user overrides: { dir, name, color, hidden }
      settings: {
        // vpsList: servers, the first one is the default (see migrate below and VpsPool in vps.js)
        fontSize: 14,
        defaultProfile: null,
        alerts: 'all',       // which events alert: 'all' (needs you + done) | 'needs' | 'off'
        notify: true,        // Windows notification popup
        chime: true,         // sound chime
        flash: true,         // flash the taskbar button
        keepAwake: false,    // keep the PC from sleeping while a local agent is working
        confirmClose: false, // ask before removing/closing a session (off: close at once)
        autoName: true,      // name agent sessions after their work (src/main/namer.js)
        shareClaudeMd: true, // extra Claude profiles import ~/.claude/CLAUDE.md
        layout: 'single',    // 'single' | 'grid' | 'map'
      },
    };
    for (const f of [this.file, this.file + '.bak']) {
      try {
        const d = JSON.parse(fs.readFileSync(f, 'utf8'));
        // Before alerts/chime existed, notify:false meant "no alerts at all".
        if (d.settings && d.settings.alerts === undefined && d.settings.notify === false) d.settings.alerts = 'off';
        return migrate({ ...defaults, ...d, settings: { ...defaults.settings, ...(d.settings || {}) } });
      } catch {}
    }
    return migrate(defaults);
  }

  save() {
    clearTimeout(this._timer);
    this._timer = setTimeout(() => this.flush(), 200);
  }

  flush() {
    clearTimeout(this._timer);
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2));
    try { fs.copyFileSync(this.file, this.file + '.bak'); } catch {}
    fs.renameSync(tmp, this.file);
  }
}

// There used to be one VPS, in settings.vpsHost etc. It becomes the first server, with the id "vps", which
// is also the key its recent folders and usage limits already have.
function migrate(d) {
  const s = d.settings;
  if (!Array.isArray(s.vpsList)) {
    const host = s.vpsHost ?? 'vps';
    s.vpsList = host ? [{ id: 'vps', name: 'VPS', host, key: s.vpsKey || '', auth: s.vpsAuth || 'key', passwordEnc: s.vpsPasswordEnc || '', baseDir: s.vpsBaseDir || '/root/projects' }] : [];
  }
  for (const k of ['vpsHost', 'vpsKey', 'vpsAuth', 'vpsPasswordEnc', 'vpsBaseDir']) delete s[k];
  if (d.githubVpsClean === true) d.githubVpsClean = { vps: true };
  for (const r of d.sessions) if (r.host === 'vps') r.vpsId ||= 'vps';
  return d;
}

module.exports = { Store, migrate };
