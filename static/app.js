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
  if (typeof deskNotify === 'function') deskNotify(msg, isErr);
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

const EMPTY_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z"/><path d="m3.3 7 8.7 5 8.7-5"/><path d="M12 22V12"/></svg>';
function emptyState(title, sub) {
  const i = el('div', { class: 'empty-ico' });
  i.innerHTML = EMPTY_ICON;
  return el('div', { class: 'empty-state' },
    i,
    el('div', { class: 'empty-title' }, title),
    el('div', { class: 'empty-sub small' }, sub));
}

/* ---------- auth ---------- */
function showLogin() {
  loggedIn = false; clearTimeout(pollTimer);
  closeAllTerminals(); bwHide(); mdStop();
  $('#app-view').hidden = true; $('#login-view').hidden = false;
  $('#setup-form').hidden = true; $('#login-form').hidden = false;
}
function showSetup() {
  loggedIn = false; clearTimeout(pollTimer);
  closeAllTerminals(); bwHide();
  $('#app-view').hidden = true; $('#login-view').hidden = false;
  $('#login-form').hidden = true; $('#setup-form').hidden = false;
  if (window.__KV_DESKTOP__) {
    // Desktop exe on your own machine: no setup code, no .env — just pick credentials.
    $('#su-code-label').hidden = true;
    const note = $('#su-note');
    if (note) note.textContent = 'You are running the desktop app on your own computer — just choose your username and password.';
    if (!$('#su-user').value) $('#su-user').value = 'admin';
    $('#su-user').focus();
  } else {
    $('#su-code-label').hidden = false;
    $('#su-code').focus();
  }
}
function showsetup(){
  loggrdin=false;
  $('#app-view').hidden=true; $('#login-view').hidden=false;
  $('#login-form').hidden=true; $('#setup-form').hidden=false;
}
$('#setup-form').addEventListener('submit',async e=>{
  e.preventDefault();
  const err = $('#su-error'); err.hidden=true;
  if ($('#su-pass').value !==$('#su-pass2').value) {err.textContent='The two password do not match'; err.hidden = false; return;}
  try {
    const r = await send('setup', { code: $('#su-code'),value, username: $('#su-user').value,password:$('#su-pass').value});
    $('#su-pass').value = ";$('#su-pass2').value=";
    $('#sedtup-form').hidden=true; $('#login-fprm').hidden=true; $('#login-form').hidden=false;
    showApp(r.username);
  } catch (ex) { err.textContent=ex.message; err.hidden=false;}
});
function showApp(username) {
  loggedIn = true;
  $('#login-view').hidden = true; $('#app-view').hidden = false;
  $('#whoami').textContent = 'Signed in as ' + username;
  $('#side-avatar').textContent = (username || '?').slice(0, 1).toUpperCase();
  deskInit(); loadServers(); poll();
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
$('#setup-form').addEventListener('submit', async e => {
  e.preventDefault();
  const err = $('#su-error'); err.hidden = true;
  if ($('#su-pass').value !== $('#su-pass2').value) { err.textContent = 'The two passwords do not match'; err.hidden = false; return; }
  try {
    const r = await send('/setup', { code: $('#su-code').value, username: $('#su-user').value, password: $('#su-pass').value });
    $('#su-code').value = ''; $('#su-pass').value = ''; $('#su-pass2').value = '';
    $('#setup-form').hidden = true; $('#login-form').hidden = false;
    showApp(r.username);
  } catch (ex) { err.textContent = ex.message; err.hidden = false; }
});
$('#logout-btn').addEventListener('click', async () => { try { await send('/logout', {}); } catch (_) {} showLogin(); });

/* ---------- navigation ---------- */
const titles = { dash: 'Dashboard', overview: 'Overview', servers: 'Servers', files: 'File manager', term: 'Terminal', audit: 'Activity log', svc: 'Services', proc: 'Processes', docker: 'Docker', logs: 'Logs', cmds: 'Saved commands', alerts: 'Alerts', browser: 'Browser', account: 'Account', settings: 'Settings', net: 'Network Utility', about: 'About This Mac', tailscale: 'Tailscale', media: 'Music & video' };
const subs = {
  dash: 'Live health and performance of your server.',
  overview: 'Every server at a glance.',
  servers: 'Add, test and switch the machines this panel manages.',
  files: 'Browse, edit and transfer files over SSH.',
  term: 'Open an interactive SSH shell on the server.',
  audit: 'Authentication events and panel activity.',
  svc: 'Start, stop and inspect systemd services.',
  proc: 'Monitor the busiest processes on the server.',
  docker: 'Inspect and control Docker containers.',
  logs: 'Read journal, service and application logs.',
  cmds: 'Save one-click shell commands for routine tasks.',
  alerts: 'Telegram and email notifications for every server you add.',
  browser: 'Visit websites in the browser built into KINVPS.',
  account: 'Change your panel password.',
  settings: 'Appearance, Dock, terminal and notification preferences.',
  net: 'Throughput and listening ports on the selected server.',
  about: 'Server and panel information.',
  tailscale: 'Install, sign in and update Tailscale on this computer.',
  media: 'Stream music and video from the selected server.'
};
/* switchView now opens/focuses the app's desktop window (see deskLaunch);
   the classic one-page-at-a-time behavior is gone. */
function switchView(v) {
  view = v;
  document.querySelectorAll('.nav').forEach(b => b.classList.toggle('active', b.dataset.view === v));
  const t = $('#view-title'); if (t) t.textContent = titles[v] || v;
  const st = $('#view-sub'); if (st) st.textContent = subs[v] || '';
  $('#sidebar').classList.remove('open');
  deskLaunch(v);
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
    g.strokeStyle = '#eceef2'; g.beginPath(); g.moveTo(padL, y); g.lineTo(w - 4, y); g.stroke();
    g.fillStyle = '#8b919c'; g.fillText(fmt(max * (1 - i / 2)), 2, y + 4);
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
  const red = { color: '#d32f2f', fill: 'rgba(211,47,47,.10)' };
  drawChart('#ch-cpu', [{ data: hist.cpu, ...red }], 100, pf);
  drawChart('#ch-mem', [{ data: hist.mem, ...red }], 100, pf);
  drawChart('#ch-net', [{ data: hist.rx, ...red }, { data: hist.tx, color: '#6b7280', fill: 'rgba(107,114,128,.10)' }], 0, v => fmtBytes(v) + '/s');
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
  if (typeof deskOnStatus === 'function') deskOnStatus(s);
}
async function poll() {
  clearTimeout(pollTimer);
  if (!loggedIn) return;
  try { render(await api('/status')); }
  catch (e) { if (loggedIn) render({ online: false, ssh_connected: false, error: e.message }); }
  if (loggedIn) pollTimer = setTimeout(poll, (view === 'dash' || deskHas('dash')) ? pollFastMs : 20000);
}
/* ---------- activity log ---------- */
let auditLast = null;
async function loadAudit(reset) {
  if (reset) { auditLast = null; $('#au-body').replaceChildren(); }
  try {
    const q = $('#au-search').value.trim();
    const r = await api('/audit?limit=100' + (auditLast ? '&before=' + auditLast : '') + (q ? '&q=' + enc(q) : ''));
    for (const e of r.entries) {
      const failed = e.action === 'login_failed';
      const cls = failed ? 'bad' : (e.action.startsWith('login') || e.action === 'logout' ? 'ok' : 'muted');
      const initial = (e.username || '?').slice(0, 1).toUpperCase();
      $('#au-body').append(el('div', { class: 'audit-item' + (failed ? ' bad' : '') },
        el('div', { class: 'audit-top' },
          el('span', { class: 'user-chip' },
            el('span', { class: 'avatar' }, initial),
            e.username || 'system'),
          el('span', { class: 'tag ' + cls }, e.action),
          el('span', { class: 'audit-time' }, fmtTime(e.ts))),
        el('div', { class: 'audit-detail' }, e.detail || '—')));
      auditLast = e.id;
    }
    $('#au-more').hidden = r.entries.length < 100;
    if (reset && !r.entries.length) $('#au-body').append(emptyState('No activity yet', 'Panel and authentication events will appear here.'));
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
const SVC_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="7" rx="2"/><rect x="3" y="14" width="18" height="7" rx="2"/><path d="M7 6.5h.01M7 17.5h.01"/></svg>';
let svcAll = [];
async function loadServices() {
  try { svcAll = (await api('/services')).services; renderServices(); } catch (e) { toast(e.message, true); }
}
function renderServices() {
  const q = $('#sv-search').value.trim().toLowerCase();
  const body = $('#sv-body'); body.replaceChildren();
  const list = svcAll.filter(s => !q || s.name.toLowerCase().includes(q) || s.desc.toLowerCase().includes(q));
  $('#sv-count').textContent = q
    ? list.length + ' of ' + svcAll.length + ' services'
    : svcAll.length + (svcAll.length === 1 ? ' service' : ' services');
  if (!list.length) {
    body.append(emptyState(q ? 'No matching services' : 'No services found', q ? 'Try a different name or description.' : 'systemd services on this server will appear here.'));
    return;
  }
  for (const s of list) {
    const cls = s.active === 'active' ? 'ok' : (s.active === 'failed' ? 'bad' : 'muted');
    const icon = el('span', { class: 'svc-ico' });
    icon.innerHTML = SVC_ICON;
    const actions = el('div', { class: 'svc-actions' });
    if (s.active === 'active') {
      actions.append(
        el('button', { class: 'btn sm', onclick: () => svcAction(s, 'stop') }, 'Stop'),
        el('button', { class: 'btn sm', onclick: () => svcAction(s, 'restart') }, 'Restart'));
    } else {
      actions.append(el('button', { class: 'btn sm', onclick: () => svcAction(s, 'start') }, 'Start'));
    }
    actions.append(el('button', { class: 'btn sm', onclick: () => showLog('/services/log?name=' + enc(s.name), s.name + ' logs') }, 'Logs'));
    body.append(el('div', { class: 'svc-card ' + cls },
      el('div', { class: 'svc-top' }, icon,
        el('div', { class: 'svc-info' },
          el('div', { class: 'svc-name', title: s.name }, s.name),
          el('div', { class: 'svc-unit' }, 'systemd service')),
        el('span', { class: 'tag ' + cls }, s.active + ' / ' + s.sub)),
      el('p', { class: 'svc-desc' }, s.desc || 'No description'),
      actions));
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
const PROC_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="6" y="6" width="12" height="12" rx="2"/><path d="M9 2v3M15 2v3M9 19v3M15 19v3M2 9h3M2 15h3M19 9h3M19 15h3"/></svg>';
let prAll = [];
function procLabel(cmd) {
  const first = (cmd || '').trim().split(/\s+/)[0] || 'process';
  if (first.startsWith('[')) return first;
  return first.split('/').filter(Boolean).pop() || first;
}
function procLoadClass(cpu) {
  if (cpu >= 50) return 'hot';
  if (cpu >= 15) return 'warm';
  return 'calm';
}
function procMetric(label, value, pct, cls) {
  const m = el('div', { class: 'pc-metric' },
    el('span', { class: 'pc-label' }, label),
    el('b', { class: 'pc-value' }, value));
  if (pct != null) {
    m.append(el('div', { class: 'pc-bar' },
      el('i', { class: cls || '', style: 'width:' + Math.max(2, Math.min(100, pct)) + '%' })));
  }
  return m;
}
function renderProcs() {
  const q = $('#pr-search').value.trim().toLowerCase();
  const body = $('#pr-body'); body.replaceChildren();
  const list = prAll.filter(p => !q ||
    String(p.pid).includes(q) ||
    (p.user || '').toLowerCase().includes(q) ||
    (p.cmd || '').toLowerCase().includes(q));
  const users = new Set(prAll.map(p => p.user)).size;
  const top = prAll.reduce((a, p) => (!a || Number(p.cpu) > Number(a.cpu) ? p : a), null);
  $('#pr-total').textContent = prAll.length;
  $('#pr-top').textContent = top ? Number(top.cpu).toFixed(1) + '%' : '–';
  $('#pr-users').textContent = users;
  $('#pr-count').textContent = q
    ? list.length + ' of ' + prAll.length + ' processes'
    : prAll.length + (prAll.length === 1 ? ' process' : ' processes');
  if (!list.length) {
    body.append(emptyState(q ? 'No matching processes' : 'No processes found',
      q ? 'Try a different PID, user or command.' : 'Processes on this server will appear here.'));
    return;
  }
  for (const p of list) {
    const cpu = Number(p.cpu) || 0, mem = Number(p.mem) || 0;
    const cls = procLoadClass(cpu);
    const tagCls = cls === 'hot' ? 'bad' : (cls === 'warm' ? 'warn' : 'muted');
    const icon = el('span', { class: 'pc-ico ' + (cls === 'calm' ? '' : cls) });
    icon.innerHTML = PROC_ICON;
    body.append(el('article', { class: 'proc-card ' + cls },
      el('div', { class: 'pc-head' }, icon,
        el('div', { class: 'pc-ident' },
          el('div', { class: 'pc-name', title: p.cmd || '' }, procLabel(p.cmd)),
          el('div', { class: 'pc-meta' }, 'PID ' + p.pid + ' · ' + p.user)),
        el('span', { class: 'tag ' + tagCls }, cpu.toFixed(1) + '% CPU')),
      el('div', { class: 'pc-cmd', title: p.cmd || '' }, p.cmd || '—'),
      el('div', { class: 'pc-metrics' },
        procMetric('CPU', cpu.toFixed(1) + '%', cpu, cls === 'calm' ? '' : cls),
        procMetric('Memory', mem.toFixed(1) + '%', mem, ''),
        el('div', { class: 'pc-metric' },
          el('span', { class: 'pc-label' }, 'Running'),
          el('b', { class: 'pc-value' }, fmtDur(p.age)))),
      el('div', { class: 'pc-actions' },
        el('button', { class: 'btn sm', title: 'Send SIGTERM', onclick: () => killProc(p, 'TERM') }, 'Stop'),
        el('button', { class: 'btn sm danger', title: 'Send SIGKILL', onclick: () => killProc(p, 'KILL') }, 'Kill'))));
  }
}
async function loadProcs() {
  try {
    const all = (await api('/processes')).processes || [];
    // Hide the panel's own `ps` probe so it does not appear as the top consumer.
    const probe = /^ps -eo pid=,user:20=,pcpu=,pmem=,etimes=,args= --sort=-pcpu/;
    prAll = all.filter(p => !probe.test((p.cmd || '').trim()));
    renderProcs();
  } catch (e) { toast(e.message, true); }
}
async function killProc(p, signal) {
  if (!confirm((signal === 'KILL' ? 'Force kill' : 'Stop') + ' process ' + p.pid + '?\n' + (p.cmd || '').slice(0, 120))) return;
  try { await send('/processes/kill', { pid: p.pid, signal }); toast('Signal sent to ' + p.pid); setTimeout(loadProcs, 700); }
  catch (e) { toast(e.message, true); }
}
$('#pr-refresh').addEventListener('click', loadProcs);
$('#pr-search').addEventListener('input', renderProcs);

/* ---------- docker ---------- */
const DK_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m7.5 4.27 9 5.15"/><path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z"/><path d="m3.3 7 8.7 5 8.7-5"/><path d="M12 22V12"/></svg>';
let dkAll = [], dkAvailable = true, dkError = '';
const dkBusy = new Map();
const dkKey = c => curServer + '|' + c.id;
const DK_DONE = { restart: 'Restarted', stop: 'Stopped', start: 'Started', remove: 'Removed' };
function dkBusyLabel(action) {
  return { restart: 'Restarting', stop: 'Stopping', start: 'Starting', remove: 'Removing' }[action] || 'Working';
}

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
  const busy = dkBusy.get(dkKey(c));
  const st = busy ? 'busy' : dkState(c.state);
  const running = c.state === 'running';
  const actions = el('div', { class: 'dc-actions' });
  if (busy) {
    actions.append(el('button', { class: 'btn sm', disabled: '' }, dkBusyLabel(busy) + '…'));
  } else if (running) {
    actions.append(
      el('button', { class: 'btn sm', onclick: () => dkAction(c, 'stop') }, 'Stop'),
      el('button', { class: 'btn sm', onclick: () => dkAction(c, 'restart') }, 'Restart'));
  } else {
    actions.append(el('button', { class: 'btn sm', onclick: () => dkAction(c, 'start') }, 'Start'));
  }
  if (!busy) {
    actions.append(
      el('button', { class: 'btn sm', onclick: () => showLog('/docker/logs?id=' + enc(c.id), c.name + ' logs') }, 'Logs'),
      el('button', { class: 'btn sm danger', onclick: () => dkAction(c, 'remove') }, 'Remove'));
  }

  const card = el('div', { class: 'docker-card ' + st + (busy ? ' is-busy' : '') },
    el('div', { class: 'dc-head' },
      el('div', { class: 'dc-ident' },
        busy ? el('div', { class: 'dc-icon busy' }, el('span', { class: 'dc-spinner' })) : dkIcon(),
        el('div', { class: 'dc-namewrap' },
          el('div', { class: 'dc-name', title: c.name }, c.name),
          el('div', { class: 'dc-id' }, (c.id || '').slice(0, 12)))),
      busy
        ? el('span', { class: 'tag busy' }, dkBusyLabel(busy) + '…')
        : el('span', { class: 'tag ' + st }, c.state)),
    el('div', { class: 'dc-image' },
      el('span', { class: 'dc-image-label' }, 'Image'),
      el('span', { class: 'dc-image-name', title: c.image }, c.image)),
    el('div', { class: 'dc-meta' },
      el('div', { class: 'dc-row' },
        el('span', { class: 'dc-label' }, 'Status'),
        el('span', { class: 'dc-value' }, c.status || '–')),
      el('div', { class: 'dc-row' },
        el('span', { class: 'dc-label' }, 'Ports'),
        dkPorts(c.ports))));
  if (busy) {
    card.append(el('div', { class: 'dc-busy', role: 'status', 'aria-live': 'polite' },
      el('span', { class: 'dc-spinner' }),
      el('span', { class: 'dc-busy-text' },
        el('b', {}, dkBusyLabel(busy) + ' ' + c.name),
        el('small', {}, 'Docker is working — this card updates automatically'))));
  }
  card.append(actions);
  return card;
}
function renderDocker() {
  const body = $('#dk-body'); body.replaceChildren();
  const q = $('#dk-search').value.trim().toLowerCase();
  const list = dkAll.filter(c => !q ||
    (c.name || '').toLowerCase().includes(q) || (c.image || '').toLowerCase().includes(q));
  const running = dkAll.filter(c => c.state === 'running').length;
  const stopped = Math.max(0, dkAll.length - running);
  const stat = (id, v) => { const n = $(id); if (n) n.textContent = v; };
  if (dkAvailable) {
    stat('#dk-running', running); stat('#dk-stopped', stopped); stat('#dk-total', dkAll.length);
  } else {
    stat('#dk-running', '–'); stat('#dk-stopped', '–'); stat('#dk-total', '–');
  }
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
async function dkWaitState(id, action, deadline) {
  while (Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 900));
    let r;
    try { r = await api('/docker/containers'); } catch (_) { continue; }
    const c = (r.containers || []).find(x => x.id === id);
    if (action === 'remove') { if (!c) return; continue; }
    if (!c) return;
    if ((action === 'restart' || action === 'start') && c.state === 'running') return;
    if (action === 'stop' && c.state !== 'running') return;
  }
}
async function dkAction(c, action) {
  if (!confirm(action + ' container "' + c.name + '"?' + (action === 'remove' ? ' This deletes the container.' : ''))) return;
  const key = dkKey(c);
  dkBusy.set(key, action);
  renderDocker();
  const started = Date.now();
  const minMs = action === 'restart' ? 1800 : action === 'remove' ? 500 : 900;
  let err = null;
  try { await send('/docker/action', { id: c.id, action }); }
  catch (e) { err = e; }
  if (!err) await dkWaitState(c.id, action, Date.now() + 30000);
  const left = minMs - (Date.now() - started);
  if (left > 0) await new Promise(r => setTimeout(r, left));
  dkBusy.delete(key);
  await loadDocker();
  if (err) toast(err.message, true);
  else toast((DK_DONE[action] || action) + ': ' + c.name);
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
const CMD_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m8 9-4 3 4 3M16 9l4 3-4 3M14 5l-4 14"/></svg>';
async function loadCmds() {
  try {
    const r = await api('/commands');
    const box = $('#cm-list'); box.replaceChildren();
    $('#cm-count').textContent = r.commands.length + (r.commands.length === 1 ? ' command' : ' commands');
    if (!r.commands.length) {
      box.append(emptyState('No saved commands', 'Create a command above and it will appear here as a one-click button.'));
      return;
    }
    for (const c of r.commands) {
      const icon = el('div', { class: 'cmd-ico' });
      icon.innerHTML = CMD_ICON;
      box.append(el('div', { class: 'cmd-card' },
        el('div', { class: 'cmd-top' }, icon,
          el('div', { class: 'cmd-id' },
            el('div', { class: 'cmd-name', title: c.name }, c.name),
            el('div', { class: 'cmd-kind' }, 'Saved command'))),
        el('pre', { class: 'cmdtext' }, c.command),
        el('div', { class: 'actions' },
          el('button', { class: 'btn primary sm', onclick: () => runCmd(c) }, 'Run'),
          el('button', { class: 'btn sm danger', onclick: () => delCmd(c) }, 'Delete'))));
    }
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

/* ---------- alerts ---------- */
async function loadAlerts() {
  try {
    const r = await api('/alerts');
    const tag = (ok, label) => el('span', { class: 'tag ' + (ok ? 'ok' : 'muted') }, label + ': ' + (ok ? 'on' : 'not set up'));
    $('#al-card').replaceChildren(el('h3', {}, 'Status'), el('p', {}, tag(r.telegram, 'Telegram'), ' ', tag(r.email, 'Email')));
    $('#al-tg-token').value = '';
    $('#al-tg-token').placeholder = r.telegram_token_set ? 'Bot token (saved — leave empty to keep it)' : 'Bot token';
    $('#al-tg-chat').value = r.telegram_chat;
    $('#al-smtp-host').value = r.smtp_host; $('#al-smtp-port').value = r.smtp_port; $('#al-smtp-user').value = r.smtp_user;
    $('#al-smtp-pass').value = '';
    $('#al-smtp-pass').placeholder = r.smtp_pass_set ? 'SMTP password (saved — leave empty to keep it)' : 'SMTP password or app password';
    $('#al-mail-from').value = r.mail_from; $('#al-mail-to').value = r.mail_to;
    $('#al-cpu').value = r.cpu; $('#al-mem').value = r.mem; $('#al-disk').value = r.disk;
    $('#al-check').value = r.check_secs; $('#al-cool').value = r.cooldown_min; $('#al-fail').value = r.failed_logins;
    $('#al-login').checked = r.notify_login;
    const body = $('#al-body'); body.replaceChildren();
    $('#al-count').textContent = r.recent.length ? r.recent.length + ' shown' : '0';
    if (!r.recent.length) body.append(el('tr', {}, el('td', { colspan: '2', class: 'muted' }, 'No alerts sent yet')));
    for (const a of r.recent) body.append(el('tr', {}, el('td', {}, fmtTime(a.ts)), el('td', { class: 'wrap' }, a.detail)));
  } catch (e) { toast(e.message, true); }
}
async function saveAlerts(body, msg) {
  try { await send('/alerts/config', body); toast(msg || 'Saved'); loadAlerts(); } catch (e) { toast(e.message, true); }
}
$('#al-save').addEventListener('click', () => {
  const body = {
    telegram_chat: $('#al-tg-chat').value, smtp_host: $('#al-smtp-host').value, smtp_port: Number($('#al-smtp-port').value) || 587,
    smtp_user: $('#al-smtp-user').value, mail_from: $('#al-mail-from').value, mail_to: $('#al-mail-to').value,
    cpu: Number($('#al-cpu').value), mem: Number($('#al-mem').value), disk: Number($('#al-disk').value),
    check_secs: Number($('#al-check').value), cooldown_min: Number($('#al-cool').value), failed_logins: Number($('#al-fail').value),
    notify_login: $('#al-login').checked,
  };
  const tok = $('#al-tg-token').value.trim(); if (tok) body.telegram_token = tok;
  const pw = $('#al-smtp-pass').value; if (pw) body.smtp_pass = pw;
  saveAlerts(body);
});
$('#al-rm-tg').addEventListener('click', () => { if (confirm('Remove the saved Telegram settings?')) saveAlerts({ telegram_token: '', telegram_chat: '' }, 'Telegram removed'); });
$('#al-rm-mail').addEventListener('click', () => { if (confirm('Remove the saved email settings?')) saveAlerts({ smtp_host: '', smtp_user: '', smtp_pass: '', mail_from: '', mail_to: '' }, 'Email removed'); });
$('#al-test').addEventListener('click', async () => {
  const btn = $('#al-test'); btn.disabled = true;
  try {
    const r = await send('/alerts/test', {});
    const failed = r.results.some(x => /failed/i.test(x));
    toast(r.results.join(' | '), failed);
    setTimeout(loadAlerts, 500);
  } catch (e) { toast(e.message, true); }
  finally { btn.disabled = false; }
});

/* ---------- account ---------- */
$('#ac-save').addEventListener('click', async () => {
  if ($('#ac-new').value !== $('#ac-new2').value) { toast('The two new passwords do not match', true); return; }
  try {
    await send('/account/password', { current: $('#ac-cur').value, new: $('#ac-new').value });
    for (const id of ['ac-cur', 'ac-new', 'ac-new2']) $('#' + id).value = '';
    toast('Password changed');
  } catch (e) { toast(e.message, true); }
});

/* ---------- servers ---------- */
let curServer = 0, servers = [];
const readServerCookie = () => { const m = document.cookie.match(/(?:^|; )kv_server=(\d+)/); return m ? Number(m[1]) : 0; };
function setServer(id) {
  curServer = id;
  document.cookie = 'kv_server=' + id + '; path=/; SameSite=Strict' + (location.protocol === 'https:' ? '; Secure' : '');
  const s = $('#srv-select'); if (s) s.value = String(id);
}
const serverName = id => ((servers.find(s => s.id === id) || {}).name || 'Server').slice(0, 16);
async function loadServers() {
  curServer = readServerCookie();
  try {
    servers = (await api('/servers')).servers;
    if (!servers.some(s => s.id === curServer)) setServer(servers.length ? servers[0].id : 0);
    const sel = $('#srv-select'); sel.replaceChildren();
    if (!servers.length) sel.append(el('option', { value: '0', disabled: '' }, 'No servers yet'));
    for (const s of servers) sel.append(el('option', { value: String(s.id) }, s.name));
    sel.value = String(curServer);
    if (!servers.length && view !== 'servers') { switchView('servers'); toast('Add your first server to get started'); }
  } catch (e) { toast(e.message, true); }
}
function resetForServer() { for (const k of Object.keys(hist)) hist[k] = []; curPath = null; dkBusy.clear(); }
function onServerChanged() { resetForServer(); deskServerChanged(); toast('Now using: ' + serverName(curServer)); }
$('#srv-select').addEventListener('change', () => { setServer(Number($('#srv-select').value)); onServerChanged(); });

let ovBusy = false;
async function loadOverview() {
  if (ovBusy) return; ovBusy = true;
  try {
    const r = await api('/servers/overview');
    const grid = $('#ov-grid'); grid.replaceChildren();
    if (!r.servers.length) {
      grid.append(emptyState('No servers yet', 'Add your first machine on the Servers page.'));
    }
    for (const s of r.servers) {
      const st = s.status, on = !!st.ssh_connected;
      const bar = (label, v) => el('div', { class: 'ov-row' },
        el('span', { class: 'muted small' }, label + ' ' + (v == null ? '–' : Math.round(v) + '%')),
        el('div', { class: 'ov-bar' }, el('i', { style: 'width:' + Math.min(100, v || 0) + '%' })));
      const kids = [
        el('h3', {}, el('span', { class: 'ov-dot ' + (on ? 'ok' : 'bad') }), ' ' + s.name),
        el('div', { class: 'muted small' }, s.host + ' · ' + (on ? 'up ' + fmtDur(st.uptime_secs) : (st.error || 'offline'))),
      ];
      if (on) kids.push(bar('CPU', st.cpu_percent), bar('Memory', st.mem_percent), bar('Disk', st.disk_percent));
      grid.append(el('div', {
        class: 'panel ov-card',
        onclick: () => { setServer(s.id); resetForServer(); switchView('dash'); toast('Now using: ' + serverName(s.id)); },
      }, el('div', { class: 'panel-body' }, ...kids)));
    }
  } catch (e) { toast(e.message, true); }
  ovBusy = false;
}
setInterval(() => { if (loggedIn && view === 'overview') loadOverview(); }, 10000);

async function loadServerList() {
  await loadServers();
  const body = $('#sr-list'); body.replaceChildren();
  $('#sr-count').textContent = servers.length ? servers.length + (servers.length === 1 ? ' server' : ' servers') : '0';
  if (!servers.length) {
    body.append(el('tr', {}, el('td', { colspan: '5', class: 'muted' }, 'No servers yet. Add one above to get started.')));
  }
  for (const s of servers) body.append(el('tr', {},
    el('td', { 'data-label': 'Name' }, el('b', {}, s.name)),
    el('td', { 'data-label': 'Address' }, s.host + ':' + s.port),
    el('td', { 'data-label': 'User' }, s.user),
    el('td', { 'data-label': 'Login' }, el('span', { class: 'tag ' + (s.auth === 'key' ? 'ok' : 'muted') }, s.auth === 'key' ? 'Key' : 'Password')),
    el('td', { class: 'actions' },
      el('button', { class: 'btn sm', onclick: () => testServer(s) }, 'Test'),
      el('button', { class: 'btn sm', onclick: () => { setServer(s.id); onServerChanged(); } }, 'Use'),
      s.id ? el('button', { class: 'btn sm danger', onclick: () => delServer(s) }, 'Remove') : '')));
}
async function testServer(s) {
  toast('Testing ' + s.name + '...');
  try {
    const r = await send('/servers/test', { id: s.id });
    if (r.ok) showText(s.name + ' - connected', r.info); else toast(s.name + ': ' + r.error, true);
  } catch (e) { toast(e.message, true); }
}
async function delServer(s) {
  if (!confirm('Remove "' + s.name + '" from the panel? The server itself is not touched.')) return;
  try {
    await send('/servers/delete', { id: s.id });
    if (curServer === s.id) { setServer(0); resetForServer(); }
    loadServerList();
  } catch (e) { toast(e.message, true); }
}
$('#sr-auth').addEventListener('change', () => {
  const key = $('#sr-auth').value === 'key';
  $('#sr-pass').hidden = key; $('#sr-key').hidden = !key; $('#sr-phrase').hidden = !key;
});
$('#sr-save').addEventListener('click', async () => {
  const key = $('#sr-auth').value === 'key';
  const btn = $('#sr-save'); btn.disabled = true;
  try {
    await send('/servers', {
      name: $('#sr-name').value, host: $('#sr-host').value, port: Number($('#sr-port').value) || 22, user: $('#sr-user').value,
      auth: $('#sr-auth').value, password: key ? null : $('#sr-pass').value, private_key: key ? $('#sr-key').value : null,
      passphrase: key ? $('#sr-phrase').value : null, host_key_sha256: $('#sr-fp').value,
    });
    for (const id of ['sr-name', 'sr-host', 'sr-pass', 'sr-key', 'sr-phrase', 'sr-fp']) $('#' + id).value = '';
    toast('Server added'); loadServerList();
  } catch (e) { toast(e.message, true); }
  finally { btn.disabled = false; }
});
$('#ov-refresh').addEventListener('click', loadOverview);

/* ---------- music & video player ---------- */
const AUDIO_EXT = ['mp3', 'm4a', 'aac', 'ogg', 'oga', 'opus', 'wav', 'flac'];
const VIDEO_EXT = ['mp4', 'm4v', 'webm', 'mov', 'mkv'];
const extOf = n => (n.includes('.') ? n.split('.').pop().toLowerCase() : '');
const isVideo = n => VIDEO_EXT.includes(extOf(n));
const isMedia = n => AUDIO_EXT.includes(extOf(n)) || isVideo(n);
let mdPath = null, mdServer = -1, mdLoadP = null, mdItems = [];
let mdQueue = [], mdQueueServer = 0, mdIdx = -1, mdShuffle = false, mdRepeat = 0;
const mdPlayer = () => (mdQueue[mdIdx] && isVideo(mdQueue[mdIdx].name) ? $('#md-video') : $('#md-audio'));

async function loadMedia(path) {
  try {
    const r = await api('/files' + (path ? '?path=' + enc(path) : ''));
    mdPath = r.path; mdServer = curServer; $('#md-path').textContent = r.path;
    const items = r.entries.filter(f => f.is_dir || isMedia(f.name));
    mdItems = items.filter(f => !f.is_dir);
    const list = $('#md-list'); list.replaceChildren();
    if (!items.length) list.append(el('p', { class: 'muted small' }, 'No folders or audio/video files here'));
    for (const f of items) {
      list.append(el('div', { class: 'md-row' + (f.is_dir ? ' dir' : ''), onclick: () => (f.is_dir ? loadMedia(f.path) : playFolder(f)) },
        (f.is_dir ? '📁 ' : (isVideo(f.name) ? '🎬 ' : '🎵 ')) + f.name));
    }
  } catch (e) { toast(e.message, true); }
}
$('#md-up').addEventListener('click', () => { if (mdPath && mdPath !== '/') loadMedia(mdPath.slice(0, mdPath.lastIndexOf('/')) || '/'); });

function playFolder(f) {
  mdQueue = mdItems.slice(); mdQueueServer = mdServer;
  playIndex(mdQueue.findIndex(x => x.path === f.path));
}
async function playFile(f) {
  mdPath = f.path.slice(0, f.path.lastIndexOf('/')) || '/'; mdServer = curServer;
  switchView('media');
  await mdLoadP;
  const i = mdItems.findIndex(x => x.path === f.path);
  if (i >= 0) playFolder(f);
}
function renderQueue() {
  const box = $('#md-queue'); box.replaceChildren();
  mdQueue.forEach((t, i) => box.append(el('div', { class: 'md-row' + (i === mdIdx ? ' cur' : ''), onclick: () => playIndex(i) },
    (i === mdIdx ? '▶ ' : '') + t.name)));
}
function updateMini() {
  const t = mdQueue[mdIdx], b = $('#md-mini');
  if (!t || !b) { if (b) b.hidden = true; return; }
  b.hidden = false; b.textContent = (mdPlayer().paused ? '▶ ' : '❚❚ ') + t.name.slice(0, 28);
}
function playIndex(i) {
  if (i < 0 || i >= mdQueue.length) return;
  for (const p of [$('#md-audio'), $('#md-video')]) { p.pause(); p.removeAttribute('src'); p.load(); }
  mdIdx = i;
  const t = mdQueue[i], vid = isVideo(t.name), p = vid ? $('#md-video') : $('#md-audio');
  $('#md-video').hidden = !vid; $('#md-audio-box').hidden = vid;
  $('#md-title').textContent = t.name;
  p.src = '/api/files/stream?path=' + enc(t.path) + '&server=' + mdQueueServer;
  p.play().catch(() => toast('Your browser could not play ' + t.name + '. Common formats work best: mp3, m4a, ogg, wav, flac, mp4, webm.', true));
  if ('mediaSession' in navigator) navigator.mediaSession.metadata = new MediaMetadata({ title: t.name });
  renderQueue(); updateMini();
}
function mdNext(auto) {
  if (!mdQueue.length) return;
  if (auto && mdRepeat === 2) { const p = mdPlayer(); p.currentTime = 0; p.play(); return; }
  let i;
  if (mdShuffle && mdQueue.length > 1) { do { i = Math.floor(Math.random() * mdQueue.length); } while (i === mdIdx); }
  else {
    i = mdIdx + 1;
    if (i >= mdQueue.length) { if (mdRepeat === 1 || !auto) i = 0; else { updateMini(); return; } }
  }
  playIndex(i);
}
function mdPrev() {
  if (!mdQueue.length) return;
  const p = mdPlayer();
  if (p.currentTime > 3) { p.currentTime = 0; return; }
  playIndex(mdIdx > 0 ? mdIdx - 1 : mdQueue.length - 1);
}
function mdStop() {
  for (const p of [$('#md-audio'), $('#md-video')]) { if (p) { p.pause(); p.removeAttribute('src'); p.load(); } }
  mdQueue = []; mdIdx = -1;
  const t = $('#md-title'); if (t) t.textContent = 'Pick a song or video on the left';
  const q = $('#md-queue'); if (q) q.replaceChildren();
  updateMini();
}
$('#md-prev').addEventListener('click', mdPrev);
$('#md-next').addEventListener('click', () => mdNext(false));
$('#md-shuf').addEventListener('click', () => { mdShuffle = !mdShuffle; $('#md-shuf').textContent = 'Shuffle: ' + (mdShuffle ? 'on' : 'off'); });
$('#md-rep').addEventListener('click', () => { mdRepeat = (mdRepeat + 1) % 3; $('#md-rep').textContent = 'Repeat: ' + ['off', 'all', 'one'][mdRepeat]; });
$('#md-mini').addEventListener('click', () => { const p = mdPlayer(); if (p.paused) p.play(); else p.pause(); });
for (const p of [$('#md-audio'), $('#md-video')]) {
  p.addEventListener('ended', () => mdNext(true));
  p.addEventListener('play', updateMini);
  p.addEventListener('pause', updateMini);
  p.addEventListener('error', () => { if (p.getAttribute('src')) toast('Could not play this file in your browser', true); });
}
if ('mediaSession' in navigator) {
  navigator.mediaSession.setActionHandler('play', () => mdPlayer().play());
  navigator.mediaSession.setActionHandler('pause', () => mdPlayer().pause());
  navigator.mediaSession.setActionHandler('previoustrack', mdPrev);
  navigator.mediaSession.setActionHandler('nexttrack', () => mdNext(false));
}

/* ---------- file manager ---------- */
const FILE_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z"/><path d="M14 2v6h6"/></svg>';
const FOLDER_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"/></svg>';
function fileIcon(f) {
  const i = el('span', { class: 'file-ico' + (f.is_dir ? ' dir' : '') });
  i.innerHTML = f.is_dir ? FOLDER_ICON : FILE_ICON;
  return i;
}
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
  $('#f-count').textContent = r.entries.length + (r.entries.length === 1 ? ' item' : ' items');
  if (!r.entries.length) body.append(el('tr', {}, el('td', { colspan: '5', class: 'muted' }, 'Empty directory')));
  for (const f of r.entries) {
    const name = el('button', { class: 'name' + (f.is_dir ? ' dir' : ''), onclick: () => (f.is_dir ? loadDir(f.path) : openEditor(f.path)) },
      fileIcon(f), el('span', {}, f.name + (f.is_symlink ? ' ↪' : '')));
    const acts = el('td', { class: 'actions' });
    if (f.is_dir) acts.append(el('button', { class: 'btn sm', onclick: () => downloadDir(f.path), title: 'Download folder as an archive' }, 'Zip'));
    else {
      if (isMedia(f.name)) acts.append(el('button', { class: 'btn sm', onclick: () => playFile(f) }, 'Play'));
      acts.append(el('button', { class: 'btn sm', onclick: () => download(f.path) }, 'Download'));
    }
    acts.append(
      el('button', { class: 'btn sm', onclick: () => renameEntry(f) }, 'Rename'),
      el('button', { class: 'btn sm', onclick: () => deleteEntry(f) }, 'Delete'));
    body.append(el('tr', {}, el('td', {}, name), el('td', { class: 'r', 'data-label': 'Size' }, f.is_dir ? '–' : fmtBytes(f.size)),
      el('td', { 'data-label': 'Modified' }, fmtTime(f.mtime)), el('td', { 'data-label': 'Mode' }, f.mode), acts));
  }
}
const childPath = n => (curPath === '/' ? '' : curPath) + '/' + n;
function download(p) { const a = el('a', { href: '/api/files/download?path=' + enc(p), download: '' }); document.body.append(a); a.click(); a.remove(); }
function downloadDir(p) { const a = el('a', { href: '/api/files/archive?path=' + enc(p), download: '' }); document.body.append(a); a.click(); a.remove(); }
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
const CM_MODES = [
  ['text/plain', 'Plain text'],
  ['text/javascript', 'JavaScript'],
  ['application/json', 'JSON'],
  ['text/html', 'HTML'],
  ['text/css', 'CSS'],
  ['text/xml', 'XML'],
  ['text/x-python', 'Python'],
  ['text/x-sh', 'Shell'],
  ['text/x-yaml', 'YAML'],
  ['text/x-markdown', 'Markdown'],
  ['text/x-sql', 'SQL'],
  ['application/x-httpd-php', 'PHP'],
  ['text/x-go', 'Go'],
  ['text/x-rustsrc', 'Rust'],
  ['text/x-csrc', 'C'],
  ['text/x-c++src', 'C++'],
  ['text/x-java', 'Java'],
  ['text/x-toml', 'TOML'],
  ['text/x-properties', 'Properties'],
  ['text/x-dockerfile', 'Dockerfile'],
  ['text/x-nginx-conf', 'Nginx'],
];
const EXT_MODE = {
  js: 'text/javascript', mjs: 'text/javascript', cjs: 'text/javascript', jsx: 'text/javascript',
  json: 'application/json', html: 'text/html', htm: 'text/html', css: 'text/css', scss: 'text/css', less: 'text/css',
  xml: 'text/xml', svg: 'text/xml', py: 'text/x-python',
  sh: 'text/x-sh', bash: 'text/x-sh', zsh: 'text/x-sh', env: 'text/x-sh',
  yml: 'text/x-yaml', yaml: 'text/x-yaml', md: 'text/x-markdown', markdown: 'text/x-markdown',
  sql: 'text/x-sql', php: 'application/x-httpd-php', go: 'text/x-go', rs: 'text/x-rustsrc',
  c: 'text/x-csrc', h: 'text/x-csrc', cc: 'text/x-c++src', cpp: 'text/x-c++src', cxx: 'text/x-c++src', hpp: 'text/x-c++src',
  java: 'text/x-java', toml: 'text/x-toml',
  ini: 'text/x-properties', conf: 'text/x-properties', properties: 'text/x-properties',
  dockerfile: 'text/x-dockerfile',
};
function modeForPath(p) {
  const f = p.split('/').pop().toLowerCase();
  if (f === 'dockerfile' || f.startsWith('dockerfile.')) return 'text/x-dockerfile';
  if (f === 'nginx.conf') return 'text/x-nginx-conf';
  if (f === '.env' || f.startsWith('.env.')) return 'text/x-sh';
  const ext = f.includes('.') ? f.split('.').pop() : '';
  return EXT_MODE[ext] || 'text/plain';
}

let cm = null, edClean = '';
function editorDirty() { return !!cm && cm.getValue() !== edClean; }
function updateDirty() {
  const dirty = editorDirty();
  $('#ed-dirty').hidden = !dirty;
  $('#ed-title').title = dirty ? 'Unsaved changes' : '';
}
async function openEditor(p) {
  if (typeof CodeMirror === 'undefined') { toast('Editor bundle failed to load', true); return; }
  try {
    const r = await api('/files/read?path=' + enc(p));
    editPath = p; $('#ed-title').textContent = p;
    const mode = modeForPath(p);
    if (!cm) {
      cm = CodeMirror($('#ed-cm'), {
        value: r.content, mode, lineNumbers: true, indentUnit: 4, tabSize: 4,
        lineWrapping: false, matchBrackets: true, autoCloseBrackets: true, styleActiveLine: true,
        extraKeys: {
          'Ctrl-S': saveEditor, 'Cmd-S': saveEditor,
          'Ctrl-F': () => { $('#ed-find').focus(); $('#ed-find').select(); },
          'Cmd-F': () => { $('#ed-find').focus(); $('#ed-find').select(); },
        },
      });
      cm.on('change', updateDirty);
    } else {
      cm.setOption('mode', mode);
      cm.setValue(r.content);
    }
    edClean = r.content;
    $('#ed-mode').value = mode;
    $('#ed-status').textContent = '';
    updateDirty();
    $('#editor').hidden = false;
    setTimeout(() => { cm.refresh(); cm.focus(); }, 30);
  } catch (e) { toast(e.message, true); }
}
async function saveEditor() {
  if (!cm || !editPath) return;
  const val = cm.getValue();
  const btn = $('#ed-save'); btn.disabled = true;
  try {
    await send('/files/write', { path: editPath, content: val }, 'PUT');
    edClean = val; updateDirty();
    $('#ed-status').textContent = 'Saved ' + new Date().toLocaleTimeString();
  } catch (e) { toast(e.message, true); }
  finally { btn.disabled = false; }
}
function closeEditor() {
  if (editorDirty() && !confirm('Discard unsaved changes?')) return;
  $('#editor').hidden = true;
}
function findInEditor(back) {
  if (!cm) return;
  const q = $('#ed-find').value;
  if (!q) { $('#ed-find').focus(); return; }
  const opts = { caseFold: true };
  let cur = cm.getSearchCursor(q, cm.getCursor(back ? 'from' : 'to'), opts);
  let hit = back ? cur.findPrevious() : cur.findNext();
  if (!hit) {
    const start = back ? CodeMirror.Pos(cm.lastLine()) : CodeMirror.Pos(cm.firstLine(), 0);
    cur = cm.getSearchCursor(q, start, opts);
    hit = back ? cur.findPrevious() : cur.findNext();
  }
  if (!hit) { $('#ed-status').textContent = 'No matches for “' + q + '”'; return; }
  cm.setSelection(cur.from(), cur.to());
  cm.scrollIntoView({ from: cur.from(), to: cur.to() }, 60);
  $('#ed-status').textContent = 'Match at line ' + (cur.from().line + 1);
}
function replaceInEditor() {
  if (!cm) return;
  const q = $('#ed-find').value, rep = $('#ed-replace').value;
  if (!q) { $('#ed-find').focus(); return; }
  const cur = cm.getSearchCursor(q, cm.getCursor('from'), { caseFold: true });
  if (!cur.findNext()) { $('#ed-status').textContent = 'No matches for “' + q + '”'; return; }
  const at = cur.from();
  cm.replaceRange(rep, cur.from(), cur.to());
  const next = cm.getSearchCursor(q, at, { caseFold: true });
  if (next.findNext()) cm.setSelection(next.from(), next.to());
  $('#ed-status').textContent = 'Replaced 1 match';
}
function replaceAllInEditor() {
  if (!cm) return;
  const q = $('#ed-find').value, rep = $('#ed-replace').value;
  if (!q) { $('#ed-find').focus(); return; }
  const cur = cm.getSearchCursor(q, CodeMirror.Pos(cm.firstLine(), 0), { caseFold: true });
  const hits = [];
  while (cur.findNext()) hits.push([cur.from(), cur.to()]);
  if (!hits.length) { $('#ed-status').textContent = 'No matches for “' + q + '”'; return; }
  cm.operation(() => {
    for (let i = hits.length - 1; i >= 0; i--) cm.replaceRange(rep, hits[i][0], hits[i][1]);
  });
  $('#ed-status').textContent = hits.length + (hits.length === 1 ? ' replacement' : ' replacements');
}
function goToLine() {
  if (!cm) return;
  const max = cm.lastLine() + 1;
  const v = prompt('Go to line (1–' + max + ')', String(cm.getCursor().line + 1));
  if (v == null) return;
  const n = parseInt(v, 10);
  if (!Number.isFinite(n) || n < 1 || n > max) { toast('Line must be between 1 and ' + max, true); return; }
  cm.setCursor(n - 1, 0);
  cm.focus();
  cm.scrollIntoView({ line: n - 1, ch: 0 }, 80);
  $('#ed-status').textContent = 'Line ' + n;
}
function toggleWrap() {
  if (!cm) return;
  const on = !cm.getOption('lineWrapping');
  cm.setOption('lineWrapping', on);
  $('#ed-wrap').setAttribute('aria-pressed', String(on));
  cm.focus();
}

$('#ed-mode').replaceChildren(...CM_MODES.map(([v, label]) => el('option', { value: v }, label)));
$('#ed-mode').addEventListener('change', e => { if (cm) { cm.setOption('mode', e.target.value); cm.focus(); } });
$('#ed-close').addEventListener('click', closeEditor);
$('#ed-save').addEventListener('click', saveEditor);
$('#ed-find-next').addEventListener('click', () => findInEditor(false));
$('#ed-find-prev').addEventListener('click', () => findInEditor(true));
$('#ed-replace-one').addEventListener('click', replaceInEditor);
$('#ed-replace-all').addEventListener('click', replaceAllInEditor);
$('#ed-goto').addEventListener('click', goToLine);
$('#ed-wrap').addEventListener('click', toggleWrap);
$('#ed-find').addEventListener('keydown', e => {
  if (e.key === 'Enter') { e.preventDefault(); findInEditor(e.shiftKey); }
});
$('#ed-replace').addEventListener('keydown', e => {
  if (e.key === 'Enter') { e.preventDefault(); replaceInEditor(); }
});
window.addEventListener('keydown', e => {
  if ($('#editor').hidden) return;
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); saveEditor(); }
  else if (e.key === 'Escape' && e.target === $('#ed-find') || e.key === 'Escape' && e.target === $('#ed-replace')) { e.preventDefault(); cm && cm.focus(); }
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
  const term = new Terminal({ cursorBlink: true, fontSize: deskSet.termFont, fontFamily: 'ui-monospace,Menlo,Consolas,monospace', theme: { background: '#1a0a0a', cursor: '#ff5252' } });
  const fit = new FitAddon.FitAddon(); term.loadAddon(fit); term.open(pane);
  const ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws/terminal?server=' + curServer);
  ws.binaryType = 'arraybuffer';
  const t = { id, pane, term, fit, ws, btn: null };
  const close = el('button', { title: 'Close terminal', onclick: ev => { ev.stopPropagation(); closeTerminal(t); } }, '✕');
  t.btn = el('span', { class: 'tab', onclick: () => activate(t) }, 'Terminal ' + id + ' · ' + serverName(curServer) + ' ', close);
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

/* ---------- embedded browser ---------- */
// In the desktop app the panel page runs inside the app's own WebView and
// `window.ipc` talks to the native host, which places a real browser-engine
// pane (WebView2/WKWebView) over #bw-stage — that can open any site. In a
// regular browser tab there is no native pane, so the same page falls back
// to an <iframe> preview (sites that refuse framing will stay blank there).
const bwDesktop = !!(window.ipc && typeof window.ipc.postMessage === 'function' && window.__KV_DESKTOP__);
const BW_HOME = 'https://example.com/';
let bwUrl = '';
const bwFrame = $('#bw-frame'), bwStage = $('#bw-stage'), bwAddr = $('#bw-url'), bwEmpty = $('#bw-empty');
function bwStore(key, fallback) {
  try { const v = JSON.parse(localStorage.getItem(key)); if (Array.isArray(v)) return v; } catch (_) {}
  return fallback.slice();
}
function bwSave(key, v) { try { localStorage.setItem(key, JSON.stringify(v)); } catch (_) {} }
let bwBookmarks = bwStore('kv_bw_bookmarks', ['https://www.wikipedia.org/', 'https://example.com/']);
let bwRecent = bwStore('kv_bw_recent', []);
function bwHost(u) { try { return new URL(u).hostname.replace(/^www\./, ''); } catch (_) { return u; } }
function bwNormalize(q) {
  q = (q || '').trim();
  if (!q) return '';
  if (/^(https?:\/\/|about:|data:text\/html)/i.test(q)) return q;
  if (!/\s/.test(q) && q.includes('.')) return 'https://' + q;
  return 'https://duckduckgo.com/?q=' + enc(q);
}
function bwSend(obj) { if (bwDesktop) { try { window.ipc.postMessage(JSON.stringify(obj)); } catch (_) {} } }
function bwStageRect(t, url) {
  const r = bwStage.getBoundingClientRect(), d = window.devicePixelRatio || 1;
  if (r.width < 8 || r.height < 8) return null;
  return { t, x: Math.round(r.x * d), y: Math.round(r.y * d), w: Math.round(r.width * d), h: Math.round(r.height * d), url: url || '' };
}
let bwRaf = 0;
function bwSyncRect() {
  if (!bwDesktop || view !== 'browser') return;
  cancelAnimationFrame(bwRaf);
  bwRaf = requestAnimationFrame(() => { const m = bwStageRect('show', ''); if (m) bwSend(m); });
}
function bwHide() { if (bwDesktop) bwSend({ t: 'hide' }); }
function bwSetLoading(on) {
  $('#bw-loading').hidden = !on;
  bwStage.classList.toggle('loading', on);
  $('#bw-reload').textContent = on ? '✕' : '↻';
  $('#bw-reload').title = on ? 'Stop loading' : 'Reload';
}
function bwPushRecent(u) {
  if (!u || u === 'about:blank') return;
  if (bwRecent[0] && bwRecent[0].u === u) return;
  bwRecent.unshift({ u, t: Date.now() });
  bwRecent = bwRecent.slice(0, 30);
  bwSave('kv_bw_recent', bwRecent);
  renderBwRecent();
}
function bwUpdateStar() {
  const on = bwBookmarks.includes(bwUrl);
  const star = $('#bw-star');
  star.textContent = on ? '★' : '☆';
  star.classList.toggle('on', on);
}
function bwShowPage(u) {
  bwUrl = u;
  if (document.activeElement !== bwAddr) bwAddr.value = u;
  bwEmpty.hidden = true;
  bwUpdateStar();
}
function bwGo(raw, opts = {}) {
  const url = bwNormalize(typeof raw === 'string' ? raw : bwAddr.value);
  if (!url) return;
  bwShowPage(url);
  bwSetLoading(true);
  // The stage can be below the fold (apps panel above it): bring it into
  // view first, otherwise the desktop pane opens off-screen and looks dead.
  if (opts.scroll !== false) bwStage.scrollIntoView({ behavior: 'auto', block: 'start' });
  if (bwDesktop) {
    requestAnimationFrame(() => {
      const m = bwStageRect('show', url);
      if (m) bwSend(m); else bwSend({ t: 'nav', url });
    });
  } else {
    bwFrame.src = url;
  }
  bwPushRecent(url);
}
const BW_KIND = { docker: 'Docker', caddy: 'Caddy', listen: 'Port' };
async function loadGuiServices() {
  const list = $('#bw-apps');
  if (!list) return;
  $('#bw-apps-title').textContent = 'Apps on ' + serverName(curServer);
  list.replaceChildren(el('p', { class: 'muted small' }, 'Detecting apps on ' + serverName(curServer) + ' over SSH…'));
  try {
    const r = await api('/gui/services?server=' + curServer);
    list.replaceChildren();
    if (!r.services.length) {
      list.append(el('p', { class: 'muted small' }, 'No web apps found on this server yet. Start a Docker container, a Caddy site or any app listening on a port, then press “Detect again”.'));
      return;
    }
    for (const a of r.services) {
      const chip = el('button', {
        class: 'bw-app-chip',
        title: (a.domain ? ('https://' + a.domain) : (a.vps_host + ':' + a.vps_port)) + ' · ' + a.detail,
        onclick: () => bwOpenApp(a, chip),
      },
        el('span', { class: 'bw-dot ' + a.kind }),
        el('span', {}, a.label),
        el('span', { class: 'bw-app-open' }, '↗'));
      list.append(chip);
    }
  } catch (e) {
    list.replaceChildren(el('p', { class: 'muted small' }, 'Could not detect apps: ' + e.message));
  }
}
function bwOpenApp(item, btn) {
  const restore = () => { btn.disabled = false; btn.classList.remove('is-busy'); };
  // Like a real browser: opening a site fills the whole window.
  const bwWin = deskWindows.get('browser');
  if (bwWin && !bwWin.maximized) toggleMaxWin(bwWin);
  bwStage.scrollIntoView({ behavior: 'auto', block: 'start' });
  if (item.domain) { bwGo('https://' + item.domain); return; }
  btn.disabled = true; btn.classList.add('is-busy');
  send('/gui/open', { id: curServer, host: item.vps_host, port: item.vps_port })
    .then(r => bwGo(r.url))
    .catch(e => toast(e.message, true))
    .finally(restore);
}
$('#bw-apps-refresh').addEventListener('click', loadGuiServices);
function bwEnter() {
  loadGuiServices();
  $('#bw-mode').textContent = bwDesktop
    ? 'Embedded browser · built into the KINVPS desktop app'
    : 'Preview mode — some sites refuse to embed; the desktop app browses anything';
  bwFrame.style.display = bwDesktop ? 'none' : '';
  bwStage.classList.toggle('is-desktop', bwDesktop);
  renderBwBookmarks(); renderBwRecent(); bwUpdateStar();
  if (bwDesktop) {
    requestAnimationFrame(() => {
      if (!bwUrl) bwGo(BW_HOME, { scroll: false });
      else { const m = bwStageRect('show', ''); if (m) bwSend(m); }
    });
  }
}
function renderBwBookmarks() {
  const bar = $('#bw-bookmarks');
  bar.replaceChildren();
  for (const u of bwBookmarks) {
    const chip = el('button', { class: 'bw-chip', title: u, onclick: () => bwGo(u) }, bwHost(u));
    const x = el('button', { class: 'bw-chip-x', title: 'Remove bookmark', 'aria-label': 'Remove bookmark',
      onclick: e => { e.stopPropagation(); bwBookmarks = bwBookmarks.filter(b => b !== u); bwSave('kv_bw_bookmarks', bwBookmarks); renderBwBookmarks(); bwUpdateStar(); } }, '×');
    chip.append(x);
    bar.append(chip);
  }
}
function renderBwRecent() {
  const wrap = $('#bw-history-wrap'), list = $('#bw-history');
  wrap.hidden = !bwRecent.length;
  list.replaceChildren();
  for (const r of bwRecent.slice(0, 12)) {
    list.append(el('button', { class: 'bw-hrow', title: r.u, onclick: () => bwGo(r.u) },
      el('span', { class: 'bw-hurl' }, bwHost(r.u)),
      el('span', { class: 'muted small' }, fmtTime(r.t))));
  }
}
$('#bw-form').addEventListener('submit', e => { e.preventDefault(); bwGo(); });
bwAddr.addEventListener('keydown', e => { if (e.key === 'Escape') { bwAddr.value = bwUrl; bwAddr.blur(); } });
$('#bw-back').addEventListener('click', () => {
  if (bwDesktop) bwSend({ t: 'back' });
  else { try { bwFrame.contentWindow.history.back(); } catch (_) { toast('This site does not allow back navigation while embedded', true); } }
});
$('#bw-fwd').addEventListener('click', () => {
  if (bwDesktop) bwSend({ t: 'forward' });
  else { try { bwFrame.contentWindow.history.forward(); } catch (_) { toast('This site does not allow forward navigation while embedded', true); } }
});
$('#bw-reload').addEventListener('click', () => {
  if (bwDesktop) { bwSend({ t: 'reload' }); return; }
  if (!bwUrl) return;
  bwSetLoading(true);
  try { bwFrame.contentWindow.location.reload(); }
  catch (_) { bwFrame.src = 'about:blank'; requestAnimationFrame(() => { bwFrame.src = bwUrl; }); }
});
$('#bw-home').addEventListener('click', () => bwGo(BW_HOME));
$('#bw-star').addEventListener('click', () => {
  if (!bwUrl) { toast('Visit a page first', true); return; }
  if (bwBookmarks.includes(bwUrl)) bwBookmarks = bwBookmarks.filter(b => b !== bwUrl);
  else bwBookmarks.unshift(bwUrl);
  bwSave('kv_bw_bookmarks', bwBookmarks);
  renderBwBookmarks(); bwUpdateStar();
});
$('#bw-newtab').addEventListener('click', async () => {
  if (!bwUrl) return;
  if (bwDesktop) {
    // Everything stays inside the system: copy instead of escaping to an external browser.
    try { await navigator.clipboard.writeText(bwUrl); toast('Link copied — pages stay inside KINVPS'); }
    catch (_) { toast('Copy was blocked by the browser', true); }
  } else window.open(bwUrl, '_blank', 'noopener');
});
$('#bw-history-clear').addEventListener('click', () => { bwRecent = []; bwSave('kv_bw_recent', bwRecent); renderBwRecent(); });
bwFrame.addEventListener('load', () => {
  bwSetLoading(false);
  try {
    const h = bwFrame.contentWindow.location.href;
    if (h && h !== 'about:blank') { bwShowPage(h); bwPushRecent(h); }
  } catch (_) { /* cross-origin: address bar keeps the requested URL */ }
});
// Native host -> page state (desktop app only).
window.__kvBrowser = {
  onState(s) {
    if (s.url && s.url !== 'about:blank') { bwShowPage(s.url); bwPushRecent(s.url); }
    if (s.title) $('#bw-title').textContent = s.title;
    $('#bw-back').disabled = !s.back;
    $('#bw-fwd').disabled = !s.forward;
    bwSetLoading(!!s.loading);
  }
};
// Keep the native pane glued to the stage when the window, sidebar or page scroll moves it.
if (bwDesktop) {
  new ResizeObserver(() => bwSyncRect()).observe(bwStage);
  document.addEventListener('scroll', () => bwSyncRect(), true);
  window.addEventListener('resize', () => bwSyncRect());
}
renderBwBookmarks();

/* ---------- KINVPS Desktop OS ----------
   A macOS-inspired desktop shell: menu bar, Dock, Launchpad, Spotlight and a
   central window manager. Every classic app section (#view-*) is moved into
   a floating window on launch and back to the pool on close, so existing
   state (terminals, editor, scroll) is never destroyed. All backend calls
   reuse the same api()/send() contracts as before. */
let pollFastMs = 5000;
let deskReady = false;
const deskWindows = new Map();
let deskZ = 10, deskActive = null;

/* ----- persistent desktop settings ----- */
const DEFSET = { theme: 'dark', wallpaper: 0, dockHide: false, dockMag: true, widgets: true, icons: true, notif: true, bright: 100, termFont: 14, refresh: 5000 };
let deskSet = (() => {
  try { return { ...DEFSET, ...(JSON.parse(localStorage.getItem('kv_desk_settings') || '{}')) }; }
  catch (_) { return { ...DEFSET }; }
})();
function saveSet() { try { localStorage.setItem('kv_desk_settings', JSON.stringify(deskSet)); } catch (_) {} }
function applySettings() {
  const light = deskSet.theme === 'light';
  document.body.classList.toggle('desk-light', light);
  const wp = $('#wallpaper');
  if (wp) {
    wp.className = 'wp-' + (deskSet.wallpaper % 4);
    wp.style.filter = 'brightness(' + Math.round(deskSet.bright * (light ? 1.45 : 1)) + '%) saturate(' + (light ? '.75' : '1') + ')';
  }
  const av = $('#app-view');
  if (av) av.classList.toggle('dock-hide', !!deskSet.dockHide);
  const w = $('#widgets'); if (w) w.style.display = deskSet.widgets ? '' : 'none';
  const ic = $('#desktop-icons'); if (ic) ic.style.display = deskSet.icons ? '' : 'none';
  pollFastMs = deskSet.refresh || 5000;
}
const deskSvg = p => '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + p + '</svg>';
const ICONS = {
  dash: deskSvg('<path d="M22 12h-4l-3 9L9 3l-3 9H2"/>'),
  files: deskSvg('<path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/>'),
  term: deskSvg('<rect x="2" y="4" width="20" height="16" rx="2"/><path d="m6 9 4 3-4 3M12 15h6"/>'),
  docker: deskSvg('<path d="m7.5 4.27 9 5.15"/><path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z"/><path d="m3.3 7 8.7 5 8.7-5"/><path d="M12 22V12"/>'),
  browser: deskSvg('<circle cx="12" cy="12" r="10"/><path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20"/><path d="M2 12h20"/>'),
  logs: deskSvg('<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z"/><path d="M14 2v6h6M16 13H8M16 17H8M10 9H8"/>'),
  svc: deskSvg('<path d="M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3"/><path d="M1 14h6M9 8h6M17 16h6"/>'),
  servers: deskSvg('<rect x="2" y="3" width="20" height="7" rx="2"/><rect x="2" y="14" width="20" height="7" rx="2"/><path d="M6 6.5h.01M6 17.5h.01"/>'),
  alerts: deskSvg('<path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.7 21a2 2 0 0 1-3.4 0"/>'),
  overview: deskSvg('<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/>'),
  cmds: deskSvg('<path d="m8 9-4 3 4 3M16 9l4 3-4 3M14 5l-4 14"/>'),
  audit: deskSvg('<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z"/><path d="m9 12 2 2 4-4"/>'),
  proc: deskSvg('<rect x="7" y="7" width="10" height="10" rx="2"/><path d="M9 2v3M15 2v3M9 19v3M15 19v3M2 9h3M2 15h3M19 9h3M19 15h3"/>'),
  account: deskSvg('<path d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/>'),
  settings: deskSvg('<path d="M4 6h10M18 6h2M4 12h4M12 12h8M4 18h13M20 18h0"/><circle cx="16" cy="6" r="2"/><circle cx="10" cy="12" r="2"/><circle cx="19" cy="18" r="2"/>'),
  net: deskSvg('<circle cx="12" cy="12" r="3"/><circle cx="5" cy="5" r="2"/><circle cx="19" cy="5" r="2"/><circle cx="5" cy="19" r="2"/><circle cx="19" cy="19" r="2"/><path d="m7 7 3 3M17 7l-3 3M7 17l3-3M17 17l-3-3"/>'),
  about: deskSvg('<circle cx="12" cy="12" r="10"/><path d="M12 16v-4M12 8h.01"/>'),
  tailscale: deskSvg('<circle cx="6" cy="6" r="2.6" fill="#fff" stroke="none"/><circle cx="18" cy="7" r="2.6" fill="#fff" stroke="none"/><circle cx="12" cy="18" r="2.6" fill="#fff" stroke="none"/><path d="M8.2 7.7 10.2 15.5M15.8 9.3 13.8 15.5M8.8 6h6.4M9.2 17h5.6"/>'),
  media: deskSvg('<path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/>'),
  bell: deskSvg('<path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.7 21a2 2 0 0 1-3.4 0"/>'),
  grid: deskSvg('<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/>'),
  search: deskSvg('<circle cx="11" cy="11" r="7"/><path d="m21 21-4.3-4.3"/>'),
};
/* macOS-style squircle icons (per Apple HIG guidance: square canvas,
   centered content with margin, rounded-rectangle mask, soft light-to-dark
   gradient backgrounds, bold simple glyphs). Original artwork in that
   spirit — no Apple assets are used. */
const ICON_GRAD = {
  dash: ['#3a3a40', '#000000'], files: ['#6fd3ff', '#1e9be8'], term: ['#4b4b52', '#050505'],
  docker: ['#2ea3e0', '#0b6fa8'], browser: ['#ffffff', '#cfe6ff'], logs: ['#b9b9c2', '#6e6e78'],
  svc: ['#d1d1d8', '#8e8e96'], servers: ['#ff8a80', '#d62f2f'], alerts: ['#ffb340', '#e07b00'],
  overview: ['#6d6df2', '#3b3bd6'], cmds: ['#8a6d3f', '#5e461f'], audit: ['#3fc1b0', '#0b6e63'],
  proc: ['#ff5c7a', '#d81e4e'], account: ['#9a9aa8', '#55555f'], settings: ['#c7c7cf', '#7a7a84'],
  net: ['#3fc3e0', '#0277bd'], about: ['#454b58', '#17181d'], tailscale: ['#38b6ff', '#2456d6'], media: ['#ff6482', '#bf2a6e'], bell: ['#ffb340', '#e07b00'],
  grid: ['#e8e8ee', '#a1a1ab'], search: ['#98989f', '#48484a'],
};
const ICON_CUSTOM = {
  files() {
    return '<svg viewBox="0 0 64 64" aria-hidden="true"><defs><linearGradient id="gg-files" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#6fd3ff"/><stop offset="1" stop-color="#1e9be8"/></linearGradient><clipPath id="clip-files"><rect x="6" y="6" width="52" height="52" rx="14"/></clipPath></defs>'
      + '<rect x="6" y="6" width="52" height="52" rx="14" fill="url(#gg-files)"/>'
      + '<g clip-path="url(#clip-files)"><path d="M6 6h26v52H6z" fill="#eaf7ff"/>'
      + '<rect x="23" y="23" width="4.5" height="11" rx="2.25" fill="#14406b"/><rect x="36.5" y="23" width="4.5" height="11" rx="2.25" fill="#eaf7ff"/>'
      + '<path d="M32 31v9" stroke="#14406b" stroke-width="3" stroke-linecap="round"/>'
      + '<path d="M21 41q11 10 22 0" fill="none" stroke="#14406b" stroke-width="3.2" stroke-linecap="round"/></g></svg>';
  },
  term() {
    return '<svg viewBox="0 0 64 64" aria-hidden="true"><defs><linearGradient id="gg-term" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#4b4b52"/><stop offset="1" stop-color="#050505"/></linearGradient></defs>'
      + '<rect x="6" y="6" width="52" height="52" rx="14" fill="url(#gg-term)"/>'
      + '<path d="M19 24l11 8-11 8" fill="none" stroke="#4ade80" stroke-width="5" stroke-linecap="round" stroke-linejoin="round"/>'
      + '<path d="M35 44h13" stroke="#4ade80" stroke-width="5" stroke-linecap="round"/></svg>';
  },
  browser() {
    return '<svg viewBox="0 0 64 64" aria-hidden="true"><defs><linearGradient id="gg-browser" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#ffffff"/><stop offset="1" stop-color="#cfe6ff"/></linearGradient></defs>'
      + '<rect x="6" y="6" width="52" height="52" rx="14" fill="url(#gg-browser)"/>'
      + '<circle cx="32" cy="32" r="18" fill="#eff8ff" stroke="#2b7de9" stroke-width="3"/>'
      + '<path d="M32 17l6 15h-12z" fill="#e03131"/><path d="M32 47l-6-15h12z" fill="#c3cedb"/>'
      + '<circle cx="32" cy="32" r="2.6" fill="#2b7de9"/></svg>';
  },
  dash() {
    return '<svg viewBox="0 0 64 64" aria-hidden="true"><defs><linearGradient id="gg-dash" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#3a3a40"/><stop offset="1" stop-color="#000000"/></linearGradient></defs>'
      + '<rect x="6" y="6" width="52" height="52" rx="14" fill="url(#gg-dash)"/>'
      + '<path d="M11 34h11l5-13 7 24 5-11h14" fill="none" stroke="#30d158" stroke-width="4.2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  },
  about() {
    return '<svg viewBox="0 0 64 64" aria-hidden="true"><defs><linearGradient id="gg-about" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#5a6274"/><stop offset="1" stop-color="#23262e"/></linearGradient><linearGradient id="gg-screen" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#5db2ff"/><stop offset="1" stop-color="#1e6fd9"/></linearGradient></defs>'
      + '<rect x="6" y="6" width="52" height="52" rx="14" fill="url(#gg-about)"/>'
      + '<rect x="12" y="15" width="40" height="28" rx="3" fill="url(#gg-screen)" stroke="#cfd6e4" stroke-width="2.4"/>'
      + '<circle cx="24" cy="24" r="3.4" fill="#fff" opacity=".9"/>'
      + '<path d="M32 43v6M22 51h20" stroke="#cfd6e4" stroke-width="3" stroke-linecap="round"/></svg>';
  },
  settings() {
    return '<svg viewBox="0 0 64 64" aria-hidden="true"><defs><linearGradient id="gg-settings" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#c7c7cf"/><stop offset="1" stop-color="#7a7a84"/></linearGradient></defs>'
      + '<rect x="6" y="6" width="52" height="52" rx="14" fill="url(#gg-settings)"/>'
      + '<g stroke="#f2f2f6" stroke-width="5" stroke-linecap="round"><circle cx="29" cy="29" r="8.5" fill="none"/>'
      + '<path d="M29 13v6M29 39v6M13 29h6M39 29h6M17.7 17.7l4.2 4.2M36.1 36.1l4.2 4.2M40.3 17.7l-4.2 4.2M21.9 36.1l-4.2 4.2"/></g>'
      + '<g stroke="#f2f2f6" stroke-width="4" stroke-linecap="round"><circle cx="45" cy="45" r="5.5" fill="none"/>'
      + '<path d="M45 35v4M45 51v4M35 45h4M51 45h4"/></g></svg>';
  },
};
function iconHtml(id) {
  if (ICON_CUSTOM[id]) return ICON_CUSTOM[id]();
  const inner = (ICONS[id] || ICONS.grid).replace(/<svg[^>]*>/, '').replace('</svg>', '');
  const [c1, c2] = ICON_GRAD[id] || ICON_GRAD.grid;
  return '<svg viewBox="0 0 64 64" aria-hidden="true"><defs><linearGradient id="gg-' + id + '" x1="0" y1="0" x2="0" y2="1">'
    + '<stop offset="0" stop-color="' + c1 + '"/><stop offset="1" stop-color="' + c2 + '"/></linearGradient></defs>'
    + '<rect x="6" y="6" width="52" height="52" rx="14" fill="url(#gg-' + id + ')"/>'
    + '<ellipse cx="32" cy="13" rx="23" ry="9" fill="#fff" opacity=".13"/>'
    + '<g transform="translate(16 16) scale(1.333)" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' + inner + '</g></svg>';
}
const APPS = {
  dash:     { title: 'Activity Monitor' },
  overview: { title: 'Overview' },
  files:    { title: 'Finder' },
  term:     { title: 'Terminal', size: [860, 540] },
  svc:      { title: 'Services' },
  proc:     { title: 'Processes', size: [940, 600] },
  docker:   { title: 'Docker' },
  logs:     { title: 'Console' },
  cmds:     { title: 'Commands' },
  alerts:   { title: 'Alerts' },
  servers:  { title: 'Servers' },
  browser:  { title: 'Browser', size: [1080, 700], maximizedStart: true },
  audit:    { title: 'Activity Log' },
  account:  { title: 'Account' },
  settings: { title: 'Settings', size: [760, 560] },
  net:      { title: 'Network Utility' },
  about:    { title: 'About This Mac' },
  tailscale:{ title: 'Tailscale', size: [860, 620] },
  media:    { title: 'Music & video', size: [1020, 640] },
};
const DOCK_ORDER = ['dash', 'files', 'term', 'docker', 'browser', 'media', 'logs', 'svc', 'servers', 'alerts', 'overview', 'cmds', 'audit', 'proc', 'net', 'account', 'tailscale', 'settings', 'about'];
const DESK_ICONS = ['files', 'term', 'dash', 'browser', 'docker', 'servers', 'settings'];
function deskHas(id) { return deskWindows.has(id); }
function deskRunLoader(id) {
  if (id === 'dash') poll();
  else if (id === 'files') { if (curPath === null) loadDir(null); else loadDir(curPath); }
  else if (id === 'term') { if (!tabs.length) newTerminal(); else fitActive(); }
  else if (id === 'audit') loadAudit(true);
  else if (id === 'svc') loadServices();
  else if (id === 'proc') loadProcs();
  else if (id === 'docker') loadDocker();
  else if (id === 'logs') loadLogs(false);
  else if (id === 'cmds') loadCmds();
  else if (id === 'alerts') loadAlerts();
  else if (id === 'overview') loadOverview();
  else if (id === 'servers') loadServerList();
  else if (id === 'browser') bwEnter();
  else if (id === 'tailscale') loadTsApp();
  else if (id === 'media') mdLoadP = loadMedia(mdServer === curServer ? mdPath : null);
  else if (id === 'net') loadNetApp();
  else if (id === 'about') loadAboutApp();
  else if (id === 'settings') loadSettingsUI();
}
function deskServerChanged() {
  for (const id of [...deskWindows.keys()]) deskRunLoader(id);
  loadServers();
}

/* ----- window manager ----- */
function deskAreaRect() { const a = $('#desktop-area'); return a ? a.getBoundingClientRect() : { width: innerWidth, height: innerHeight, left: 0, top: 0 }; }
function winSaveRect(w) {
  try { localStorage.setItem('kv_win_' + w.id, JSON.stringify({ x: w.el.offsetLeft, y: w.el.offsetTop, w: w.el.offsetWidth, h: w.el.offsetHeight })); } catch (_) {}
}
function winClamp(w) {
  const a = deskAreaRect(), r = w.el.getBoundingClientRect();
  if (!w.maximized) {
    if (r.width > a.width - 8) w.el.style.width = Math.max(340, a.width - 8) + 'px';
    if (r.height > a.height - 8) w.el.style.height = Math.max(240, a.height - 8) + 'px';
  }
  let x = r.left - a.left, y = r.top - a.top;
  x = Math.min(Math.max(x, -r.width + 110), Math.max(0, a.width - 70));
  y = Math.min(Math.max(y, 0), Math.max(0, a.height - 44));
  w.el.style.left = x + 'px'; w.el.style.top = y + 'px';
}
function focusWin(w) {
  if (!w) return;
  deskActive = w.id;
  view = w.id;
  w.minimized = false;
  w.el.style.display = '';
  w.el.style.zIndex = ++deskZ;
  for (const o of deskWindows.values()) o.el.classList.toggle('inactive', o !== w);
  const nameEl = $('#mb-appname');
  if (nameEl) nameEl.textContent = APPS[w.id].title;
  document.querySelectorAll('.nav').forEach(b => b.classList.toggle('active', b.dataset.view === w.id));
  if (typeof bwDesktop !== 'undefined' && bwDesktop) {
    if (w.id === 'browser') requestAnimationFrame(() => bwSyncRect());
    else bwHide();
  }
  deskUpdateDock();
}
function deskLaunch(id, opts = {}) {
  const app = APPS[id];
  if (!app || !deskReady) return;
  view = id;
  const existing = deskWindows.get(id);
  if (existing) {
    focusWin(existing);
    if (opts.reload !== false) deskRunLoader(id);
    return existing;
  }
  const section = document.getElementById('view-' + id);
  if (!section) return;
  const area = $('#desktop-area'), wins = $('#windows');
  const count = deskWindows.size;
  const [dw, dh] = app.size || [900, 620];
  let saved = null;
  try { saved = JSON.parse(localStorage.getItem('kv_win_' + id) || 'null'); } catch (_) {}
  const aw = area.clientWidth || innerWidth, ah = area.clientHeight || innerHeight;
  const w0 = Math.min(saved && saved.w > 0 ? saved.w : dw, aw - 16);
  const h0 = Math.min(saved && saved.h > 0 ? saved.h : dh, ah - 12);
  const x0 = saved ? saved.x : Math.max(8, (aw - w0) / 2 + (count % 6) * 30 - 60);
  const y0 = saved ? saved.y : Math.max(6, (ah - h0) / 2 + (count % 6) * 24 - 40);

  const winEl = el('div', { class: 'window', id: 'win-' + id });
  const tClose = el('button', { class: 't-close', title: 'Close', onclick: () => closeWin(w) }, el('span', {}, '×'));
  const tMin = el('button', { class: 't-min', title: 'Minimize', onclick: () => minimizeWin(w) }, el('span', {}, '–'));
  const tMax = el('button', { class: 't-max', title: 'Zoom', onclick: () => toggleMaxWin(w) }, el('span', {}, '+'));
  const titleEl = el('div', { class: 'win-title' });
  titleEl.innerHTML = iconHtml(id);
  titleEl.append(el('span', {}, app.title));
  const bar = el('div', { class: 'win-titlebar' }, el('div', { class: 'traffic' }, tClose, tMin, tMax), titleEl);
  const body = el('div', { class: 'win-body' });
  const handles = ['e', 's', 'se'].map(d => el('div', { class: 'win-resize ' + d, 'data-dir': d }));
  winEl.append(bar, body, ...handles);
  Object.assign(winEl.style, { left: x0 + 'px', top: y0 + 'px', width: w0 + 'px', height: h0 + 'px' });
  body.appendChild(section);
  section.hidden = false;
  section.classList.add('app-content');
  wins.appendChild(winEl);

  const w = { id, el: winEl, body, section, minimized: false, maximized: false, prevRect: null };
  deskWindows.set(id, w);
  winEl.addEventListener('pointerdown', () => focusWin(w));
  deskDragBar(w, bar);
  for (const h of handles) deskResizeWin(w, h);
  if (app.maximizedStart) toggleMaxWin(w);
  focusWin(w);
  winClamp(w);
  deskRunLoader(id);
  if (id === 'term') requestAnimationFrame(() => fitActive());
  return w;
}
function closeWin(w) {
  if (!w) return;
  if (w.id === 'browser' && typeof bwDesktop !== 'undefined' && bwDesktop) bwHide();
  const pool = $('#app-pool');
  if (pool && w.section) { pool.appendChild(w.section); w.section.hidden = true; }
  w.el.remove();
  deskWindows.delete(w.id);
  try { localStorage.removeItem('kv_win_' + w.id); } catch (_) {}
  if (deskActive === w.id) {
    deskActive = null;
    const rest = [...deskWindows.values()];
    if (rest.length) focusWin(rest[rest.length - 1]);
    else { const n = $('#mb-appname'); if (n) n.textContent = 'Desktop'; }
  }
  deskUpdateDock();
}
function minimizeWin(w) {
  if (!w) return;
  w.minimized = true;
  w.el.classList.add('minimizing');
  w.el.style.transform = 'scale(.08)';
  w.el.style.opacity = '0';
  w.el.style.transformOrigin = 'bottom center';
  setTimeout(() => { w.el.style.display = 'none'; w.el.classList.remove('minimizing'); w.el.style.transform = ''; w.el.style.opacity = ''; }, 200);
  if (w.id === 'browser' && typeof bwDesktop !== 'undefined' && bwDesktop) bwHide();
  deskUpdateDock();
  if (deskActive === w.id) {
    deskActive = null;
    const rest = [...deskWindows.values()].filter(o => !o.minimized);
    if (rest.length) focusWin(rest[rest.length - 1]);
  }
}
function restoreWin(w) {
  if (!w) return;
  w.minimized = false;
  w.el.style.display = '';
  focusWin(w);
  if (w.id === 'term') requestAnimationFrame(() => fitActive());
  if (w.id === 'browser') requestAnimationFrame(() => bwSyncRect());
  if (w.id === 'dash') drawCharts();
}
function toggleMaxWin(w) {
  if (!w) return;
  const a = deskAreaRect();
  if (w.maximized) {
    w.maximized = false;
    w.el.classList.remove('maximized');
    if (w.prevRect) Object.assign(w.el.style, w.prevRect);
  } else {
    w.prevRect = { left: w.el.style.left, top: w.el.style.top, width: w.el.style.width, height: w.el.style.height };
    w.maximized = true;
    w.el.classList.add('maximized');
    Object.assign(w.el.style, { left: '0px', top: '0px', width: a.width + 'px', height: a.height + 'px' });
  }
  focusWin(w);
  if (w.id === 'term') requestAnimationFrame(() => fitActive());
}
function snapWin(w, side) {
  const a = deskAreaRect();
  if (!w.maximized) w.prevRect = { left: w.el.style.left, top: w.el.style.top, width: w.el.style.width, height: w.el.style.height };
  w.maximized = false;
  w.el.classList.remove('maximized');
  const half = Math.floor(a.width / 2);
  Object.assign(w.el.style, {
    top: '0px', height: a.height + 'px',
    left: side === 'l' ? '0px' : half + 'px', width: half + 'px',
  });
  winSaveRect(w);
  if (w.id === 'term') requestAnimationFrame(() => fitActive());
}
function deskDragBar(w, bar) {
  bar.addEventListener('pointerdown', e => {
    if (e.target.closest('.traffic') || w.maximized) return;
    focusWin(w);
    const r = w.el.getBoundingClientRect(), a = deskAreaRect();
    const dx = e.clientX - r.left, dy = e.clientY - r.top;
    bar.setPointerCapture(e.pointerId);
    const move = ev => {
      let x = ev.clientX - a.left - dx, y = ev.clientY - a.top - dy;
      x = Math.min(Math.max(x, -r.width + 110), a.width - 70);
      y = Math.min(Math.max(y, 0), a.height - 42);
      w.el.style.left = x + 'px'; w.el.style.top = y + 'px';
    };
    const up = ev => {
      bar.removeEventListener('pointermove', move);
      bar.removeEventListener('pointerup', up);
      if (ev.clientY <= 30) toggleMaxWin(w);
      else if (ev.clientX <= 3) snapWin(w, 'l');
      else if (ev.clientX >= innerWidth - 3) snapWin(w, 'r');
      else winSaveRect(w);
    };
    bar.addEventListener('pointermove', move);
    bar.addEventListener('pointerup', up);
  });
  bar.addEventListener('dblclick', e => { if (!e.target.closest('.traffic')) toggleMaxWin(w); });
}
function deskResizeWin(w, handle) {
  handle.addEventListener('pointerdown', e => {
    e.preventDefault(); e.stopPropagation();
    if (w.maximized) return;
    focusWin(w);
    const dir = handle.dataset.dir;
    const sx = e.clientX, sy = e.clientY, r = w.el.getBoundingClientRect();
    handle.setPointerCapture(e.pointerId);
    const move = ev => {
      if (dir.includes('e')) w.el.style.width = Math.max(360, r.width + (ev.clientX - sx)) + 'px';
      if (dir.includes('s')) w.el.style.height = Math.max(260, r.height + (ev.clientY - sy)) + 'px';
    };
    const up = () => {
      handle.removeEventListener('pointermove', move);
      handle.removeEventListener('pointerup', up);
      winSaveRect(w);
      if (w.id === 'term') requestAnimationFrame(() => fitActive());
    };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', up);
  });
}
function deskCascade() {
  let i = 0;
  for (const w of deskWindows.values()) {
    if (w.maximized) toggleMaxWin(w);
    Object.assign(w.el.style, { left: (40 + i * 34) + 'px', top: (18 + i * 28) + 'px' });
    winSaveRect(w);
    i++;
  }
}

/* ----- Dock ----- */
let dockTipEl = null;
function deskDockClick(id) {
  if (id === '__launchpad') { toggleLaunchpad(); return; }
  const w = deskWindows.get(id);
  if (!w) deskLaunch(id);
  else if (w.minimized) restoreWin(w);
  else focusWin(w);
}
function deskUpdateDock() {
  document.querySelectorAll('.dock-item').forEach(btn => {
    const id = btn.dataset.app;
    const old = btn.querySelector('.run-dot');
    if (old) old.remove();
    if (deskWindows.has(id)) btn.append(el('span', { class: 'run-dot' }));
  });
}
function buildDock() {
  const dock = $('#dock');
  dock.replaceChildren();
  const mk = (id, title, click, menu) => {
    const b = el('button', {
      class: 'dock-item', 'data-app': id, title,
      onclick: click,
      oncontextmenu: e => { e.preventDefault(); showCtx(e.clientX, e.clientY, menu()); },
    });
    if (id !== '__launchpad') b.innerHTML = iconHtml(id);
    else b.innerHTML = iconHtml('grid');
    b.addEventListener('mouseenter', () => {
      if (!dockTipEl) { dockTipEl = el('div', { id: 'dock-tip' }); document.body.append(dockTipEl); }
      const r = b.getBoundingClientRect();
      dockTipEl.textContent = title;
      dockTipEl.style.left = (r.left + r.width / 2) + 'px';
      dockTipEl.style.top = r.top + 'px';
      dockTipEl.hidden = false;
    });
    b.addEventListener('mouseleave', () => { if (dockTipEl) dockTipEl.hidden = true; });
    return b;
  };
  dock.append(mk('__launchpad', 'Launchpad', () => toggleLaunchpad(), () => [
    { label: 'Open Launchpad', action: toggleLaunchpad },
  ]));
  dock.append(el('div', { class: 'dock-sep' }));
  for (const id of DOCK_ORDER) {
    dock.append(mk(id, APPS[id].title, () => deskDockClick(id), () => {
      const items = [];
      if (!deskWindows.has(id)) items.push({ label: 'Open ' + APPS[id].title, action: () => deskLaunch(id) });
      else {
        const w = deskWindows.get(id);
        items.push({ label: 'Focus', action: () => restoreWin(w) });
        if (w.minimized) items.push({ label: 'Restore', action: () => restoreWin(w) });
        else items.push({ label: 'Minimize', action: () => minimizeWin(w) });
        items.push({ sep: true });
        items.push({ label: 'Quit', action: () => closeWin(w) });
      }
      return items;
    }));
  }
  dock.addEventListener('pointermove', e => {
    if (!deskSet.dockMag) return;
    for (const btn of dock.querySelectorAll('.dock-item')) {
      const r = btn.getBoundingClientRect();
      const d = Math.abs(e.clientX - (r.left + r.width / 2));
      const s = 1 + 0.42 * Math.max(0, 1 - d / 100);
      btn.style.transform = 'scale(' + s.toFixed(3) + ')';
    }
  });
  dock.addEventListener('pointerleave', () => {
    for (const btn of dock.querySelectorAll('.dock-item')) btn.style.transform = '';
  });
}
function buildDesktopIcons() {
  const wrap = $('#desktop-icons');
  wrap.replaceChildren();
  for (const id of DESK_ICONS) {
    const b = el('button', { class: 'desk-icon', title: APPS[id].title });
    b.innerHTML = iconHtml(id) + '<span>' + APPS[id].title + '</span>';
    b.addEventListener('click', () => {
      wrap.querySelectorAll('.desk-icon').forEach(x => x.classList.remove('selected'));
      b.classList.add('selected');
    });
    b.addEventListener('dblclick', () => deskLaunch(id));
    b.addEventListener('contextmenu', e => {
      e.preventDefault();
      showCtx(e.clientX, e.clientY, [
        { label: 'Open', action: () => deskLaunch(id) },
        { sep: true },
        { label: 'Change Wallpaper', action: cycleWallpaper },
        { sep: true },
        { label: 'Desktop Settings', action: () => deskLaunch('settings') },
      ]);
    });
    wrap.append(b);
  }
}

/* ----- context menus ----- */
function showCtx(x, y, items) {
  const m = $('#ctx-menu');
  m.replaceChildren();
  for (const it of items) {
    if (it.sep) { m.append(el('div', { class: 'mb-sep' })); continue; }
    const b = el('button', { class: 'mb-item', disabled: it.disabled || undefined, onclick: () => { hideCtx(); it.action && it.action(); } },
      el('span', {}, it.label), it.shortcut ? el('span', { class: 'sc' }, it.shortcut) : '');
    m.append(b);
  }
  m.hidden = false;
  const r = m.getBoundingClientRect();
  m.style.left = Math.min(x, innerWidth - r.width - 8) + 'px';
  m.style.top = Math.min(y, innerHeight - r.height - 8) + 'px';
}
function hideCtx() { const m = $('#ctx-menu'); if (m) m.hidden = true; }

/* ----- menu bar ----- */
let mbOpen = null;
function activeWin() { return deskActive ? deskWindows.get(deskActive) : null; }
function deskMenus() {
  return {
    logo: [
      { label: 'About VPS Manager', action: () => deskLaunch('about') },
      { sep: true },
      { label: 'System Settings…', action: () => deskLaunch('settings') },
      { sep: true },
      { label: 'Lock Screen (sign out)', action: () => showLogin() },
    ],
    file: [
      { label: 'New Terminal', shortcut: '', action: () => { deskLaunch('term'); newTerminal(); } },
      { label: 'Open Finder', action: () => deskLaunch('files') },
      { label: 'Upload to Finder…', action: () => { deskLaunch('files'); setTimeout(() => { const u = $('#f-upload'); if (u) u.click(); }, 250); } },
      { sep: true },
      { label: 'Open Browser', action: () => deskLaunch('browser') },
      { label: 'Detect VPS Apps', action: () => { deskLaunch('browser'); } },
    ],
    edit: [
      { label: 'Copy', shortcut: '⌃C', action: () => { if (!document.execCommand('copy')) toast('Select text first, then Copy', true); } },
      { label: 'Select All', shortcut: '⌃A', action: () => {
          const w = activeWin(); if (!w) return;
          const sel = getSelection(); sel.removeAllRanges();
          const r = document.createRange(); r.selectNodeContents(w.body); sel.addRange(r);
        } },
      { label: 'Paste into Terminal', action: async () => {
          if (deskActive !== 'term' || !activeTab) { toast('Open Terminal first', true); return; }
          try { const t = await navigator.clipboard.readText(); if (t) activeTab.term.paste(t); }
          catch (_) { toast('Clipboard read was blocked by the browser', true); }
        } },
    ],
    view: [
      { label: 'Launchpad', shortcut: 'F4', action: toggleLaunchpad },
      { label: 'Spotlight', shortcut: 'Ctrl+K', action: () => toggleSpotlight(true) },
      { sep: true },
      { label: deskSet.theme === 'light' ? 'Use Dark Appearance' : 'Use Light Appearance', action: () => { deskSet.theme = deskSet.theme === 'light' ? 'dark' : 'light'; saveSet(); applySettings(); loadSettingsUI(); } },
      { label: (deskSet.dockHide ? 'Show' : 'Auto-hide') + ' Dock', action: () => { deskSet.dockHide = !deskSet.dockHide; saveSet(); applySettings(); loadSettingsUI(); } },
      { label: (deskSet.widgets ? 'Hide' : 'Show') + ' Widgets', action: () => { deskSet.widgets = !deskSet.widgets; saveSet(); applySettings(); loadSettingsUI(); } },
      { sep: true },
      { label: 'Full Screen', action: () => { if (document.fullscreenElement) document.exitFullscreen(); else document.documentElement.requestFullscreen().catch(() => {}); } },
    ],
    window: [
      { label: 'Minimize', shortcut: '⌘M', disabled: !activeWin(), action: () => minimizeWin(activeWin()) },
      { label: activeWin() && activeWin().maximized ? 'Restore' : 'Zoom', disabled: !activeWin(), action: () => toggleMaxWin(activeWin()) },
      { label: 'Close Window', disabled: !activeWin(), action: () => closeWin(activeWin()) },
      { sep: true },
      { label: 'Cascade Windows', action: deskCascade },
      { label: 'Snap Left', disabled: !activeWin(), action: () => snapWin(activeWin(), 'l') },
      { label: 'Snap Right', disabled: !activeWin(), action: () => snapWin(activeWin(), 'r') },
      { sep: true },
      ...[...deskWindows.keys()].map(id => ({ label: APPS[id].title, action: () => { const w = deskWindows.get(id); if (w) restoreWin(w); } })),
    ],
    help: [
      { label: 'Keyboard Shortcuts', action: () => {
          $('#lg-title').textContent = 'Keyboard Shortcuts';
          $('#lg-text').value = 'Ctrl+K / Cmd+K — Spotlight\nAlt+Tab — switch window\nEsc — close menus, Launchpad, Spotlight\nDrag title bar — move window (top edge maximizes, side edges snap)\nDrag window edges — resize\nDouble-click title bar — zoom\nDouble-click desktop icon — open app';
          $('#logbox').hidden = false;
      } },
      { label: 'About VPS Manager', action: () => deskLaunch('about') },
    ],
  };
}
function openMenu(name, anchorEl) {
  const dd = $('#mb-dropdown');
  const items = deskMenus()[name] || [];
  dd.replaceChildren();
  for (const it of items) {
    if (it.sep) { dd.append(el('div', { class: 'mb-sep' })); continue; }
    dd.append(el('button', {
      class: 'mb-item', disabled: it.disabled || undefined,
      onclick: e => { e.stopPropagation(); closeMenus(); it.action && it.action(); },
    }, el('span', {}, it.label), it.shortcut ? el('span', { class: 'sc' }, it.shortcut) : ''));
  }
  dd.hidden = false;
  const r = anchorEl.getBoundingClientRect(), mr = $('#menubar').getBoundingClientRect();
  dd.style.left = Math.max(4, r.left - mr.left) + 'px';
  mbOpen = name;
  document.querySelectorAll('.mb-menu-btn').forEach(b => b.classList.toggle('open', b.dataset.menu === name));
}
function closeMenus() {
  mbOpen = null;
  const dd = $('#mb-dropdown'); if (dd) dd.hidden = true;
  document.querySelectorAll('.mb-menu-btn').forEach(b => b.classList.remove('open'));
}
function wireMenubar() {
  const logo = $('#mb-logo');
  logo.addEventListener('click', e => { e.stopPropagation(); mbOpen === 'logo' ? closeMenus() : openMenu('logo', logo); });
  document.querySelectorAll('.mb-menu-btn').forEach(b => {
    b.addEventListener('click', e => { e.stopPropagation(); mbOpen === b.dataset.menu ? closeMenus() : openMenu(b.dataset.menu, b); });
    b.addEventListener('mouseenter', () => { if (mbOpen && mbOpen !== b.dataset.menu) openMenu(b.dataset.menu, b); });
  });
  $('#mb-bell').addEventListener('click', e => { e.stopPropagation(); togglePanel('#notif-center'); });
  $('#mb-cc').addEventListener('click', e => { e.stopPropagation(); togglePanel('#control-center'); });
  $('#mb-spot').addEventListener('click', () => toggleSpotlight(true));
}

/* ----- Launchpad & Spotlight ----- */
function toggleLaunchpad(force) {
  const lp = $('#launchpad');
  const show = force !== undefined ? force : lp.hidden;
  lp.hidden = !show;
  if (show) { buildLaunchpad($('#lp-search').value); setTimeout(() => $('#lp-search').focus(), 30); }
}
function buildLaunchpad(q = '') {
  const grid = $('#lp-grid');
  grid.replaceChildren();
  const query = q.trim().toLowerCase();
  for (const id of Object.keys(APPS)) {
    if (query && !APPS[id].title.toLowerCase().includes(query)) continue;
    const b = el('button', { class: 'lp-item', onclick: () => { toggleLaunchpad(false); deskLaunch(id); } });
    b.innerHTML = iconHtml(id) + '<span>' + APPS[id].title + '</span>';
    grid.append(b);
  }
  if (!grid.children.length) grid.append(el('p', { class: 'muted' }, 'No apps match “' + q + '”'));
}
let spSel = 0, spItems = [];
function toggleSpotlight(force) {
  const sp = $('#spotlight');
  const show = force !== undefined ? force : sp.hidden;
  sp.hidden = !show;
  if (show) { $('#sp-input').value = ''; spItems = []; spSel = 0; renderSpotlight(''); setTimeout(() => $('#sp-input').focus(), 30); }
}
async function renderSpotlight(q) {
  const box = $('#sp-results');
  const query = q.trim().toLowerCase();
  const items = [];
  for (const id of Object.keys(APPS)) {
    if (!query || APPS[id].title.toLowerCase().includes(query))
      items.push({ icon: id, label: APPS[id].title, kind: 'App', run: () => deskLaunch(id) });
  }
  const actions = [
    { label: 'New Terminal', run: () => { deskLaunch('term'); newTerminal(); } },
    { label: 'Toggle Light/Dark Appearance', run: () => { deskSet.theme = deskSet.theme === 'light' ? 'dark' : 'light'; saveSet(); applySettings(); loadSettingsUI(); } },
    { label: 'Change Wallpaper', run: cycleWallpaper },
    { label: 'Sign Out', run: () => showLogin() },
  ];
  for (const a of actions) if (!query || a.label.toLowerCase().includes(query)) items.push({ icon: 'search', label: a.label, kind: 'Action', run: a.run });
  if (query.length >= 2) {
    try {
      const r = await api('/files?path=' + enc(curPath || '/'));
      for (const f of (r.entries || [])) {
        if (f.name.toLowerCase().includes(query)) items.push({
          icon: 'files', label: f.name, kind: f.is_dir ? 'Folder' : 'File',
          run: () => { deskLaunch('files'); loadDir(f.is_dir ? f.path : (f.path || '').replace(/\/[^/]*$/, '') || '/'); },
        });
      }
    } catch (_) {}
  }
  spItems = items.slice(0, 12);
  spSel = Math.min(spSel, Math.max(0, spItems.length - 1));
  box.replaceChildren();
  if (!spItems.length) { box.append(el('div', { class: 'sp-empty' }, 'No results for “' + q + '”')); return; }
  spItems.forEach((it, i) => {
    const b = el('button', { class: 'sp-item' + (i === spSel ? ' sel' : ''), onclick: () => { toggleSpotlight(false); it.run(); } });
    b.innerHTML = iconHtml(it.icon);
    b.append(el('span', {}, it.label), el('span', { class: 'sp-kind' }, it.kind));
    box.append(b);
  });
}
function wireSpotlight() {
  const input = $('#sp-input');
  input.addEventListener('input', () => { spSel = 0; renderSpotlight(input.value); });
  input.addEventListener('keydown', e => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      spSel = (spSel + (e.key === 'ArrowDown' ? 1 : -1) + spItems.length) % Math.max(1, spItems.length);
      renderSpotlight(input.value);
    } else if (e.key === 'Enter' && spItems[spSel]) {
      const it = spItems[spSel];
      toggleSpotlight(false);
      it.run();
    }
  });
  $('#lp-search').addEventListener('input', e => buildLaunchpad(e.target.value));
  $('#launchpad').addEventListener('click', e => { if (e.target.id === 'launchpad') toggleLaunchpad(false); });
  $('#spotlight').addEventListener('click', e => { if (e.target.id === 'spotlight') toggleSpotlight(false); });
}
function closeOverlays() {
  toggleLaunchpad(false); toggleSpotlight(false);
  const cc = $('#control-center'), nc = $('#notif-center');
  if (cc) cc.hidden = true;
  if (nc) nc.hidden = true;
  hideCtx(); closeMenus();
}
function togglePanel(sel) {
  const p = $(sel);
  const was = p.hidden;
  closeOverlays();
  p.hidden = !was;
  if (sel === '#notif-center') { deskUnread = 0; deskUpdateBadge(); }
}

/* ----- notifications & status ----- */
let deskNotifs = [], deskUnread = 0, lastSsh = null, lastStatus = null;
function deskUpdateBadge() {
  const b = $('#mb-bell-badge');
  if (!b) return;
  b.hidden = deskUnread === 0;
  b.textContent = deskUnread > 9 ? '9+' : String(deskUnread);
}
function deskNotify(msg, isErr) {
  if (!deskReady) return;
  deskNotifs.unshift({ msg: String(msg), err: !!isErr, t: Date.now() });
  if (deskNotifs.length > 50) deskNotifs.pop();
  deskUnread++;
  deskUpdateBadge();
  const list = $('#notif-list');
  if (list) {
    list.replaceChildren(...deskNotifs.map(n => {
      const d = el('div', { class: 'notif-item' + (n.err ? ' err' : '') }, n.msg);
      d.append(el('span', { class: 'n-time' }, new Date(n.t).toLocaleTimeString()));
      return d;
    }));
  }
  if (!deskSet.notif) return;
  const box = $('#toasts');
  if (!box) return;
  const t = el('div', { class: 'desk-toast' + (isErr ? ' err' : '') });
  t.innerHTML = iconHtml(isErr ? 'alerts' : 'bell').replace('<svg ', '<svg class="t-ico" ');
  const txt = el('div', {}, el('b', {}, isErr ? 'VPS Manager — error' : 'VPS Manager'));
  txt.append(document.createTextNode(String(msg)));
  t.append(txt);
  box.prepend(t);
  setTimeout(() => { t.style.opacity = '0'; t.style.transition = 'opacity .3s'; setTimeout(() => t.remove(), 320); }, 4600);
}
function deskOnStatus(s) {
  lastStatus = s;
  const set = (id, v) => { const e = $(id); if (e) e.textContent = v; };
  const bar = (id, v) => { const e = $(id); if (e) e.style.width = (v == null ? 0 : Math.max(0, Math.min(100, v))) + '%'; };
  const pct = v => v == null ? '–' : Math.round(v) + '%';
  set('#mb-cpu', 'CPU ' + pct(s.cpu_percent));
  set('#mb-mem', 'RAM ' + pct(s.mem_percent));
  set('#mb-net', '↓' + fmtBytes(s.net_rx_bps || 0) + ' ↑' + fmtBytes(s.net_tx_bps || 0));
  set('#w-cpu', pct(s.cpu_percent)); bar('#w-cpu-bar', s.cpu_percent);
  set('#w-mem', pct(s.mem_percent)); bar('#w-mem-bar', s.mem_percent);
  set('#w-disk', pct(s.disk_percent)); bar('#w-disk-bar', s.disk_percent);
  set('#w-net', '↓ ' + fmtBytes(s.net_rx_bps || 0) + '/s · ↑ ' + fmtBytes(s.net_tx_bps || 0) + '/s');
  const sshEl = $('#mb-ssh');
  if (sshEl) {
    sshEl.classList.toggle('on', !!s.ssh_connected);
    sshEl.classList.toggle('bad', !s.ssh_connected);
    set('#mb-ssh-txt', s.ssh_connected ? 'SSH' : 'SSH ✕');
  }
  set('#cc-ssh', s.ssh_connected ? 'Connected' : 'Not connected');
  if (lastSsh !== null && s.ssh_connected !== lastSsh && deskReady) {
    deskNotify(s.ssh_connected ? 'SSH connected to ' + serverName(curServer) : 'SSH connection lost to ' + serverName(curServer), !s.ssh_connected);
  }
  lastSsh = !!s.ssh_connected;
}
function tickClock() {
  const d = new Date();
  const mc = $('#mb-clock');
  if (mc) mc.textContent = d.toLocaleString(undefined, { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  const wt = $('#w-clock-time'), wd = $('#w-clock-date');
  if (wt) wt.textContent = d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  if (wd) wd.textContent = d.toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' });
}

/* ----- Settings / Network / About apps ----- */
function cycleWallpaper() {
  deskSet.wallpaper = (deskSet.wallpaper + 1) % 4;
  saveSet(); applySettings(); loadSettingsUI();
}
function applyTermFont() {
  for (const t of tabs) { try { t.term.options.fontSize = deskSet.termFont; } catch (_) {} }
  try { fitActive(); } catch (_) {}
}
function loadSettingsUI() {
  const light = deskSet.theme === 'light';
  for (const [id, on] of [['#cc-theme-dark', !light], ['#cc-theme-light', light], ['#set-theme-dark', !light], ['#set-theme-light', light]]) {
    const b = $(id); if (b) b.classList.toggle('on', on);
  }
  const pairs = [['#cc-dock-hide', '#set-dock-hide', deskSet.dockHide], ['#cc-dock-mag', '#set-dock-mag', deskSet.dockMag],
    ['#cc-widgets', '#set-widgets', deskSet.widgets], ['#cc-icons', '#set-icons', deskSet.icons], ['#set-notif', null, deskSet.notif]];
  for (const [a, b, v] of pairs) { const x = $(a); if (x) x.checked = !!v; if (b) { const y = $(b); if (y) y.checked = !!v; } }
  for (const id of ['#cc-bright', '#set-bright']) { const r = $(id); if (r) r.value = deskSet.bright; }
  const tf = $('#set-term-font'); if (tf) tf.value = String(deskSet.termFont);
  const rf = $('#set-refresh'); if (rf) rf.value = String(deskSet.refresh);
  const who = $('#whoami'), un = $('#set-user-name');
  if (who && un) un.textContent = (who.textContent || '').replace('Signed in as ', '') || 'Admin';
  document.querySelectorAll('.wp-thumb').forEach(b => b.classList.toggle('on', Number(b.dataset.wp) === (deskSet.wallpaper % 4)));
}
function wireDeskSettings() {
  const on = (sel, ev, fn) => { const n = $(sel); if (n) n.addEventListener(ev, fn); };
  const setPane = name => {
    document.querySelectorAll('.set-nav-btn').forEach(b => b.classList.toggle('on', b.dataset.pane === name));
    document.querySelectorAll('.set-pane').forEach(p => { p.hidden = p.dataset.paneView !== name; });
  };
  document.querySelectorAll('.set-nav-btn').forEach(b => b.addEventListener('click', () => setPane(b.dataset.pane)));
  document.querySelectorAll('[data-goto]').forEach(b => b.addEventListener('click', () => setPane(b.dataset.goto)));
  document.querySelectorAll('.wp-thumb').forEach(b => b.addEventListener('click', () => {
    deskSet.wallpaper = Number(b.dataset.wp);
    saveSet(); applySettings(); loadSettingsUI();
  }));
  const setTheme = t => () => { deskSet.theme = t; saveSet(); applySettings(); loadSettingsUI(); };
  on('#cc-theme-dark', 'click', setTheme('dark'));
  on('#cc-theme-light', 'click', setTheme('light'));
  on('#set-theme-dark', 'click', setTheme('dark'));
  on('#set-theme-light', 'click', setTheme('light'));
  on('#cc-wall', 'click', cycleWallpaper);
  on('#set-wall', 'click', cycleWallpaper);
  const bright = () => { deskSet.bright = Number(($('#cc-bright') || {}).value || deskSet.bright); saveSet(); applySettings(); loadSettingsUI(); };
  on('#cc-bright', 'input', bright);
  const bright2 = e => { deskSet.bright = Number(e.target.value); saveSet(); applySettings(); loadSettingsUI(); };
  on('#set-bright', 'input', bright2);
  const chk = (key, fn) => e => { deskSet[key] = e.target.checked; saveSet(); applySettings(); loadSettingsUI(); fn && fn(); };
  on('#cc-dock-hide', 'change', chk('dockHide')); on('#set-dock-hide', 'change', chk('dockHide'));
  on('#cc-dock-mag', 'change', chk('dockMag')); on('#set-dock-mag', 'change', chk('dockMag'));
  on('#cc-widgets', 'change', chk('widgets')); on('#set-widgets', 'change', chk('widgets'));
  on('#cc-icons', 'change', chk('icons')); on('#set-icons', 'change', chk('icons'));
  on('#set-notif', 'change', chk('notif'));
  on('#set-term-font', 'change', e => { deskSet.termFont = Number(e.target.value); saveSet(); applyTermFont(); });
  on('#set-refresh', 'change', e => { deskSet.refresh = Number(e.target.value); pollFastMs = deskSet.refresh; saveSet(); });
  on('#set-open-account', 'click', () => deskLaunch('account'));
  on('#set-open-alerts', 'click', () => deskLaunch('alerts'));
  on('#net-refresh', 'click', loadNetApp);
}
async function loadNetApp() {
  const body = $('#net-body'), ports = $('#net-ports');
  if (!body || !ports) return;
  body.replaceChildren(el('p', { class: 'muted small' }, 'Loading network data…'));
  ports.replaceChildren(el('tr', {}, el('td', { colspan: '4', class: 'muted' }, 'Loading…')));
  let s = lastStatus;
  if (!s) { try { s = await api('/status'); } catch (_) {} }
  const cards = [];
  const card = (k, v) => cards.push(el('div', { class: 'net-card' }, el('small', {}, k), el('b', {}, v == null || v === '' ? '–' : String(v))));
  if (s) {
    card('Hostname', s.hostname);
    card('Download', '↓ ' + fmtBytes(s.net_rx_bps || 0) + '/s');
    card('Upload', '↑ ' + fmtBytes(s.net_tx_bps || 0) + '/s');
    card('Uptime', fmtDur(s.uptime_secs));
    card('Load average', s.load);
    card('SSH', s.ssh_connected ? 'Connected' : 'Not connected');
  }
  body.replaceChildren(cards.length ? el('div', { class: 'net-cards' }, ...cards) : el('p', { class: 'muted small' }, 'No status data yet — select a server and press Refresh.'));
  ports.replaceChildren();
  try {
    const r = await api('/gui/services?server=' + curServer);
    if (!r.services.length) ports.append(el('tr', {}, el('td', { colspan: '4', class: 'muted' }, 'No listening apps detected on this server.')));
    for (const a of r.services) {
      const open = el('button', { class: 'btn sm', onclick: () => { deskLaunch('browser'); bwOpenApp(a, open); } }, 'Open ↗');
      ports.append(el('tr', {},
        el('td', {}, el('span', { class: 'tag ' + (a.kind === 'caddy' ? 'ok' : a.kind === 'docker' ? '' : 'muted') }, BW_KIND[a.kind] || a.kind)),
        el('td', { class: 'wrap' }, el('b', {}, a.label), el('div', { class: 'muted small' }, a.detail)),
        el('td', {}, a.domain ? ('https://' + a.domain) : (a.vps_host + ':' + a.vps_port)),
        el('td', {}, open)));
    }
  } catch (e) {
    ports.append(el('tr', {}, el('td', { colspan: '4', class: 'muted' }, 'Could not list ports: ' + e.message)));
  }
}
function loadAboutApp() {
  const body = $('#about-body');
  if (!body) return;
  const s = lastStatus || {};
  const dash = v => (v == null || v === '' ? '—' : String(v));
  /* Left: machine icon + name, like About This Mac. */
  const left = el('div', {});
  const ico = el('div', { class: 'about-ico' });
  ico.innerHTML = iconHtml('about');
  left.append(ico,
    el('div', { class: 'about-name' }, s.hostname || 'This Mac'),
    el('p', { class: 'about-sub' }, [s.os, serverName(curServer)].filter(Boolean).join(' · ') || 'KINVPS server'));
  /* Right: spec sheet. */
  const specs = el('dl', { class: 'about-specs' });
  const row = (k, v) => specs.append(el('dt', {}, k), el('dd', {}, dash(v)));
  row('Chip', s.arch);
  row('Memory', s.mem_total_kb ? (fmtBytes(s.mem_used_kb * 1024) + ' used of ' + fmtBytes(s.mem_total_kb * 1024)) : null);
  row('Startup disk', s.disk_total_kb ? ('/ · ' + fmtBytes(s.disk_total_kb * 1024)) : null);
  row('Operating system', s.os);
  row('Kernel', s.kernel);
  row('Hostname', s.hostname);
  row('Uptime', fmtDur(s.uptime_secs));
  row('Load average', s.load);
  row('Swap', s.swap_total_kb ? (fmtBytes((s.swap_used_kb || 0) * 1024) + ' used of ' + fmtBytes(s.swap_total_kb * 1024)) : null);
  row('SSH', s.ssh_connected ? 'Connected' : 'Not connected');
  row('Servers', servers.length + ' configured');
  /* Storage card with the segmented bar (used vs free, from real df data). */
  const storage = el('div', { class: 'storage-card' });
  const totalKB = s.disk_total_kb || 0, usedKB = s.disk_used_kb || 0;
  const pctv = s.disk_percent == null ? 0 : Math.max(0, Math.min(100, s.disk_percent));
  const freeKB = Math.max(0, totalKB - usedKB);
  const shHead = el('div', { class: 'storage-head' });
  shHead.innerHTML = iconHtml('about');
  const shText = el('div', { class: 'sh-text' },
    el('b', {}, 'Startup disk'),
    el('small', {}, '/ on ' + (s.hostname || 'this server')));
  shHead.append(shText, el('span', { class: 'storage-pct' }, pct1(s.disk_percent)));
  const bar = el('div', { class: 'storage-bar' }, el('i', { style: 'width:' + pctv.toFixed(1) + '%' }));
  const legend = el('div', { class: 'storage-legend' },
    el('span', { class: 'lg' }, el('span', { class: 'dot' }), 'Used ' + fmtBytes(usedKB * 1024)),
    el('span', { class: 'lg' }, el('span', { class: 'dot free' }), 'Free ' + fmtBytes(freeKB * 1024)),
    el('span', { class: 'lg' }, 'Total ' + fmtBytes(totalKB * 1024)));
  storage.append(shHead, bar, legend);
  if (!totalKB) storage.append(el('p', { class: 'muted small', style: 'margin:8px 0 0' }, 'No disk data yet — it appears once the server reports status.'));
  const mac = el('div', { class: 'about-mac' }, left, specs, storage);
  body.replaceChildren(mac);
}
function pct1(v) { return v == null ? '–' : Math.round(v) + '%'; }

/* ----- desktop init & global wiring ----- */
function wireDeskGlobal() {
  let dockHover = false;
  const dockEl = $('#dock');
  if (dockEl) {
    dockEl.addEventListener('mouseenter', () => { dockHover = true; $('#app-view').classList.add('show-dock'); });
    dockEl.addEventListener('mouseleave', () => { dockHover = false; $('#app-view').classList.remove('show-dock'); });
  }
  document.addEventListener('pointermove', e => {
    if (!deskSet.dockHide) return;
    if (e.clientY >= innerHeight - 10) $('#app-view').classList.add('show-dock');
    else if (!dockHover) $('#app-view').classList.remove('show-dock');
  });
  document.addEventListener('pointerdown', e => {
    if (e.target.closest('#ctx-menu')) return;
    if (!e.target.closest('#ctx-menu')) hideCtx();
    if (e.target.closest('#menubar') || e.target.closest('#mb-dropdown')) return;
    closeMenus();
    if (!e.target.closest('#control-center') && !e.target.closest('#notif-center') && !e.target.closest('#launchpad') && !e.target.closest('#spotlight')) {
      const cc = $('#control-center'), nc = $('#notif-center');
      if (cc) cc.hidden = true;
      if (nc) nc.hidden = true;
    }
  });
  document.addEventListener('keydown', e => {
    if (!loggedIn) return;
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); toggleSpotlight(); return; }
    if (e.key === 'F4') { e.preventDefault(); toggleLaunchpad(); return; }
    if (e.key === 'Escape') { closeOverlays(); return; }
    if (e.altKey && e.key === 'Tab') {
      e.preventDefault();
      const wins = [...deskWindows.values()].filter(w => !w.minimized);
      if (wins.length) {
        wins.sort((a, b) => (b.el.style.zIndex || 0) - (a.el.style.zIndex || 0));
        const next = wins[e.shiftKey ? wins.length - 1 : 1] || wins[0];
        focusWin(next);
      }
    }
  });
  const area = $('#desktop-area');
  area.addEventListener('click', e => {
    if (!e.target.closest('.desk-icon') && !e.target.closest('.window'))
      area.querySelectorAll('.desk-icon.selected').forEach(x => x.classList.remove('selected'));
  });
  area.addEventListener('contextmenu', e => {
    if (e.target.closest('.window')) return;
    e.preventDefault();
    showCtx(e.clientX, e.clientY, [
      { label: 'Open Launchpad', action: () => toggleLaunchpad(true) },
      { label: 'Spotlight', shortcut: 'Ctrl+K', action: () => toggleSpotlight(true) },
      { sep: true },
      { label: 'Change Wallpaper', action: cycleWallpaper },
      { label: deskSet.theme === 'light' ? 'Use Dark Appearance' : 'Use Light Appearance', action: () => { deskSet.theme = deskSet.theme === 'light' ? 'dark' : 'light'; saveSet(); applySettings(); loadSettingsUI(); } },
      { sep: true },
      { label: 'Desktop Settings', action: () => deskLaunch('settings') },
    ]);
  });
  window.addEventListener('resize', () => { for (const w of deskWindows.values()) if (!w.maximized) winClamp(w); });
}
function deskInit() {
  if (deskReady) return;
  deskReady = true;
  const av = $('#app-view');
  av.classList.add('desk');
  const desk = $('#desk');
  desk.hidden = false;
  const ct = $('#toast');
  if (ct) ct.style.display = 'none';
  const right = $('.mb-right'), sshEl = $('#mb-ssh');
  if (right && sshEl) {
    right.insertBefore($('#srv-select'), sshEl);
    right.insertBefore($('#conn-pill'), sshEl);
  }
  const pool = $('#app-pool'), content = $('.content');
  if (pool && content) for (const s of [...content.querySelectorAll(':scope > section.view')]) pool.appendChild(s);
  buildDock();
  buildDesktopIcons();
  wireMenubar();
  wireSpotlight();
  wireDeskSettings();
  wireDeskGlobal();
  applySettings();
  loadSettingsUI();
  tickClock();
  setInterval(tickClock, 10000);
  deskLaunch('dash');
}

/* ----- Tailscale app ----- */
let tsTimer = null;
function tsBusy(btn, busy, label) {
  document.querySelectorAll('#ts-actions .btn, #ts-key-btn').forEach(b => { b.disabled = busy; });
  if (btn) btn.textContent = busy ? 'Working…' : label;
}
async function tsAct(kind, btn) {
  const label = btn.textContent;
  if (kind === 'down' && !confirm('Disconnect Tailscale on this server?')) return;
  if (kind !== 'down' && !confirm(kind === 'install' ? 'Install Tailscale on this computer via the official installer?' : 'Update Tailscale on this computer?')) return;
  tsBusy(btn, true);
  try {
    const r = await send('/ts/' + kind, { id: curServer });
    toast(kind === 'down' ? 'Tailscale disconnected' : 'Done' + (r.version ? ' — v' + r.version : ''));
  } catch (e) { toast(e.message, true); }
  tsBusy(btn, false, label);
  loadTsApp();
}
async function tsLogin(btn) {
  const label = btn.textContent;
  tsBusy(btn, true);
  try {
    const r = await send('/ts/login', { id: curServer });
    if (r.auth_url) {
      deskLaunch('browser');
      bwGo(r.auth_url);
      toast('Sign in to Tailscale in the Browser tab — this page will update when you finish');
    } else toast(r.error || 'Tailscale did not return a login link', true);
  } catch (e) { toast(e.message, true); }
  tsBusy(btn, false, label);
  loadTsApp();
}
function renderTs(s) {
  const ico = $('#ts-ico');
  if (ico && !ico.innerHTML) ico.innerHTML = iconHtml('tailscale');
  const title = $('#ts-state-title'), sub = $('#ts-state-sub'), badge = $('#ts-badge'), specs = $('#ts-specs'), actions = $('#ts-actions'), note = $('#ts-note'), peers = $('#ts-peers');
  const dash = v => (v == null || v === '' ? '—' : String(v));
  specs.replaceChildren();
  const row = (k, v) => specs.append(el('dt', {}, k), el('dd', {}, dash(v)));
  row('Version', s.version);
  row('IPv4 (tailnet)', s.ipv4);
  row('IPv6 (tailnet)', s.ipv6);
  row('Computer', s.computer);
  actions.replaceChildren();
  const mkBtn = (label, cls, fn) => el('button', { class: 'btn ' + cls, onclick: e => fn(e.currentTarget) }, label);
  let badgeTxt = '—', badgeCls = 'tag muted';
  if (!s.installed) {
    title.textContent = 'Tailscale';
    sub.textContent = 'Not installed on this computer yet.';
    badgeTxt = 'Not installed';
    actions.append(mkBtn('Install Tailscale', 'primary', b => tsAct('install', b)));
    note.textContent = 'Installs the official Tailscale package on this computer (the machine running KINVPS). Once signed in, tailnet-only servers can be added under Servers using their 100.x address.';
  } else if (s.connected) {
    title.textContent = 'Connected';
    sub.textContent = 'On your tailnet as ' + (s.ipv4 || '') + ' · this computer';
    badgeTxt = 'Connected'; badgeCls = 'tag ok';
    actions.append(
      mkBtn('Update Tailscale', '', b => tsAct('update', b)),
      mkBtn('Disconnect…', 'danger-ghost', b => tsAct('down', b)));
    note.textContent = 'Reachable at ' + (s.ipv4 || '') + ' from your tailnet devices. If this server has no public address, add it under Servers using that 100.x address.';
  } else if (s.needs_login) {
    title.textContent = s.signing_in ? 'Waiting for sign-in…' : 'Not signed in';
    sub.textContent = s.signing_in
      ? 'Approve the login in the Browser tab — this page updates by itself.'
      : 'Sign in with your Tailscale account in the built-in browser.';
    badgeTxt = s.signing_in ? 'Sign-in pending' : 'Not signed in'; badgeCls = 'tag warn';
    actions.append(mkBtn(s.signing_in ? 'Open sign-in page again' : 'Sign in with Tailscale', 'primary', b => tsLogin(b)));
    note.textContent = 'The login page opens inside KINVPS (Browser app), never in an external browser.';
  } else {
    title.textContent = 'Installed — not connected';
    sub.textContent = 'Tailscale ' + (s.version || '') + ' is installed but not signed in.';
    badgeTxt = 'Disconnected'; badgeCls = 'tag warn';
    actions.append(mkBtn('Sign in with Tailscale', 'primary', b => tsLogin(b)));
    note.textContent = '';
  }
  badge.textContent = badgeTxt;
  badge.className = badgeCls;
  const ak = $('#ts-authkey');
  if (ak) ak.style.display = s.installed ? '' : 'none';
  peers.replaceChildren();
  if (!s.peers || !s.peers.length) {
    peers.append(el('tr', {}, el('td', { colspan: '5', class: 'muted' }, s.connected ? 'No devices reported yet.' : 'Connect to see your tailnet devices.')));
  } else {
    for (const p of s.peers) {
      peers.append(el('tr', {},
        el('td', {}, p.ip),
        el('td', { class: 'wrap' }, p.host),
        el('td', {}, p.user),
        el('td', {}, p.os),
        el('td', {}, p.active ? el('span', { class: 'tag ok' }, 'Active') : '—')));
    }
  }
}
async function loadTsApp() {
  clearInterval(tsTimer);
  const keyBtn = $('#ts-key-btn');
  if (keyBtn && !keyBtn.dataset.bound) {
    keyBtn.dataset.bound = '1';
    keyBtn.addEventListener('click', async () => {
      const key = $('#ts-key').value.trim();
      if (!key) { toast('Paste an auth key first', true); return; }
      keyBtn.disabled = true;
      try {
        const r = await send('/ts/login', { id: curServer, authkey: key });
        $('#ts-key').value = '';
        toast(r.ok ? 'Auth key applied' : ('Failed: ' + (r.output || '')));
      } catch (e) { toast(e.message, true); }
      keyBtn.disabled = false;
      loadTsApp();
    });
  }
  let s;
  try { s = await api('/ts/status'); }
  catch (e) {
    const ico = $('#ts-ico');
    if (ico && !ico.innerHTML) ico.innerHTML = iconHtml('tailscale');
    $('#ts-state-title').textContent = 'Tailscale';
    $('#ts-state-sub').textContent = 'Could not check: ' + e.message;
    const b = $('#ts-badge'); b.textContent = 'Error'; b.className = 'tag bad';
    $('#ts-specs').replaceChildren();
    $('#ts-actions').replaceChildren(el('button', { class: 'btn', onclick: () => loadTsApp() }, 'Retry'));
    $('#ts-note').textContent = '';
    $('#ts-peers').replaceChildren(el('tr', {}, el('td', { colspan: '5', class: 'muted' }, '—')));
    return;
  }
  renderTs(s);
  if (!s.connected) {
    tsTimer = setInterval(async () => {
      try {
        const t = await api('/ts/status');
        renderTs(t);
        if (t.connected) { clearInterval(tsTimer); toast('Tailscale connected on this computer'); }
      } catch (_) {}
    }, 5000);
  }
}

/* ---------- boot ---------- */
(async () => {
  try { const m = await api('/me'); showApp(m.username); }
  catch (_) {
    try { const s = await api('/setup'); if (s.needed) { showSetup(); return; } } catch (_) {}
    showLogin();
  }
})();
})();
