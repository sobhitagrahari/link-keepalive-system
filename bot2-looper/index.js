require('dotenv').config();
const express = require('express');
const axios = require('axios');

const app = express();
app.use(express.json());

const GH_TOKEN = process.env.GITHUB_TOKEN;
const GH_OWNER = process.env.GITHUB_OWNER;
const GH_REPO = process.env.GITHUB_REPO;
const GH_BRANCH = process.env.GITHUB_BRANCH || 'main';
const LINKS_FILE_PATH = process.env.LINKS_FILE_PATH || 'data/links.json';
const COUNTS_FILE_PATH = process.env.COUNTS_FILE_PATH || 'data/click-counts.json';
const INTERVAL_MS = Number(process.env.LOOP_INTERVAL_MS || 10 * 60 * 1000);

// 30-40 seconds gap between link clicks
const Mconst http = require('http');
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
IN_GAP_MS = Number(process.env.MIN_GAP_MS || 30 * 1000);
const MAX_GAP_MS = Number(process.env.MAX_GAP_MS || 40 * 1000);

let autoLoopEnabled = true;
let isCycleRunning = false;
let timerId = null;
let lastReport = null;
let liveProgress = {
  currentIndex: 0,
  totalLinks: 0,
  currentUrl: null,
  gapRemainingSec: 0,
  statusText: 'Idle'
};

let clickCountsMap = {};
let countsFileSha = null;

const ghApi = axios.create({
  baseURL: 'https://api.github.com',
  headers: {
    Authorization: `Bearer ${GH_TOKEN}`,
    Accept: 'application/vnd.github+json'
  }
});

function normalizeUrl(url) {
  return String(url || '').trim();
}

function getRandomGapMs() {
  const min = Math.max(1000, MIN_GAP_MS);
  const max = Math.max(min, MAX_GAP_MS);
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

async function sleepWithCountdown(totalMs) {
  const endTime = Date.now() + totalMs;
  while (Date.now() < endTime) {
    const remMs = Math.max(0, endTime - Date.now());
    liveProgress.gapRemainingSec = Math.ceil(remMs / 1000);
    liveProgress.statusText = `Waiting ${liveProgress.gapRemainingSec}s before next link...`;
    await new Promise((resolve) => setTimeout(resolve, Math.min(1000, remMs)));
  }
  liveProgress.gapRemainingSec = 0;
}

async function readJsonFromGitHub(filePath, fallbackValue) {
  try {
    const res = await ghApi.get(
      `/repos/${GH_OWNER}/${GH_REPO}/contents/${filePath}?ref=${GH_BRANCH}`
    );
    const decoded = Buffer.from(res.data.content, 'base64').toString('utf8');
    return {
      data: JSON.parse(decoded),
      sha: res.data.sha
    };
  } catch (err) {
    if (err.response && err.response.status === 404) {
      return { data: fallbackValue, sha: null };
    }
    throw err;
  }
}

async function writeJsonToGitHub(filePath, data, sha, message) {
  const encoded = Buffer.from(JSON.stringify(data, null, 2)).toString('utf8');
  const payload = {
    message,
    content: encoded,
    branch: GH_BRANCH
  };
  if (sha) payload.sha = sha;

  const res = await ghApi.put(`/repos/${GH_OWNER}/${GH_REPO}/contents/${filePath}`, payload);
  return res.data?.content?.sha || sha;
}

async function loadLinksFromJson() {
  const { data } = await readJsonFromGitHub(LINKS_FILE_PATH, []);
  if (!Array.isArray(data)) return [];
  return data.filter((item) => item && typeof item.url === 'string' && item.url.trim());
}

async function loadCountsFromGitHub() {
  try {
    const { data, sha } = await readJsonFromGitHub(COUNTS_FILE_PATH, {});
    clickCountsMap = data && typeof data === 'object' ? data : {};
    countsFileSha = sha;
  } catch (err) {
    console.error('Error loading click counts:', err.message);
  }
}

async function saveCountsToGitHub(reason = 'Update click counts') {
  if (!GH_TOKEN || !GH_OWNER || !GH_REPO) return;
  try {
    const latest = await readJsonFromGitHub(COUNTS_FILE_PATH, clickCountsMap);
    countsFileSha = latest.sha;
    countsFileSha = await writeJsonToGitHub(
      COUNTS_FILE_PATH,
      clickCountsMap,
      countsFileSha,
      reason
    );
  } catch (err) {
    console.error('Error saving click counts to GitHub:', err.message);
  }
}

function getLinkCount(url) {
  const key = normalizeUrl(url);
  const entry = clickCountsMap[key];
  return entry && typeof entry.count === 'number' ? entry.count : 0;
}

function incrementLinkCount(item, statusCode, ok) {
  const key = normalizeUrl(item.url);
  const prev = clickCountsMap[key] || {
    url: key,
    title: item.title || 'Untitled Link',
    count: 0,
    successCount: 0,
    failCount: 0,
    lastClickedAt: null,
    lastStatus: null
  };

  const nextCount = prev.count + 1;
  clickCountsMap[key] = {
    url: key,
    title: item.title || prev.title || 'Untitled Link',
    count: nextCount,
    successCount: prev.successCount + (ok ? 1 : 0),
    failCount: prev.failCount + (ok ? 0 : 1),
    lastClickedAt: new Date().toISOString(),
    lastStatus: statusCode
  };

  return nextCount;
}

function extractTitleFromHtml(html) {
  if (typeof html !== 'string') return '';
  const match = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  return match ? match[1].replace(/\s+/g, ' ').trim() : '';
}

function formatBodyPreview(data) {
  if (data === null || data === undefined) return '';
  if (typeof data === 'object') {
    return JSON.stringify(data, null, 2).slice(0, 8000);
  }
  return String(data).slice(0, 8000);
}

async function clickAndInspectUrl(item, shouldCount = true) {
  const cleanUrl = normalizeUrl(item.url);
  const started = Date.now();

  try {
    const res = await axios.get(cleanUrl, {
      timeout: 20000,
      maxRedirects: 5,
      validateStatus: () => true,
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; LinkClickLooper/2.1)',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,application/json,*/*;q=0.8'
      }
    });

    const elapsedMs = Date.now() - started;
    const finalUrl =
      res.request && res.request.res && res.request.res.responseUrl
        ? res.request.res.responseUrl
        : cleanUrl;

    const contentType = res.headers['content-type'] || 'unknown';
    const htmlTitle = extractTitleFromHtml(res.data);
    const bodyPreview = formatBodyPreview(res.data);
    const isOk = res.status >= 200 && res.status < 400;

    const clickCount = shouldCount
      ? incrementLinkCount(item, res.status, isOk)
      : getLinkCount(cleanUrl);

    return {
      id: item.id || cleanUrl,
      title: item.title || 'Untitled Link',
      url: cleanUrl,
      finalUrl,
      clickCount,
      ok: isOk,
      status: res.status,
      statusText: res.statusText || '',
      durationMs: elapsedMs,
      contentType,
      pageTitle: htmlTitle,
      checkedAt: new Date().toISOString(),
      headers: {
        server: res.headers['server'] || null,
        cacheControl: res.headers['cache-control'] || null
      },
      bodyPreview,
      error: null
    };
  } catch (err) {
    const elapsedMs = Date.now() - started;
    const errCode = err.code || 'NET_ERR';
    const clickCount = shouldCount
      ? incrementLinkCount(item, errCode, false)
      : getLinkCount(cleanUrl);

    return {
      id: item.id || cleanUrl,
      title: item.title || 'Untitled Link',
      url: cleanUrl,
      finalUrl: cleanUrl,
      clickCount,
      ok: false,
      status: errCode,
      statusText: err.message || 'Request failed',
      durationMs: elapsedMs,
      contentType: 'none',
      pageTitle: '',
      checkedAt: new Date().toISOString(),
      headers: {},
      bodyPreview: '',
      error: err.message || 'Unknown network error'
    };
  }
}

async function executeCycle(trigger = 'scheduled') {
  if (isCycleRunning) {
    return { skipped: true, reason: 'Cycle already running' };
  }
  isCycleRunning = true;

  const startTime = new Date().toISOString();
  const logs = [];

  try {
    await loadCountsFromGitHub();
    const items = await loadLinksFromJson();

    liveProgress = {
      currentIndex: 0,
      totalLinks: items.length,
      currentUrl: null,
      gapRemainingSec: 0,
      statusText: `Starting cycle (${items.length} links)...`
    };

    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      liveProgress.currentIndex = i + 1;
      liveProgress.currentUrl = item.url;
      liveProgress.gapRemainingSec = 0;
      liveProgress.statusText = `Clicking ${i + 1}/${items.length}: ${item.url}`;

      const detail = await clickAndInspectUrl(item, true);
      logs.push(detail);

      // Har link ke baad agle link se pehle 30-40s gap
      if (i < items.length - 1) {
        const gapMs = getRandomGapMs();
        await sleepWithCountdown(gapMs);
      }
    }

    await saveCountsToGitHub(`Click loop (${trigger}): ${logs.length} links`);

    const totalClicksAllLinks = Object.values(clickCountsMap).reduce(
      (sum, entry) => sum + (Number(entry?.count) || 0),
      0
    );

    lastReport = {
      trigger,
      startTime,
      endTime: new Date().toISOString(),
      total: logs.length,
      activeCount: logs.filter((x) => x.ok).length,
      totalClicksAllLinks,
      logs
    };

    liveProgress = {
      currentIndex: items.length,
      totalLinks: items.length,
      currentUrl: null,
      gapRemainingSec: 0,
      statusText: 'Cycle completed'
    };

    return { skipped: false, report: lastReport };
  } finally {
    isCycleRunning = false;
  }
}

function startScheduler() {
  stopScheduler();
  autoLoopEnabled = true;

  timerId = setInterval(() => {
    if (autoLoopEnabled && !isCycleRunning) {
      executeCycle('interval').catch(console.error);
    }
  }, INTERVAL_MS);
}

function stopScheduler() {
  autoLoopEnabled = false;
  if (timerId) {
    clearInterval(timerId);
    timerId = null;
  }
}

// --- API Routes ---

app.get('/api/state', async (req, res) => {
  try {
    const links = await loadLinksFromJson();
    const mergedItems = links.map((item) => {
      const key = normalizeUrl(item.url);
      const countInfo = clickCountsMap[key] || {};
      const lastLog = lastReport?.logs?.find((l) => normalizeUrl(l.url) === key);

      return {
        id: item.id || key,
        title: item.title || 'Untitled Link',
        url: key,
        clickCount: getLinkCount(key),
        successCount: countInfo.successCount || 0,
        failCount: countInfo.failCount || 0,
        lastClickedAt: countInfo.lastClickedAt || null,
        lastStatus: lastLog ? lastLog.status : countInfo.lastStatus || null,
        ok: lastLog ? lastLog.ok : null,
        durationMs: lastLog ? lastLog.durationMs : null,
        contentType: lastLog ? lastLog.contentType : null,
        pageTitle: lastLog ? lastLog.pageTitle : null
      };
    });

    const totalClicksAllLinks = Object.values(clickCountsMap).reduce(
      (sum, entry) => sum + (Number(entry?.count) || 0),
      0
    );

    res.json({
      autoLoopEnabled,
      isCycleRunning,
      intervalMs: INTERVAL_MS,
      gapRangeSec: {
        min: Math.round(MIN_GAP_MS / 1000),
        max: Math.round(MAX_GAP_MS / 1000)
      },
      liveProgress,
      totalClicksAllLinks,
      items: mergedItems,
      lastReport
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/start', (req, res) => {
  startScheduler();
  executeCycle('start-button').catch(console.error);
  res.json({ autoLoopEnabled: true, message: 'Auto loop started' });
});

app.post('/api/stop', (req, res) => {
  stopScheduler();
  res.json({ autoLoopEnabled: false, message: 'Auto loop stopped' });
});

app.post('/api/run-once', async (req, res) => {
  try {
    const out = await executeCycle('manual-once');
    res.json(out);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/inspect', async (req, res) => {
  const targetUrl = req.query.url;
  const title = req.query.title || 'Link';
  if (!targetUrl || (!targetUrl.startsWith('http://') && !targetUrl.startsWith('https://'))) {
    return res.status(400).json({ error: 'Valid ?url= parameter bhejein' });
  }
  const detail = await clickAndInspectUrl({ title, url: targetUrl }, false);
  res.json(detail);
});

// Dashboard UI
app.get('/', (req, res) => {
  res.send(`<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Bot 2 - Link Clicker & Counter</title>
  <style>
    body { font-family: Arial, sans-serif; max-width: 1000px; margin: 24px auto; padding: 0 16px; background: #0b1120; color: #f1f5f9; }
    .controls { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; margin: 14px 0; }
    button { padding: 9px 15px; border: none; border-radius: 6px; cursor: pointer; font-weight: bold; color: #fff; }
    .btn-start { background: #16a34a; }
    .btn-stop { background: #dc2626; }
    .btn-run { background: #2563eb; }
    button:disabled { opacity: 0.45; cursor: not-allowed; }
    .badge { padding: 5px 10px; border-radius: 999px; font-size: 12px; font-weight: bold; }
    .on { background: #14532d; color: #86efac; }
    .off { background: #450a0a; color: #fca5a5; }
    .count-pill { display: inline-block; background: #1d4ed8; color: #dbeafe; padding: 3px 10px; border-radius: 999px; font-size: 12px; font-weight: bold; margin-left: 8px; }
    .live-box { background: #172554; border: 1px solid #3b82f6; color: #dbeafe; padding: 10px 14px; border-radius: 8px; margin-bottom: 12px; font-size: 13px; }
    .meta { color: #94a3b8; font-size: 13px; margin-bottom: 14px; }
    .card { background: #1e293b; border: 1px solid #334155; border-radius: 8px; padding: 12px 14px; margin-bottom: 10px; }
    .link-btn { background: none; border: none; padding: 0; text-align: left; color: #38bdf8; font-size: 16px; font-weight: bold; cursor: pointer; text-decoration: underline; }
    .sub { font-size: 13px; color: #cbd5e1; margin-top: 6px; word-break: break-all; }
    .ok { color: #4ade80; font-weight: bold; }
    .fail { color: #f87171; font-weight: bold; }
    .panel { background: #0f172a; border: 1px solid #475569; border-radius: 8px; padding: 16px; margin-top: 18px; }
    pre { background: #020617; padding: 12px; border-radius: 6px; overflow-x: auto; max-height: 360px; font-size: 12px; color: #e2e8f0; white-space: pre-wrap; word-break: break-word; }
  </style>
</head>
<body>
  <h2>Bot 2: Link Clicker & Click Counter (30-40s Gap)</h2>

  <div class="controls">
    <button id="startBtn" class="btn-start" onclick="startLoop()">Start Loop</button>
    <button id="stopBtn" class="btn-stop" onclick="stopLoop()">Stop Loop</button>
    <button id="runBtn" class="btn-run" onclick="runOnce()">Run Once Now</button>
    <span id="stateBadge" class="badge">Loading...</span>
  </div>

  <div id="liveBox" class="live-box">Status: Initializing...</div>
  <div id="summary" class="meta"></div>

  <h3>JSON Links (Click link to see full response)</h3>
  <div id="list"></div>

  <div id="detailBox" class="panel" style="display:none;">
    <div style="display:flex; justify-content:space-between; align-items:center;">
      <h3 style="margin:0;">Link Response Details</h3>
      <button style="background:#475569;" onclick="closeDetail()">Close</button>
    </div>
    <div id="detailMeta" class="sub" style="margin:10px 0;"></div>
    <div><strong>Response / Page Output Preview:</strong></div>
    <pre id="detailBody"></pre>
  </div>

  <script>
    let currentItems = [];

    async function refreshState() {
      const r = await fetch('/api/state');
      const d = await r.json();

      const badge = document.getElementById('stateBadge');
      if (d.autoLoopEnabled) {
        badge.className = 'badge on';
        badge.innerText = d.isCycleRunning ? 'AUTO LOOP: ON (Running)' : 'AUTO LOOP: ON';
      } else {
        badge.className = 'badge off';
        badge.innerText = 'AUTO LOOP: STOPPED';
      }

      document.getElementById('startBtn').disabled = d.autoLoopEnabled;
      document.getElementById('stopBtn').disabled = !d.autoLoopEnabled;

      const lp = d.liveProgress || {};
      const gapText = d.gapRangeSec ? (d.gapRangeSec.min + '-' + d.gapRangeSec.max + 's') : '30-40s';
      document.getElementById('liveBox').innerText =
        'Live Progress: ' + (lp.statusText || 'Idle') +
        (lp.currentUrl ? ' | Current: ' + lp.currentUrl : '') +
        ' | Click Gap: ' + gapText;

      const rep = d.lastReport;
      const sum = document.getElementById('summary');
      const list = document.getElementById('list');
      currentItems = d.items || [];

      sum.innerText =
        'Total Bot Clicks (All Links): ' + (d.totalClicksAllLinks || 0) +
        ' | Cycle Interval: ' + Math.round(d.intervalMs / 1000) + 's' +
        (rep ? ' | Last Cycle: ' + rep.endTime + ' (' + rep.activeCount + '/' + rep.total + ' OK)' : '');

      if (!currentItems.length) {
        list.innerHTML = '<div class="meta">No links found in data/links.json.</div>';
        return;
      }

      list.innerHTML = '';
      currentItems.forEach((item, idx) => {
        const div = document.createElement('div');
        div.className = 'card';
        const statusText = item.lastStatus !== null
          ? '<span class="' + (item.ok ? 'ok' : 'fail') + '">Status: ' + escapeHtml(String(item.lastStatus)) + '</span>'
          : 'Status: Not clicked yet';

        div.innerHTML = \`
          <div>
            <button class="link-btn" onclick="openDetail(\${idx})">\${escapeHtml(item.title)} — \${escapeHtml(item.url)}</button>
            <span class="count-pill">Clicks: \${item.clickCount}</span>
            <div class="sub">
              \${statusText}
              \${item.durationMs != null ? ' | Time: ' + item.durationMs + 'ms' : ''}
              \${item.lastClickedAt ? ' | Last Click: ' + escapeHtml(item.lastClickedAt) : ''}
            </div>
          </div>
        \`;
        list.appendChild(div);
      });
    }

    async function openDetail(idx) {
      const item = currentItems[idx];
      if (!item) return;

      const box = document.getElementById('detailBox');
      const meta = document.getElementById('detailMeta');
      const body = document.getElementById('detailBody');

      box.style.display = 'block';
      meta.innerText = 'Fetching response details for: ' + item.url + '...';
      body.innerText = '';

      const r = await fetch('/api/inspect?url=' + encodeURIComponent(item.url) + '&title=' + encodeURIComponent(item.title));
      const d = await r.json();

      meta.innerHTML = \`
        <strong>Title:</strong> \${escapeHtml(d.title)} | <strong>Bot Click Count:</strong> \${d.clickCount}<br/>
        <strong>Requested URL:</strong> \${escapeHtml(d.url)}<br/>
        <strong>Final URL:</strong> \${escapeHtml(d.finalUrl)}<br/>
        <strong>HTTP Status:</strong> \${escapeHtml(String(d.status))} \${escapeHtml(d.statusText || '')} (\${d.ok ? 'OK' : 'FAIL'})<br/>
        <strong>Response Time:</strong> \${d.durationMs} ms | <strong>Content-Type:</strong> \${escapeHtml(d.contentType)}<br/>
        <strong>Page <title>:</strong> \${escapeHtml(d.pageTitle || 'N/A')}
        \${d.error ? '<br/><strong style="color:#f87171;">Error:</strong> ' + escapeHtml(d.error) : ''}
      \`;

      body.innerText = d.bodyPreview || '(Empty response body)';
      box.scrollIntoView({ behavior: 'smooth' });
    }

    function closeDetail() {
      document.getElementById('detailBox').style.display = 'none';
    }

    async function startLoop() {
      await fetch('/api/start', { method: 'POST' });
      setTimeout(refreshState, 500);
    }

    function stopLoop() {
      fetch('/api/stop', { method: 'POST' }).then(refreshState);
    }

    async function runOnce() {
      document.getElementById('liveBox').innerText = 'Live Progress: Starting manual run...';
      await fetch('/api/run-once', { method: 'POST' });
      refreshState();
    }

    function escapeHtml(str) {
      return String(str || '')
        .replace(/&/g, '&')
        .replace(/</g, '<')
        .replace(/>/g, '>')
        .replace(/"/g, '"');
    }

    refreshState();
    setInterval(refreshState, 2000);
  </script>
</body>
</html>`);
});

const PORT = process.env.PORT || 3001;
app.listen(PORT, async () => {
  console.log(`Bot 2 running on ${PORT}`);
  await loadCountsFromGitHub();
  startScheduler();
  setTimeout(() => {
    if (autoLoopEnabled && !isCycleRunning) {
      executeCycle('startup').catch(console.error);
    }
  }, 12000);
});
