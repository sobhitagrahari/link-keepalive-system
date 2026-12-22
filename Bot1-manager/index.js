const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const CHECK_INTERVAL_MS = 60_000;
const TIMEOUT_MS = 15_000;
const MAX_SITES = 50;
const GH_OWNER = process.env.GITHUB_OWNER;
const GH_REPO = process.env.GITHUB_REPO;
const GH_PATH = process.env.GITHUB_FILE_PATH || 'urls.json';
const GH_TOKEN = process.env.GITHUB_TOKEN;

const sites = new Map(); // Each saved entry has its own ID, including duplicate URLs.
const logs = [];
let running = false;
let timer = null;
let githubSha = null;
let saveQueue = Promise.resolve();

function log(message) {
  logs.unshift(`${new Date().toISOString()} ${message}`);
  logs.splice(50);
  console.log(message);
}
function validPublicUrl(value) {
  try {
    const u = new URL(value);
    if (!['http:', 'https:'].includes(u.protocol)) return false;
    const h = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (h === 'localhost' || h.endsWith('.local') || h.endsWith('.internal')) return false;
    if (h === '::1' || h === '::' || h.startsWith('fc') || h.startsWith('fd') || h.startsWith('fe80:')) return false;
    if (/^(127\.|10\.|0\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(h)) return false;
    return true;
  } catch { return false; }
}
function snapshot() {
  return { running, intervalSeconds: CHECK_INTERVAL_MS / 1000, sites: [...sites.values()], logs };
}
function githubConfigured() { return Boolean(GH_OWNER && GH_REPO && GH_TOKEN); }
async function githubRequest(method, body) {
  const url = `https://api.github.com/repos/${encodeURIComponent(GH_OWNER)}/${encodeURIComponent(GH_REPO)}/contents/${GH_PATH.split('/').map(encodeURIComponent).join('/')}`;
  const response = await fetch(url, {
    method,
    headers: {
      'Authorization': `Bearer ${GH_TOKEN}`,
      'Accept': 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'Website-Uptime-Monitor'
    },
    ...(body ? { body: JSON.stringify(body) } : {})
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`GitHub API ${response.status}: ${data.message || 'request failed'}`);
  return data;
}
async function loadSavedSites() {
  if (!githubConfigured()) throw new Error('GitHub storage environment variables are missing.');
  const data = await githubRequest('GET');
  githubSha = data.sha;
  const decoded = Buffer.from(data.content || '', 'base64').toString('utf8');
  const parsed = JSON.parse(decoded || '{"urls":[]}');
  const entries = Array.isArray(parsed.urls) ? parsed.urls : [];
  sites.clear();
  for (const item of entries.slice(0, MAX_SITES)) {
    const url = typeof item === 'string' ? item : item.url;
    const name = typeof item === 'string' ? '' : (item.name || '');
    if (!validPublicUrl(url)) continue;
    const id = typeof item === 'string' ? crypto.randomUUID() : (item.id || crypto.randomUUID());
    sites.set(id, makeSite(id, url, name));
  }
  log(`Loaded ${sites.size} saved monitor(s) from GitHub.`);
}
function makeSite(id, url, name = '') {
  return { id, name, url, checks: 0, up: 0, down: 0, lastStatus: 'Saved — not running', lastCheckedAt: null, lastResponseMs: null, httpStatus: null };
}
async function persistSites() {
  if (!githubConfigured()) throw new Error('GitHub storage is not configured.');
  const content = Buffer.from(JSON.stringify({ urls: [...sites.values()].map(s => ({ id: s.id, name: s.name, url: s.url })) }, null, 2)).toString('base64');
  const body = { message: 'Update saved uptime monitor URLs', content, ...(githubSha ? { sha: githubSha } : {}) };
  const result = await githubRequest('PUT', body);
  githubSha = result.content && result.content.sha ? result.content.sha : githubSha;
}
function queueSave() {
  saveQueue = saveQueue.then(persistSites);
  return saveQueue;
}
async function checkSite(site) {
  const started = Date.now();
  try {
    const response = await fetch(site.url, { method: 'GET', redirect: 'follow', signal: AbortSignal.timeout(TIMEOUT_MS), headers: { 'user-agent': 'Personal-Uptime-Monitor/1.0' } });
    const elapsed = Date.now() - started;
    site.checks++; site.lastCheckedAt = new Date().toISOString(); site.lastResponseMs = elapsed; site.httpStatus = response.status;
    if (response.ok) { site.up++; site.lastStatus = `UP — HTTP ${response.status}`; log(`UP ${site.url} — HTTP ${response.status}, ${elapsed} ms`); }
    else { site.down++; site.lastStatus = `DOWN — HTTP ${response.status}`; log(`DOWN ${site.url} — HTTP ${response.status}, ${elapsed} ms`); }
    if (response.body) await response.body.cancel().catch(() => {});
  } catch (error) {
    site.checks++; site.down++; site.lastCheckedAt = new Date().toISOString(); site.lastResponseMs = Date.now() - started; site.httpStatus = null;
    site.lastStatus = `DOWN — ${error.name === 'TimeoutError' ? 'timeout' : 'request failed'}`;
    log(`DOWN ${site.url} — ${site.lastStatus}`);
  }
}
async function checkAll() { if (running) await Promise.all([...sites.values()].map(checkSite)); }
function start() {
  stop();
  if (!sites.size) return;
  running = true;
  for (const site of sites.values()) site.lastStatus = 'Waiting for first check';
  log(`Monitoring started for ${sites.size} saved website entry/entries; interval ${CHECK_INTERVAL_MS / 1000}s`);
  checkAll();
  timer = setInterval(checkAll, CHECK_INTERVAL_MS);
}
function stop() {
  running = false;
  if (timer) clearInterval(timer);
  timer = null;
  for (const site of sites.values()) if (!site.lastCheckedAt) site.lastStatus = 'Saved — not running';
}
function sendJson(res, status, data) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(data));
}
function readJson(req) {
  return new Promise(resolve => { let body = ''; req.on('data', c => { body += c; if (body.length > 10000) req.destroy(); }); req.on('end', () => { try { resolve(JSON.parse(body || '{}')); } catch { resolve({}); } }); req.on('error', () => resolve({})); });
}

http.createServer(async (req, res) => {
  const pathname = new URL(req.url, 'http://localhost').pathname;
  try {
    if (req.method === 'GET' && pathname === '/healthz') { res.writeHead(200); return res.end('ok'); }
    if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(fs.readFileSync(path.join(__dirname, 'public', 'index.html')));
    }
    if (req.method === 'GET' && pathname === '/api/status') return sendJson(res, 200, snapshot());
    if (req.method === 'POST' && pathname === '/api/sites') {
      const body = await readJson(req);
      const entries = Array.isArray(body.urls) ? body.urls : [{ url: body.url, name: body.name }];
      const cleaned = entries.map(item => typeof item === 'string'
        ? { url: item.trim(), name: '' }
        : { url: String(item.url || '').trim(), name: String(item.name || '').trim().slice(0, 80) }
      ).filter(item => item.url);
      if (!cleaned.length) return sendJson(res, 400, { error: 'Enter at least one website URL.' });
      if (sites.size + cleaned.length > MAX_SITES) return sendJson(res, 400, { error: `Maximum ${MAX_SITES} saved entries allowed.` });
      const invalid = cleaned.find(item => !validPublicUrl(item.url));
      if (invalid) return sendJson(res, 400, { error: `Invalid or non-public URL: ${invalid.url}` });
      for (const item of cleaned) { const id = crypto.randomUUID(); sites.set(id, makeSite(id, item.url, item.name)); }
      await queueSave();
      log(`Saved ${cleaned.length} new monitor entry/entries to GitHub.`);
      return sendJson(res, 200, { ok: true, state: snapshot() });
    }
    if (req.method === 'PATCH' && pathname.startsWith('/api/sites/')) {
      const id = decodeURIComponent(pathname.slice('/api/sites/'.length));
      const site = sites.get(id);
      if (!site) return sendJson(res, 404, { error: 'Saved URL not found.' });
      const body = await readJson(req);
      site.name = String(body.name || '').trim().slice(0, 80);
      await queueSave();
      log(`Updated name for ${site.url}.`);
      return sendJson(res, 200, { ok: true, state: snapshot() });
    }
    if (req.method === 'DELETE' && pathname.startsWith('/api/sites/')) {
      const id = decodeURIComponent(pathname.slice('/api/sites/'.length));
      if (!sites.has(id)) return sendJson(res, 404, { error: 'Saved URL not found.' });
      sites.delete(id); await queueSave();
      log(`Deleted saved monitor ${id}.`);
      return sendJson(res, 200, { ok: true, state: snapshot() });
    }
    if (req.method === 'POST' && pathname === '/api/start') { start(); return sendJson(res, 200, { ok: true, state: snapshot() }); }
    if (req.method === 'POST' && pathname === '/api/stop') { stop(); log('Monitoring stopped. Saved URLs were kept.'); return sendJson(res, 200, { ok: true, state: snapshot() }); }
    return sendJson(res, 404, { error: 'Not found' });
  } catch (error) {
    log(`ERROR ${error.message}`);
    return sendJson(res, 500, { error: error.message });
  }
}).listen(PORT, async () => {
  log(`Uptime monitor listening on port ${PORT}`);
  try { await loadSavedSites(); } catch (error) { log(`Could not load GitHub URLs: ${error.message}`); }
});
