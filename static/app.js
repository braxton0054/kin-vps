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
  closeAllTerminals(); bwHide();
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
  loadServers(); switchView('dash'); poll();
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
const titles = { dash: 'Dashboard', overview: 'Overview', servers: 'Servers', files: 'File manager', term: 'Terminal', audit: 'Activity log', svc: 'Services', proc: 'Processes', docker: 'Docker', logs: 'Logs', cmds: 'Saved commands', alerts: 'Alerts', browser: 'Browser', account: 'Account' };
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
  account: 'Change your panel password.'
};
function switchView(v) {
  const leaving = view;
  view = v;
  if (leaving === 'browser' && v !== 'browser') bwHide();
  document.querySelectorAll('.nav').forEach(b => b.classList.toggle('active', b.dataset.view === v));
  for (const k of Object.keys(titles)) $('#view-' + k).hidden = k !== v;
  $('#view-title').textContent = titles[v];
  $('#view-sub').textContent = subs[v] || '';
  $('#sidebar').classList.remove('open');
  if (v === 'files' && curPath === null) loadDir(null);
  if (v === 'term') { if (!tabs.length) newTerminal(); else fitActive(); }
  if (v ==='audit') loadAudit(true);
  if (v === 'svc') loadServices();
  if (v === 'proc') loadProcs();
  if (v === 'docker') loadDocker();
  if (v === 'logs') loadLogs(false);
  if (v === 'cmds') loadCmds();
  if (v === 'alerts') loadAlerts();
  if (v === 'overview') loadOverview();
  if (v === 'servers') loadServerList();
  if (v === 'browser') bwEnter();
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
function onServerChanged() { resetForServer(); switchView(view); toast('Now using: ' + serverName(curServer)); }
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
    else acts.append(el('button', { class: 'btn sm', onclick: () => download(f.path) }, 'Download'));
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
  const term = new Terminal({ cursorBlink: true, fontSize: 14, fontFamily: 'ui-monospace,Menlo,Consolas,monospace', theme: { background: '#1a0a0a', cursor: '#ff5252' } });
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
function bwGo(raw) {
  const url = bwNormalize(typeof raw === 'string' ? raw : bwAddr.value);
  if (!url) return;
  bwShowPage(url);
  bwSetLoading(true);
  if (bwDesktop) {
    const m = bwStageRect('show', url);
    if (m) bwSend(m); else bwSend({ t: 'nav', url });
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
      const open = el('button', { class: 'btn sm primary', onclick: () => bwOpenApp(a, open) }, 'Open ↗');
      list.append(el('div', { class: 'bw-app' },
        el('span', { class: 'tag ' + (a.kind === 'caddy' ? 'ok' : a.kind === 'docker' ? '' : 'muted') }, BW_KIND[a.kind] || a.kind),
        el('div', { class: 'bw-app-text' },
          el('b', {}, a.label),
          el('small', { class: 'muted' }, a.domain ? ('https://' + a.domain + ' · ' + a.detail) : a.detail)),
        open));
    }
  } catch (e) {
    list.replaceChildren(el('p', { class: 'muted small' }, 'Could not detect apps: ' + e.message));
  }
}
function bwOpenApp(item, btn) {
  const restore = () => { btn.disabled = false; btn.textContent = 'Open ↗'; };
  if (item.domain) { bwGo('https://' + item.domain); return; }
  btn.disabled = true; btn.textContent = 'Opening…';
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
      if (!bwUrl) bwGo(BW_HOME);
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
$('#bw-newtab').addEventListener('click', () => { if (bwUrl) window.open(bwUrl, '_blank', 'noopener'); });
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

/* ---------- boot ---------- */
(async () => {
  try { const m = await api('/me'); showApp(m.username); }
  catch (_) {
    try { const s = await api('/setup'); if (s.needed) { showSetup(); return; } } catch (_) {}
    showLogin();
  }
})();
})();
