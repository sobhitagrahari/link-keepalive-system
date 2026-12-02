require('dotenv').config();
const express = require('express');
const axios = require('axios');

const app = express();
app.use(express.json());

const GH_TOKEN = process.env.GITHUB_TOKEN;
const GH_OWNER = process.env.GITHUB_OWNER;
const GH_REPO = process.env.GITHUB_REPO;
const GH_BRANCH = process.env.GITHUB_BRANCH || 'main';
const FILE_PATH = process.env.LINKS_FILE_PATH || 'data/links.json';
const INTERVAL_MS = Number(process.env.LOOP_INTERVAL_MS || 10 * 60 * 1000);

let autoLoopEnabled = true; // Start / Stop state
let isCycleRunning = false;
let timerId = null;
let lastReport = null;

const ghApi = axios.create({
  baseURL: 'https://api.github.com',
  headers: {
    Authorization: `Bearer ${GH_TOKEN}`,
    Accept: 'application/vnd.github+json'
  }
});

async function loadUrls() {
  try {
    const res = await ghApi.get(
      `/repos/${GH_OWNER}/${GH_REPO}/contents/${FILE_PATH}?ref=${GH_BRANCH}`
    );
    const jsonText = Buffer.from(res.data.content, 'base64').toString('utf8');
    const parsed = JSON.parse(jsonText);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item) => item && typeof item.url === 'string');
  } catch (err) {
    if (err.response && err.response.status === 404) return [];
    throw err;
  }
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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

async function inspectSingleUrl(item) {
  const started = Date.now();
  try {
    const res = await axios.get(item.url, {
      timeout: 15000,
      maxRedirects: 5,
      validateStatus: () => true, // 404/500 aaye toh bhi body/status capture karein
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; KeepAliveInspector/1.0)',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,application/json,*/*;q=0.8'
      }
    });

    const elapsedMs = Date.now() - started;
    const finalUrl =
      res.request && res.request.res && res.request.res.responseUrl
        ? res.request.res.responseUrl
        : item.url;

    const contentType = res.headers['content-type'] || 'unknown';
    const htmlTitle = extractTitleFromHtml(res.data);
    const bodyPreview = formatBodyPreview(res.data);
    const isOk = res.status >= 200 && res.status < 400;

    return {
      id: item.id || item.url,
      title: item.title || 'Untitled Link',
      url: item.url,
      finalUrl,
      ok: isOk,
      status: res.status,
      statusText: res.statusText || '',
      durationMs: elapsedMs,
      contentType,
      pageTitle: htmlTitle,
      checkedAt: new Date().toISOString(),
      headers: {
        server: res.headers['server'] || null,
        cacheControl: res.headers['cache-control'] || null,
        xRenderId: res.headers['x-render-origin-server'] || null
      },
      bodyPreview,
      error: null
    };
  } catch (err) {
    const elapsedMs = Date.now() - started;
    return {
      id: item.id || item.url,
      title: item.title || 'Untitled Link',
      url: item.url,
      finalUrl: item.url,
      ok: false,
      status: err.code || 'NET_ERR',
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
    const items = await loadUrls();

    for (const item of items) {
      const detail = await inspectSingleUrl(item);
      logs.push(detail);
      await delay(2000);
    }

    lastReport = {
      trigger,
      startTime,
      endTime: new Date().toISOString(),
      total: logs.length,
      activeCount: logs.filter((x) => x.ok).length,
      logs
    };

    return { skipped: false, report: lastReport };
  } finally {
    isCycleRunning = false;
  }
}

function startScheduler() {
  stopScheduler();
  autoLoopEnabled = true;

  // Turant ek check (agar pehle kabhi run nahi hua) + interval loop
  timerId = setInterval(() => {
    if (autoLoopEnabled) {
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

app.get('/api/state', (req, res) => {
  res.json({
    autoLoopEnabled,
    isCycleRunning,
    intervalMs: INTERVAL_MS,
    lastReport
  });
});

app.post('/api/start', async (req, res) => {
  startScheduler();
  // Start dabate hi ek cycle run karein taaki turant data mile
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

// Kisi bhi URL ko turant live khol kar poori detail dekhne ke liye
app.get('/api/inspect', async (req, res) => {
  const targetUrl = req.query.url;
  if (!targetUrl || (!targetUrl.startsWith('http://') && !targetUrl.startsWith('https://'))) {
    return res.status(400).json({ error: 'Valid ?url= parameter bhejein' });
  }
  const detail = await inspectSingleUrl({ title: 'Live Check', url: targetUrl });
  res.json(detail);
});

// UI Dashboard
app.get('/', (req, res) => {
  res.send(`<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Bot 2 - Loop Controller & Link Inspector</title>
  <style>
    body { font-family: Arial, sans-serif; max-width: 980px; margin: 24px auto; padding: 0 16px; background: #0b1120; color: #f1f5f9; }
    .controls { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; margin: 14px 0; }
    button { padding: 9px 15px; border: none; border-radius: 6px; cursor: pointer; font-weight: bold; color: #fff; }
    .btn-start { background: #16a34a; }
    .btn-stop { background: #dc2626; }
    .btn-run { background: #2563eb; }
    button:disabled { opacity: 0.45; cursor: not-allowed; }
    .badge { padding: 5px 10px; border-radius: 999px; font-size: 12px; font-weight: bold; }
    .on { background: #14532d; color: #86efac; }
    .off { background: #450a0a; color: #fca5a5; }
    .meta { color: #94a3b8; font-size: 13px; margin-bottom: 14px; }
    .card { background: #1e293b; border: 1px solid #334155; border-radius: 8px; padding: 12px 14px; margin-bottom: 10px; }
    .link-btn { background: none; border: none; padding: 0; text-align: left; color: #38bdf8; font-size: 16px; font-weight: bold; cursor: pointer; text-decoration: underline; }
    .sub { font-size: 13px; color: #cbd5e1; margin-top: 4px; word-break: break-all; }
    .ok { color: #4ade80; font-weight: bold; }
    .fail { color: #f87171; font-weight: bold; }
    .panel { background: #0f172a; border: 1px solid #475569; border-radius: 8px; padding: 16px; margin-top: 18px; }
    pre { background: #020617; padding: 12px; border-radius: 6px; overflow-x: auto; max-height: 360px; font-size: 12px; color: #e2e8f0; white-space: pre-wrap; word-break: break-word; }
  </style>
</head>
<body>
  <h2>Bot 2: Keep-Alive Loop Controller</h2>

  <div class="controls">
    <button id="startBtn" class="btn-start" onclick="startLoop()">Start Loop</button>
    <button id="stopBtn" class="btn-stop" onclick="stopLoop()">Stop Loop</button>
    <button id="runBtn" class="btn-run" onclick="runOnce()">Run Once Now</button>
    <span id="stateBadge" class="badge">Loading...</span>
  </div>

  <div id="summary" class="meta"></div>

  <h3>Links (Click link to see full response & what opens)</h3>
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
    let latestLogs = [];

    async function refreshState() {
      const r = await fetch('/api/state');
      const d = await r.json();

      const badge = document.getElementById('stateBadge');
      if (d.autoLoopEnabled) {
        badge.className = 'badge on';
        badge.innerText = d.isCycleRunning ? 'AUTO LOOP: ON (Running)' : 'AUTO LOOP: ON (Active)';
      } else {
        badge.className = 'badge off';
        badge.innerText = 'AUTO LOOP: STOPPED';
      }

      document.getElementById('startBtn').disabled = d.autoLoopEnabled;
      document.getElementById('stopBtn').disabled = !d.autoLoopEnabled;

      const rep = d.lastReport;
      const sum = document.getElementById('summary');
      const list = document.getElementById('list');

      if (!rep) {
        sum.innerText = 'Interval: ' + Math.round(d.intervalMs / 1000) + 's | Abhi tak koi cycle complete nahi hua.';
        list.innerHTML = '<div class="meta">No logs yet. Click "Run Once Now" or "Start Loop".</div>';
        return;
      }

      latestLogs = rep.logs || [];
      sum.innerText = 'Last Cycle: ' + rep.endTime + ' (' + rep.trigger + ') | Active OK: ' + rep.activeCount + '/' + rep.total;

      list.innerHTML = '';
      latestLogs.forEach((item, idx) => {
        const div = document.createElement('div');
        div.className = 'card';
        div.innerHTML = \`
          <div>
            <button class="link-btn" onclick="openDetail(\${idx})">\${escapeHtml(item.title)} — \${escapeHtml(item.url)}</button>
            <div class="sub">
              Status: <span class="\${item.ok ? 'ok' : 'fail'}">\${item.ok ? 'OK' : 'FAIL'} (\${item.status})</span> |
              Time: \${item.durationMs}ms |
              Type: \${escapeHtml(item.contentType)}
              \${item.pageTitle ? ' | Title: ' + escapeHtml(item.pageTitle) : ''}
            </div>
          </div>
        \`;
        list.appendChild(div);
      });
    }

    async function openDetail(idx) {
      const item = latestLogs[idx];
      if (!item) return;

      const box = document.getElementById('detailBox');
      const meta = document.getElementById('detailMeta');
      const body = document.getElementById('detailBody');

      box.style.display = 'block';
      meta.innerText = 'Fetching fresh live response for: ' + item.url + '...';
      body.innerText = '';

      // Live fresh inspection call
      const r = await fetch('/api/inspect?url=' + encodeURIComponent(item.url));
      const d = await r.json();

      meta.innerHTML = \`
        <strong>Requested URL:</strong> \${escapeHtml(d.url)}<br/>
        <strong>Final URL (after redirects):</strong> \${escapeHtml(d.finalUrl)}<br/>
        <strong>HTTP Status:</strong> \${escapeHtml(String(d.status))} \${escapeHtml(d.statusText || '')} (\${d.ok ? 'Reachable' : 'Failed'})<br/>
        <strong>Response Time:</strong> \${d.durationMs} ms | <strong>Checked At:</strong> \${escapeHtml(d.checkedAt)}<br/>
        <strong>Content-Type:</strong> \${escapeHtml(d.contentType)} | <strong>Page <title>:</strong> \${escapeHtml(d.pageTitle || 'N/A')}<br/>
        <strong>Server / Cache:</strong> Server=\${escapeHtml(d.headers?.server || 'N/A')}, Cache-Control=\${escapeHtml(d.headers?.cacheControl || 'N/A')}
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
      document.getElementById('summary').innerText = 'Running cycle across all links...';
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
    setInterval(refreshState, 5000);
  </script>
</body>
</html>`);
});

const PORT = process.env.PORT || 3001;
app.listen(PORT, () => {
  console.log(\`Bot 2 running on \${PORT}\`);
  startScheduler();
  setTimeout(() => {
    if (autoLoopEnabled) {
      executeCycle('startup').catch(console.error);
    }
  }, 12000);
});
