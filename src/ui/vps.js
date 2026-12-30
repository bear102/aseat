// VPS performance page: opened from the "VPS" status at the bottom of the sidebar. Numbers come from
// src/main/vps-perf.js every 3 s while the page is open. Uses globals from app.js / pages.js.
const VP_POINTS = 100; // about 5 minutes
const vpBytes = (n, per = '') => {
  const u = ['B', 'KB', 'MB', 'GB', 'TB']; let i = 0;
  while (n >= 1024 && i < 4) { n /= 1024; i++; }
  return `${n >= 100 || i === 0 ? Math.round(n) : n.toFixed(1)} ${u[i]}${per}`;
};
const vpPct = (n) => (n > 0 && n < 1 ? '<1%' : `${Math.round(n)}%`);

// A small line graph with a readout on hover. lines: [{ cls, value(sample) }]; max: fixed top, or null to fit.
function vpGraph(lines, max, describe) {
  const NS = 'http://www.w3.org/2000/svg', box = el('div', 'vp-graph'), svg = document.createElementNS(NS, 'svg'), tip = el('div', 'vp-tip'), cross = el('i', 'vp-cross');
  svg.setAttribute('viewBox', '0 0 100 40'); svg.setAttribute('preserveAspectRatio', 'none'); svg.setAttribute('aria-hidden', 'true');
  const paths = lines.map((l) => { const p = document.createElementNS(NS, 'path'); p.setAttribute('class', l.cls); svg.append(p); return p; });
  box.append(svg, cross, tip);
  let data = [], hoverX = null;
  const x = (i) => 100 - (data.length - 1 - i) * (100 / (VP_POINTS - 1));
  const hover = () => {
    const on = hoverX != null && data.length > 0;
    cross.hidden = tip.hidden = !on;
    if (!on) return;
    const i = Math.min(data.length - 1, Math.max(0, Math.round(data.length - 1 - (100 - hoverX) / (100 / (VP_POINTS - 1)))));
    const s = Math.round((Date.now() - data[i].at) / 1000);
    cross.style.left = `${x(i)}%`;
    tip.textContent = `${describe(data[i])} · ${s < 5 ? 'now' : s < 60 ? `${s} s ago` : `${Math.floor(s / 60)} min ${s % 60} s ago`}`;
  };
  box.onpointermove = (e) => { const r = box.getBoundingClientRect(); hoverX = ((e.clientX - r.left) / r.width) * 100; hover(); };
  box.onpointerleave = () => { hoverX = null; hover(); };
  hover();
  return { box, draw(d) {
    data = d;
    const top = max || Math.max(10240, ...d.flatMap((s) => lines.map((l) => l.value(s)))) * 1.1;
    lines.forEach((l, k) => paths[k].setAttribute('d', d.map((s, i) => `${i ? 'L' : 'M'}${x(i).toFixed(2)} ${(39 - (Math.min(top, l.value(s)) / top) * 38).toFixed(2)}`).join('')));
    hover();
  } };
}

function vpTile(label, bar) {
  const box = el('div', 'vp-tile'), value = el('div', 'vp-value', '–'), sub = el('div', 'sub', ' '), state = el('span', 'vp-state');
  const head = el('div', 'vp-label'); head.append(el('span', '', label), state);
  box.append(head, value, sub);
  const m = bar && el('div', 'meter vp-meter'), fill = el('i');
  if (m) { m.append(fill); box.append(m); }
  return { box, value, sub, set(text, detail, pct) {
    value.textContent = text; sub.textContent = detail; sub.title = detail;
    if (pct == null) return;
    const lvl = pct >= 90 ? 'hot' : pct >= 70 ? 'warn' : '';
    state.textContent = { hot: '⚠ Very high', warn: '▲ High' }[lvl] || ''; state.className = `vp-state ${lvl}`;
    if (m) { fill.style.width = `${Math.min(100, pct)}%`; m.className = `meter vp-meter ${lvl}`; }
  } };
}

function openVpsPage() {
  const b = modal('VPS performance');
  const top = el('div', 'vp-top'), info = el('span', 'sub grow', '');
  const again = btn('↻ Reconnect', () => begin(true));
  const pick = el('select'); // which server, when there are several
  for (const c of settings.vpsList) pick.append(Object.assign(el('option', '', c.name), { value: c.id }));
  const mine = sessions.find((s) => s.id === activeId)?.vpsId;
  if (settings.vpsList.length) pick.value = (settings.vpsList.find((c) => c.id === mine) || vpsHosts()[0] || settings.vpsList[0]).id;
  pick.hidden = settings.vpsList.length < 2;
  pick.onchange = () => { main.hidden = true; info.textContent = ''; begin(); };
  top.append(pick, info, again, btn('Settings', () => { b.closest('dialog').close(); openSettings(); }));
  const msg = note('');
  const main = el('div'); main.hidden = true;
  b.append(top, msg, main);

  const cpu = vpTile('CPU'), mem = vpTile('Memory', true), disk = vpTile('Disk', true), net = vpTile('Network'), gpu = vpTile('GPU');
  const cpuG = vpGraph([{ cls: 'a', value: (s) => s.cpu }], 100, (s) => vpPct(s.cpu));
  const memG = vpGraph([{ cls: 'a', value: (s) => (s.mem.used / s.mem.total) * 100 }], 100, (s) => vpBytes(s.mem.used));
  const gpuG = vpGraph([{ cls: 'a', value: (s) => s.gpu?.busy || 0 }], 100, (s) => vpPct(s.gpu?.busy || 0));
  const netG = vpGraph([{ cls: 'a', value: (s) => s.net.down }, { cls: 'b', value: (s) => s.net.up }], null, (s) => `↓ ${vpBytes(s.net.down, '/s')}  ↑ ${vpBytes(s.net.up, '/s')}`);
  cpu.box.append(cpuG.box); mem.box.append(memG.box); net.box.append(netG.box); gpu.box.append(gpuG.box);
  const down = el('span', '', '–'), up = el('span', '', '–');
  net.value.textContent = ''; net.value.classList.add('two');
  for (const [cls, name, v] of [['a', 'In', down], ['b', 'Out', up]]) { const r = el('div'); r.append(el('i', `vp-key ${cls}`), el('span', 'sub', name), v); net.value.append(r); }
  const tiles = el('div', 'vp-tiles'); tiles.append(cpu.box, mem.box, gpu.box, disk.box, net.box);
  const table = el('table', 'vp-table'), body = el('tbody'), hr = el('tr');
  for (const [k, name, title] of [[null, 'What\'s using it'], ['cpu', 'CPU', 'Share of the whole server'], ['mem', 'Memory', 'Memory that programs share is counted for each of them']]) {
    const th = el('th'); if (title) th.title = title;
    if (k) { const s = btn(name, () => { sort = k; if (hist.length) rows(hist[hist.length - 1]); }); s.dataset.k = k; th.append(s); } else th.textContent = name;
    hr.append(th);
  }
  const thead = el('thead'); thead.append(hr); table.append(thead, body);
  main.append(tiles, table);

  let hist = [], sort = 'mem';
  const label = (g) => {
    if (!g.tmux) return [g.name, g.count > 1 ? `${g.count} processes` : ''];
    const id = /^at-(.+)$/.exec(g.name)?.[1];
    if (!id) return [g.name, 'tmux session'];
    const s = sessions.find((x) => x.id === id);
    return s ? [s.name, 'ASEAT session'] : [g.name, 'ASEAT session that isn\'t in this app'];
  };
  function rows(p) {
    for (const s of hr.querySelectorAll('button')) { const on = s.dataset.k === sort; s.classList.toggle('on', on); s.closest('th').setAttribute('aria-sort', on ? 'descending' : 'none'); }
    const all = [...p.groups].sort((x, y) => y[sort] - x[sort] || y.mem - x.mem), shown = all.slice(0, 10), rest = all.slice(10);
    body.textContent = '';
    const add = (name, sub, g) => {
      const tr = el('tr'), td = el('td'); td.append(el('span', '', name), el('span', 'sub', sub)); td.title = name;
      tr.append(td, el('td', '', vpPct(g.cpu)), el('td', '', vpBytes(g.mem))); body.append(tr);
    };
    for (const g of shown) add(...label(g), g);
    if (rest.length) add('Everything else', `${rest.reduce((n, g) => n + g.count, 0)} processes`, rest.reduce((a, g) => ({ cpu: a.cpu + g.cpu, mem: a.mem + g.mem }), { cpu: 0, mem: 0 }));
  }
  function show(p) {
    if (p.vpsId !== pick.value) return; // still from the one shown before
    if (p.error) { msg.hidden = false; msg.className = 'error'; msg.textContent = p.error + (p.retry ? ' Trying again every 10 seconds.' : ''); main.classList.toggle('stale', true); return; }
    msg.hidden = true; main.hidden = false; main.classList.remove('stale');
    hist.push(p); if (hist.length > VP_POINTS) hist.shift();
    info.textContent = [p.host, p.os, `up ${until(Date.now() + p.uptime * 1000)}`].filter(Boolean).join(' · ');
    cpu.set(vpPct(p.cpu), `${p.cores} core${p.cores === 1 ? '' : 's'} · ${p.load ? `load ${p.load.map((n) => n.toFixed(1)).join(', ')}` : `${p.processes} processes`}`, p.cpu);
    if (p.load) cpu.sub.title = 'Load: programs running or waiting to run, averaged over 1, 5 and 15 minutes. More than the number of cores means they are waiting.';
    const mp = (p.mem.used / p.mem.total) * 100;
    mem.set(vpPct(mp), `${vpBytes(p.mem.used)} of ${vpBytes(p.mem.total)}${p.swap.total ? ` · ${p.load ? 'swap' : 'page file'} ${vpBytes(p.swap.used)}` : ''}`, mp);
    if (p.disk) { const dp = (p.disk.used / p.disk.total) * 100; disk.set(vpPct(dp), `${vpBytes(p.disk.free)} free of ${vpBytes(p.disk.total)}`, dp); }
    down.textContent = vpBytes(p.net.down, '/s'); up.textContent = vpBytes(p.net.up, '/s');
    gpu.box.hidden = !p.gpu;
    if (p.gpu) { gpu.set(vpPct(p.gpu.busy), `${p.gpu.name} · ${vpBytes(p.gpu.mem)} used`, p.gpu.busy); gpuG.draw(hist); }
    cpuG.draw(hist); memG.draw(hist); netG.draw(hist);
    rows(p);
  }
  function begin(check) {
    const off = !settings.vpsList.length;
    again.hidden = off; msg.hidden = false; msg.className = 'note';
    msg.textContent = off ? 'No VPS is set up yet. Add one in Settings.' : 'Connecting…';
    if (off) return;
    hist = [];
    if (check) api.vps.poll({ id: pick.value, force: true }); // also refreshes the status in the sidebar
    api.vps.perf(true, pick.value);
  }
  vpShow = show;
  b.closest('dialog').addEventListener('close', () => {
    if (vpShow !== show) return; // the page was reopened before this event arrived
    vpShow = null; api.vps.perf(false);
  });
  begin();
}
let vpShow = null;
api.onVpsPerf((p) => vpShow?.(p));
document.getElementById('vps-pill').onclick = openVpsPage;
