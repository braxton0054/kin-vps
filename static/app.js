(() => {
'use strict';
const $ = (s, r = document) => r.querySelector(s);
const el = (tag, props = {}, ...kids) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') e.className = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else e.setAttribute(k, v);
  }
  for (const kid of kids) e.append(kid);
  return e;
};
const enc = encodeURIComponent;
let loggedIn = false, view = 'dash', curPath = null, pollTimer = null, editPath = null;

/* ---------- helpers ---------- */
function toast(msg, isErr) {
  const t = $('#toast'); t.textContent = msg; t.className = 'toast' + (isErr ? ' err' : ''); t.hidden = false;
  clearTimeout(toast._t); toast._t = setTimeout(() => (t.hidden = true), 4000);
}
async function api(path, opts = {}) {
  const r = await fetch('/api' + path, { credentials: 'same-origin', ...opts });
  if (r.status === 401 && path !== '/me') showLogin();
  if (!r.ok) {
    let m = 'Request failed (' + r.status + ')';
    try { m = (await r.json()).error || m; } catch (_) {}
    throw new Error(m);
  }
  return (r.headers.get('content-type') || '').includes('json') ? r.json() : r;
}
const send = (path, body, method = 'POST') =>
  api(path, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const fmtBytes = n => {
  if (n == null) return '–'; const u = ['B', 'KB', 'MB', 'GB', 'TB']; let i = 0; n = Number(n);
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return n.toFixed(i ? 1 : 0) + ' ' + u[i];
};
const fmtKb = kb => (kb == null ? '–' : fmtBytes(kb * 1024));
const fmtDur = s => {
  if (s == null) return '–'; s = Math.floor(s);
  const d = Math.floor(s / 86400), h = Math.floor(s % 86400 / 3600), m = Math.floor(s % 3600 / 60);
  return (d ? d + 'd ' : '') + (h || d ? h + 'h ' : '') + m + 'm';
};
const fmtTime = ts => (ts ? new Date(ts * 1000).toLocaleString() : '–');

/* ---------- auth ---------- */
function showLogin() {
  loggedIn = false; clearTimeout(pollTimer);
  closeAllTerminals();
  $('#app-view').hidden = true; $('#login-view').hidden = false;
}
function showApp(username) {
  loggedIn = true;
  $('#login-view').hidden = true; $('#app-view').hidden = false;
  $('#whoami').textContent = 'Signed in as ' + username;
  switchView('dash'); poll();
}
$('#login-form').addEventListener('submit', async e => {
  e.preventDefault();
  const err = $('#login-error'); err.hidden = true;
  try {
    const r = await send('/login', { username: $('#login-user').value, password: $('#login-pass').value });
    $('#login-pass').value = '';
    showApp(r.username);
  } catch (ex) { err.textContent = ex.message; err.hidden = false; }
});
$('#logout-btn').addEventListener('click', async () => { try { await send('/logout', {}); } catch (_) {} showLogin(); });

/* ---------- navigation ---------- */
const titles = { dash: 'Dashboard', files: 'File manager', term: 'Terminal', audit: 'Activity log', svc: 'Services', proc: 'Processes', docker: 'Docker', logs: 'Logs', cmds: 'Saved commands' };
function switchView(v) {
  view = v;
  document.querySelectorAll('.nav').forEach(b => b.classList.toggle('active', b.dataset.view === v));
  for (const k of Object.keys(titles)) $('#view-' + k).hidden = k !== v;
  $('#view-title').textContent = titles[v];
  $('#sidebar').classList.remove('open');
  if (v === 'files' && curPath === null) loadDir(null);
  if (v === 'term') { if (!tabs.length) newTerminal(); else fitActive(); }
  if (v ==='audit') loadAudit(true);
  if (v === 'svc') loadServices();
  if (v === 'proc') loadProcs();
  if (v === 'docker') loadDocker();
  if (v === 'logs') loadLogs(false);
  if (v === 'cmds') loadCmds();
  if (v === 'dash') poll();
}
document.querySelectorAll('.nav').forEach(b => b.addEventListener('click', () => switchView(b.dataset.view)));
$('#menu-btn').addEventListener('click', () => $('#sidebar').classList.toggle('open'));
/* ---------- charts ---------- */
const HMAX = 120, hist = { cpu: [], mem: [], rx: [], tx: [] };
function pushHist(s) {
  if (!s.ssh_connected) return;
  const add = (a, v) => { a.push(v == null ? 0 : v); if (a.length > HMAX) a.shift(); };
  add(hist.cpu, s.cpu_percent); add(hist.mem, s.mem_percent); add(hist.rx, s.net_rx_bps); add(hist.tx, s.net_tx_bps);
}
function drawChart(id, series, fixedMax, fmt) {
  const c = $(id); if (!c || !c.clientWidth) return;
  const dpr = window.devicePixelRatio || 1, w = c.clientWidth, h = c.clientHeight;
  c.width = w * dpr; c.height = h * dpr;
  const g = c.getContext('2d'); g.scale(dpr, dpr); g.clearRect(0, 0, w, h);
  const max = fixedMax || Math.max(1024, ...series.flatMap(s => s.data)) * 1.15;
  const padL = 56, padT = 8, padB = 4, iw = w - padL - 4, ih = h - padT - padB;
  g.font = '11px system-ui, sans-serif'; g.lineWidth = 1;
  for (let i = 0; i <= 2; i++) {
    const y = padT + ih * i / 2;
    g.strokeStyle = '#e8e3e3'; g.beginPath(); g.moveTo(padL, y); g.lineTo(w - 4, y); g.stroke();
    g.fillStyle = '#6b6b76'; g.fillText(fmt(max * (1 - i / 2)), 2, y + 4);
  }
  const step = iw / (HMAX - 1);
  for (const s of series) {
    const d = s.data; if (d.length < 2) continue;
    const x0 = padL + iw - step * (d.length - 1);
    g.beginPath();
    d.forEach((v, i) => {
      const x = x0 + i * step, y = padT + ih * (1 - Math.min(v, max) / max);
      if (i) g.lineTo(x, y); else g.moveTo(x, y);
    });
    g.strokeStyle = s.color; g.lineWidth = 2; g.stroke();
    g.lineTo(x0 + (d.length - 1) * step, padT + ih); g.lineTo(x0, padT + ih); g.closePath();
    g.fillStyle = s.fill; g.fill();
  }
}
function drawCharts() {
  const pf = v => Math.round(v) + '%';
  const red = { color: '#c62828', fill: 'rgba(198,40,40,.12)' };
  drawChart('#ch-cpu', [{ data: hist.cpu, ...red }], 100, pf);
  drawChart('#ch-mem', [{ data: hist.mem, ...red }], 100, pf);
  drawChart('#ch-net', [{ data: hist.rx, ...red }, { data: hist.tx, color: '#555555', fill: 'rgba(85,85,85,.10)' }], 0, v => fmtBytes(v) + '/s');
}
window.addEventListener('resize', () => { if (view === 'dash') drawCharts(); });

/* ---------- dashboard ---------- */
function setBar(id, pct) { $(id).style.width = Math.max(0, Math.min(100, pct || 0)) + '%'; }
function render(s) {
  const pill = $('#conn-pill');
  if (s.ssh_connected) { pill.className = 'pill ok'; pill.lastChild.textContent = 'Online · SSH connected'; }
  else if (s.online) { pill.className = 'pill warn'; pill.lastChild.textContent = 'Online · SSH failed'; }
  else { pill.className = 'pill bad'; pill.lastChild.textContent = 'Offline'; }
  const de = $('#dash-error'); de.hidden = !s.error; de.textContent = s.error || '';
  const pct = v => (v == null ? '–' : v.toFixed(1) + '%');
  $('#cpu-v').textContent = pct(s.cpu_percent); setBar('#cpu-b', s.cpu_percent); $('#cpu-s').textContent = s.load ? 'Load avg ' + s.load : '\u00a0';
  $('#mem-v').textContent = pct(s.mem_percent); setBar('#mem-b', s.mem_percent); $('#mem-s').textContent = s.mem_total_kb ? fmtKb(s.mem_used_kb) + ' of ' + fmtKb(s.mem_total_kb) : '\u00a0';
  $('#disk-v').textContent = pct(s.disk_percent); setBar('#disk-b', s.disk_percent); $('#disk-s').textContent = s.disk_total_kb ? fmtKb(s.disk_used_kb) + ' of ' + fmtKb(s.disk_total_kb) : '\u00a0';
  $('#net-v').textContent = s.ssh_connected ? '↓ ' + fmtBytes(s.net_rx_bps) + '/s' : '–';
  $('#net-s').textContent = s.ssh_connected ? '↑ ' + fmtBytes(s.net_tx_bps) + '/s' : '\u00a0';
  $('#up-v').textContent = fmtDur(s.uptime_secs); $('#up-s').textContent = s.hostname || '\u00a0';
  $('#ssh-v').textContent = s.ssh_connected ? 'Connected' : (s.online ? 'Failed' : 'Unreachable');
  $('#ssh-s').textContent = s.ssh_connected ? 'Host key verified' : (s.error || '\u00a0');
  $('#last-check').textContent = 'Last check: ' + new Date().toLocaleTimeString() + ' (auto-refresh)';
  pushHist(s); if (view === 'dash') drawCharts();
}
async function poll() {
  clearTimeout(pollTimer);
  if (!loggedIn) return;
  try { render(await api('/status')); }
  catch (e) { if (loggedIn) render({ online: false, ssh_connected: false, error: e.message }); }
  if (loggedIn) pollTimer = setTimeout(poll, view === 'dash' ? 5000 : 20000);
}
/* ---------- activity log ---------- */
let auditLast = null;
async function loadAudit(reset) {
  if (reset) { auditLast = null; $('#au-body').replaceChildren(); }
  try {
    const q = $('#au-search').value.trim();
    const r = await api('/audit?limit=100' + (auditLast ? '&before=' + auditLast : '') + (q ? '&q=' + enc(q) : ''));
    for (const e of r.entries) {
      $('#au-body').append(el('tr', e.action === 'login_failed' ? { class: 'bad' } : {},
        el('td', {}, fmtTime(e.ts)), el('td', {}, e.username), el('td', {}, e.action), el('td', { class: 'wrap' }, e.detail)));
      auditLast = e.id;
    }
    $('#au-more').hidden = r.entries.length < 100;
    if (reset && !r.entries.length) $('#au-body').append(el('tr', {}, el('td', { colspan: '4', class: 'muted' }, 'No entries')));
  } catch (e) { toast(e.message, true); }
}
$('#au-refresh').addEventListener('click', () => loadAudit(true));
$('#au-more').addEventListener('click', () => loadAudit(false));
$('#au-search').addEventListener('keydown', e => { if (e.key === 'Enter') loadAudit(true); });

/* ---------- log viewer (services + docker) ---------- */
async function showLog(path, title) {
  try {
    const r = await api(path);
    $('#lg-title').textContent = title; $('#lg-text').value = r.text || '(empty)';
    $('#logbox').hidden = false;
    const t = $('#lg-text'); t.scrollTop = t.scrollHeight;
  } catch (e) { toast(e.message, true); }
}
$('#lg-close').addEventListener('click', () => ($('#logbox').hidden = true));

/* ---------- services ---------- */
let svcAll = [];
async function loadServices() {
  try { svcAll = (await api('/services')).services; renderServices(); } catch (e) { toast(e.message, true); }
}
function renderServices() {
  const q = $('#sv-search').value.trim().toLowerCase();
  const body = $('#sv-body'); body.replaceChildren();
  const list = svcAll.filter(s => !q || s.name.toLowerCase().includes(q) || s.desc.toLowerCase().includes(q));
  if (!list.length) body.append(el('tr', {}, el('td', { colspan: '4', class: 'muted' }, 'No services')));
  for (const s of list) {
    const cls = s.active === 'active' ? 'ok' : (s.active === 'failed' ? 'bad' : '');
    body.append(el('tr', {},
      el('td', {}, s.name),
      el('td', {}, el('span', { class: 'tag ' + cls }, s.active + ' / ' + s.sub)),
      el('td', { class: 'wrap' }, s.desc),
      el('td', { class: 'actions' },
        el('button', { class: 'btn sm', onclick: () => svcAction(s, 'start') }, 'Start'),
        el('button', { class: 'btn sm', onclick: () => svcAction(s, 'stop') }, 'Stop'),
        el('button', { class: 'btn sm', onclick: () => svcAction(s, 'restart') }, 'Restart'),
        el('button', { class: 'btn sm', onclick: () => showLog('/services/log?name=' + enc(s.name), s.name + ' logs') }, 'Logs'))));
  }
}
async function svcAction(s, action) {
  if (!confirm(action + ' ' + s.name + '?')) return;
  try { await send('/services/action', { name: s.name, action }); toast(action + ' OK: ' + s.name); setTimeout(loadServices, 700); }
  catch (e) { toast(e.message, true); }
}
$('#sv-refresh').addEventListener('click', loadServices);
$('#sv-search').addEventListener('input', renderServices);

/* ---------- processes ---------- */
async function loadProcs() {
  try {
    const r = await api('/processes');
    const body = $('#pr-body'); body.replaceChildren();
    for (const p of r.processes) body.append(el('tr', {},
      el('td', {}, String(p.pid)), el('td', {}, p.user),
      el('td', { class: 'r' }, p.cpu.toFixed(1)), el('td', { class: 'r' }, p.mem.toFixed(1)),
      el('td', {}, fmtDur(p.age)), el('td', { class: 'wrap' }, p.cmd),
      el('td', { class: 'actions' },
        el('button', { class: 'btn sm', onclick: () => killProc(p, 'TERM') }, 'Stop'),
        el('button', { class: 'btn sm', onclick: () => killProc(p, 'KILL') }, 'Kill'))));
  } catch (e) { toast(e.message, true); }
}
async function killProc(p, signal) {
  if (!confirm((signal === 'KILL' ? 'Force kill' : 'Stop') + ' process ' + p.pid + '?\n' + p.cmd.slice(0, 120))) return;
  try { await send('/processes/kill', { pid: p.pid, signal }); toast('Signal sent to ' + p.pid); setTimeout(loadProcs, 700); }
  catch (e) { toast(e.message, true); }
}
$('#pr-refresh').addEventListener('click', loadProcs);

/* ---------- docker ---------- */
const DK_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m7.5 4.27 9 5.15"/><path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z"/><path d="m3.3 7 8.7 5 8.7-5"/><path d="M12 22V12"/></svg>';
let dkAll = [], dkAvailable = true, dkError = '';

function dkIcon(cls) {
  const i = el('div', { class: cls || 'dc-icon' });
  i.innerHTML = DK_ICON;
  return i;
}
function dkState(state) {
  if (state === 'running') return 'ok';
  if (state === 'paused' || state === 'restarting') return 'warn';
  if (state === 'exited' || state === 'created') return 'muted';
  return 'bad';
}
function dkPorts(ports) {
  const wrap = el('div', { class: 'dc-ports' });
  if (!ports) { wrap.append(el('span', { class: 'dc-value' }, '–')); return wrap; }
  const parts = [...new Set(ports.split(',').map(s => s.trim()).filter(Boolean)
    .map(p => p.replace(/^(?:0\.0\.0\.0|\[::\]|:::):?/, '')))];
  for (const p of parts.slice(0, 4)) wrap.append(el('span', { class: 'port-chip' }, p));
  if (parts.length > 4) wrap.append(el('span', { class: 'port-chip' }, '+' + (parts.length - 4)));
  return wrap;
}
function dockerEmpty(title, sub) {
  return el('div', { class: 'docker-empty' },
    dkIcon(),
    el('div', { class: 'de-title' }, title),
    el('div', { class: 'small' }, sub));
}
function dockerCard(c) {
  const st = dkState(c.state);
  const running = c.state === 'running';
  const actions = el('div', { class: 'dc-actions' });
  if (running) {
    actions.append(
      el('button', { class: 'btn sm', onclick: () => dkAction(c, 'stop') }, 'Stop'),
      el('button', { class: 'btn sm', onclick: () => dkAction(c, 'restart') }, 'Restart'));
  } else {
    actions.append(el('button', { class: 'btn sm', onclick: () => dkAction(c, 'start') }, 'Start'));
  }
  actions.append(
    el('button', { class: 'btn sm', onclick: () => showLog('/docker/logs?id=' + enc(c.id), c.name + ' logs') }, 'Logs'),
    el('button', { class: 'btn sm danger', onclick: () => dkAction(c, 'remove') }, 'Remove'));

  return el('div', { class: 'docker-card ' + st },
    el('div', { class: 'dc-head' },
      el('div', { class: 'dc-ident' },
        dkIcon(),
        el('div', { class: 'dc-namewrap' },
          el('div', { class: 'dc-name', title: c.name }, c.name),
          el('div', { class: 'dc-id' }, (c.id || '').slice(0, 12)))),
      el('span', { class: 'tag ' + st }, c.state)),
    el('div', { class: 'dc-image' },
      el('span', { class: 'dc-image-label' }, 'Image'),
      el('span', { class: 'dc-image-name', title: c.image }, c.image)),
    el('div', { class: 'dc-meta' },
      el('div', { class: 'dc-row' },
        el('span', { class: 'dc-label' }, 'Status'),
        el('span', { class: 'dc-value' }, c.status || '–')),
      el('div', { class: 'dc-row' },
        el('span', { class: 'dc-label' }, 'Ports'),
        dkPorts(c.ports))),
    actions);
}
function renderDocker() {
  const body = $('#dk-body'); body.replaceChildren();
  const q = $('#dk-search').value.trim().toLowerCase();
  const list = dkAll.filter(c => !q ||
    (c.name || '').toLowerCase().includes(q) || (c.image || '').toLowerCase().includes(q));
  const running = dkAll.filter(c => c.state === 'running').length;
  $('#dk-count').textContent = dkAll.length ? running + ' running · ' + dkAll.length + ' total' : '0 containers';
  if (!dkAvailable) { body.append(dockerEmpty('Docker unavailable', dkError || 'Cannot reach the Docker daemon on this server.')); return; }
  if (!dkAll.length) { body.append(dockerEmpty('No containers yet', 'Containers created on this server will appear here.')); return; }
  if (!list.length) { body.append(dockerEmpty('No matches', 'Nothing matches "' + q + '".')); return; }
  for (const c of list) body.append(dockerCard(c));
}
async function loadDocker() {
  try {
    const r = await api('/docker/containers');
    dkAll = r.containers || []; dkAvailable = !!r.available; dkError = r.error || '';
    const note = $('#dk-note'); note.hidden = !dkError; note.textContent = dkError;
    renderDocker();
  } catch (e) { toast(e.message, true); }
}
async function dkAction(c, action) {
  if (!confirm(action + ' container "' + c.name + '"?' + (action === 'remove' ? ' This deletes the container.' : ''))) return;
  try { await send('/docker/action', { id: c.id, action }); toast(action + ' OK: ' + c.name); setTimeout(loadDocker, 800); }
  catch (e) { toast(e.message, true); }
}
$('#dk-refresh').addEventListener('click', loadDocker);
$('#dk-search').addEventListener('input', renderDocker);

/* ---------- popup text ---------- */
function showText(title, text) {
  $('#lg-title').textContent = title; $('#lg-text').value = text;
  $('#logbox').hidden = false;
  const t = $('#lg-text'); t.scrollTop = t.scrollHeight;
}

/* ---------- log viewer ---------- */
let lvBusy = false;
async function loadLogs(keepScroll) {
  if (lvBusy) return; lvBusy = true;
  const out = $('#lv-out');
  const atBottom = out.scrollHeight - out.scrollTop - out.clientHeight < 40;
  try {
    const src = $('#lv-src').value;
    const qs = '?src=' + enc(src) + '&lines=' + enc($('#lv-lines').value) + '&grep=' + enc($('#lv-grep').value.trim())
      + (src === 'file' ? '&path=' + enc($('#lv-path').value.trim()) : '');
    const r = await api('/logs' + qs);
    out.value = r.text || '(no lines)';
    if (!keepScroll || atBottom) out.scrollTop = out.scrollHeight;
  } catch (e) { if (!keepScroll) toast(e.message, true); }
  lvBusy = false;
}
$('#lv-refresh').addEventListener('click', () => loadLogs(false));
$('#lv-src').addEventListener('change', () => { $('#lv-path').hidden = $('#lv-src').value !== 'file'; loadLogs(false); });
$('#lv-lines').addEventListener('change', () => loadLogs(false));
$('#lv-grep').addEventListener('keydown', e => { if (e.key === 'Enter') loadLogs(false); });
$('#lv-path').addEventListener('keydown', e => { if (e.key === 'Enter') loadLogs(false); });
setInterval(() => { if (loggedIn && view === 'logs' && $('#lv-auto').checked) loadLogs(true); }, 4000);

/* ---------- saved commands ---------- */
async function loadCmds() {
  try {
    const r = await api('/commands');
    const box = $('#cm-list'); box.replaceChildren();
    if (!r.commands.length) box.append(el('p', { class: 'muted' }, 'No saved commands yet.'));
    for (const c of r.commands) box.append(el('div', { class: 'card' },
      el('h3', {}, c.name), el('pre', { class: 'cmdtext' }, c.command),
      el('div', { class: 'actions' },
        el('button', { class: 'btn primary sm', onclick: () => runCmd(c) }, 'Run'),
        el('button', { class: 'btn sm', onclick: () => delCmd(c) }, 'Delete'))));
  } catch (e) { toast(e.message, true); }
}
async function runCmd(c) {
  if (!confirm('Run "' + c.name + '" on the server now?')) return;
  toast('Running ' + c.name + '...');
  try {
    const r = await send('/commands/run', { id: c.id });
    showText(c.name + ' (exit code ' + r.code + (r.code === 124 ? ', timed out' : '') + ')', r.output || '(no output)');
  } catch (e) { toast(e.message, true); }
}
async function delCmd(c) {
  if (!confirm('Delete the button "' + c.name + '"?')) return;
  try { await send('/commands/delete', { id: c.id }); loadCmds(); } catch (e) { toast(e.message, true); }
}
$('#cm-save').addEventListener('click', async () => {
  try {
    await send('/commands', { name: $('#cm-name').value, command: $('#cm-cmd').value });
    $('#cm-name').value = ''; $('#cm-cmd').value = ''; toast('Saved'); loadCmds();
  } catch (e) { toast(e.message, true); }
});

/* ---------- file manager ---------- */
async function loadDir(path) {
  try {
    const r = await api('/files' + (path ? '?path=' + enc(path) : ''));
    curPath = r.path; renderDir(r);
  } catch (e) { toast(e.message, true); }
}
function renderDir(r) {
  const c = $('#crumbs'); c.replaceChildren();
  let acc = '';
  c.append(el('button', { onclick: () => loadDir('/') }, '/'));
  r.path.split('/').filter(Boolean).forEach(seg => {
    acc += '/' + seg; const p = acc;
    c.append(el('span', {}, '›'), el('button', { onclick: () => loadDir(p) }, seg));
  });
  const body = $('#f-body'); body.replaceChildren();
  if (!r.entries.length) body.append(el('tr', {}, el('td', { colspan: '5', class: 'muted' }, 'Empty directory')));
  for (const f of r.entries) {
    const name = el('button', { class: 'name' + (f.is_dir ? ' dir' : ''), onclick: () => (f.is_dir ? loadDir(f.path) : openEditor(f.path)) },
      (f.is_dir ? '📁 ' : '📄 ') + f.name + (f.is_symlink ? ' ↪' : ''));
    const acts = el('td', { class: 'actions' });
    if (!f.is_dir) acts.append(el('button', { class: 'btn sm', onclick: () => download(f.path) }, 'Download'));
    acts.append(
      el('button', { class: 'btn sm', onclick: () => renameEntry(f) }, 'Rename'),
      el('button', { class: 'btn sm', onclick: () => deleteEntry(f) }, 'Delete'));
    body.append(el('tr', {}, el('td', {}, name), el('td', { class: 'r' }, f.is_dir ? '–' : fmtBytes(f.size)),
      el('td', {}, fmtTime(f.mtime)), el('td', {}, f.mode), acts));
  }
}
const childPath = n => (curPath === '/' ? '' : curPath) + '/' + n;
function download(p) { const a = el('a', { href: '/api/files/download?path=' + enc(p), download: '' }); document.body.append(a); a.click(); a.remove(); }
async function renameEntry(f) {
  const n = prompt('New name', f.name); if (!n || n === f.name || n.includes('/')) return;
  try { await send('/files/rename', { from: f.path, to: childPath(n) }); loadDir(curPath); } catch (e) { toast(e.message, true); }
}
async function deleteEntry(f) {
  if (!confirm('Delete ' + (f.is_dir ? 'folder (and everything in it) ' : '') + '"' + f.name + '"? This cannot be undone.')) return;
  try { await send('/files/delete', { path: f.path }); loadDir(curPath); } catch (e) { toast(e.message, true); }
}
$('#f-up').addEventListener('click', () => { if (curPath && curPath !== '/') loadDir(curPath.replace(/\/[^/]+$/, '') || '/'); });
$('#f-refresh').addEventListener('click', () => loadDir(curPath));
$('#f-newfile').addEventListener('click', async () => {
  const n = prompt('New file name'); if (!n || n.includes('/')) return;
  try { await send('/files/create', { path: childPath(n) }); loadDir(curPath); } catch (e) { toast(e.message, true); }
});
$('#f-newdir').addEventListener('click', async () => {
  const n = prompt('New folder name'); if (!n || n.includes('/')) return;
  try { await send('/files/mkdir', { path: childPath(n) }); loadDir(curPath); } catch (e) { toast(e.message, true); }
});
$('#f-upload').addEventListener('change', async e => {
  const files = [...e.target.files]; e.target.value = '';
  for (const f of files) {
    try {
      toast('Uploading ' + f.name + '…');
      const fd = new FormData(); fd.append('file', f, f.name);
      await api('/files/upload?path=' + enc(curPath), { method: 'POST', body: fd });
    } catch (ex) { toast(f.name + ': ' + ex.message, true); return; }
  }
  toast('Upload complete'); loadDir(curPath);
});

/* ---------- editor ---------- */
async function openEditor(p) {
  try {
    const r = await api('/files/read?path=' + enc(p));
    editPath = p; $('#ed-title').textContent = p; $('#ed-text').value = r.content; $('#ed-status').textContent = '';
    $('#editor').hidden = false;
  } catch (e) { toast(e.message, true); }
}
$('#ed-close').addEventListener('click', () => ($('#editor').hidden = true));
$('#ed-save').addEventListener('click', async () => {
  try { await send('/files/write', { path: editPath, content: $('#ed-text').value }, 'PUT'); $('#ed-status').textContent = 'Saved ' + new Date().toLocaleTimeString(); }
  catch (e) { toast(e.message, true); }
});

/* ---------- terminal ---------- */
const tabs = []; let activeTab = null, tcount = 0;
function sendResize(t) { if (t.ws.readyState === 1) t.ws.send(JSON.stringify({ t: 'r', c: t.term.cols, r: t.term.rows })); }
function fitActive() {
  if (!activeTab) return;
  const t = activeTab;
  requestAnimationFrame(() => setTimeout(() => {
    try {
      const p = t.pane;
      if (!p.offsetWidth || !p.offsetHeight) return;
      const pc = t.term.cols, pr = t.term.rows;
      t.fit.fit();
      if (t.term.cols !== pc || t.term.rows !== pr) sendResize(t);
    } catch (_) {}
  }, 30));
}
function activate(t) {
  activeTab = t;
  tabs.forEach(x => { x.pane.classList.toggle('active', x === t); x.btn.classList.toggle('active', x === t); });
  fitActive(); t.term.focus();
}
function newTerminal() {
  if (typeof Terminal === 'undefined') { toast('xterm.js failed to load (check CDN access)', true); return; }
  const id = ++tcount;
  const pane = el('div', { class: 'term-pane' }); $('#term-panes').append(pane);
  const term = new Terminal({ cursorBlink: true, fontSize: 14, fontFamily: 'ui-monospace,Menlo,Consolas,monospace', theme: { background: '#1a0a0a', cursor: '#ff5252' } });
  const fit = new FitAddon.FitAddon(); term.loadAddon(fit); term.open(pane);
  const ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws/terminal');
  ws.binaryType = 'arraybuffer';
  const t = { id, pane, term, fit, ws, btn: null };
  const close = el('button', { title: 'Close terminal', onclick: ev => { ev.stopPropagation(); closeTerminal(t); } }, '✕');
  t.btn = el('span', { class: 'tab', onclick: () => activate(t) }, 'Terminal ' + id + ' ', close);
  $('#term-tabs').append(t.btn); tabs.push(t); $('#term-empty').hidden = true;
  term.writeln('\x1b[90mConnecting via SSH…\x1b[0m');
  ws.onopen = () => { fitActive(); setTimeout(() => sendResize(t), 120); };
  ws.onmessage = ev => {
    if (typeof ev.data === 'string') {
      try {
        const m = JSON.parse(ev.data);
        if (m.t === 'status') { term.writeln('\x1b[32m[' + m.m + ']\x1b[0m'); fitActive(); }
        else if (m.t === 'error') term.writeln('\r\n\x1b[31m[error] ' + m.m + '\x1b[0m');
        else if (m.t === 'exit') term.writeln('\r\n\x1b[33m[session closed]\x1b[0m');
      } catch (_) {}
    } else term.write(new Uint8Array(ev.data));
  };
  ws.onclose = () => t.btn.classList.add('dead');
  term.onData(d => { if (ws.readyState === 1) ws.send(JSON.stringify({ t: 'i', d })); });
  activate(t);
}
function closeTerminal(t) {
  try { t.ws.close(); } catch (_) {}
  t.term.dispose(); t.pane.remove(); t.btn.remove();
  tabs.splice(tabs.indexOf(t), 1);
  if (activeTab === t) { activeTab = null; if (tabs.length) activate(tabs[tabs.length - 1]); }
  $('#term-empty').hidden = tabs.length > 0;
}
function closeAllTerminals() { [...tabs].forEach(closeTerminal); }
$('#term-new').addEventListener('click', newTerminal);
window.addEventListener('resize', () => { if (view === 'term') fitActive(); });
if (window.ResizeObserver) new ResizeObserver(() => { if (view === 'term') fitActive(); }).observe($('#term-panes'));
document.addEventListener('fullscreenchange', () => { fitActive(); setTimeout(fitActive, 250); if (activeTab) activeTab.term.focus(); });
$('#term-full').addEventListener('click', () => {
  const v = $('#view-term');
  if (document.fullscreenElement) document.exitFullscreen();
  else if (v.requestFullscreen) v.requestFullscreen().catch(() => toast('Full screen not allowed by the browser', true));
});

/* ---------- boot ---------- */
(async () => {
  try { const m = await api('/me'); showApp(m.username); } catch (_) { showLogin(); }
})();
})();
