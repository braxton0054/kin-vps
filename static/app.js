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
const titles = { dash: 'Dashboard', files: 'File manager', term: 'Terminal',audit: 'Activity log' };
function switchView(v) {
  view = v;
  document.querySelectorAll('.nav').forEach(b => b.classList.toggle('active', b.dataset.view === v));
  for (const k of Object.keys(titles)) $('#view-' + k).hidden = k !== v;
  $('#view-title').textContent = titles[v];
  $('#sidebar').classList.remove('open');
  if (v === 'files' && curPath === null) loadDir(null);
  if (v === 'term') { if (!tabs.length) newTerminal(); else fitActive(); }
  if (v ==='audit') loadAudit(true);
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
