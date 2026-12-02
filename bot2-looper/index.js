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

let isRunning = true;
let timer = null;
let linksList = [];
let clickCounts = {};
let detailsMap = {};
let liveStatus = 'Fetching links...';

const ghApi = axios.create({
  baseURL: 'https://api.github.com',
  headers: {
    Authorization: `Bearer ${GH_TOKEN}`,
    Accept: 'application/vnd.github+json'
  }
});

async function fetchLinksFromGitHub() {
  if (!GH_TOKEN || !GH_OWNER || !GH_REPO) {
    throw new Error('Missing GITHUB_TOKEN, GITHUB_OWNER, or GITHUB_REPO in Render Env');
  }

  try {
    const res = await ghApi.get(
      `/repos/${GH_OWNER}/${GH_REPO}/contents/${FILE_PATH}?ref=${GH_BRANCH}`
    );
    const text = Buffer.from(res.data.content, 'base64').toString('utf8');
    const parsed = JSON.parse(text);
    const clean = Array.isArray(parsed)
      ? parsed
          .filter((x) => x && typeof x.url === 'string' && x.url.trim())
          .map((x, i) => ({
            id: x.id || String(i + 1),
            title: (x.title || `Link ${i + 1}`).trim(),
            url: x.url.trim()
          }))
      : [];

    linksList = clean;
    for (const item of linksList) {
      if (typeof clickCounts[item.url] !== 'number') {
        clickCounts[item.url] = 0;
      }
    }
    return linksList;
  } catch (err) {
    if (err.response && err.response.status === 404) {
      linksList = [];
      return [];
    }
    throw err;
  }
}

function randomGapMs() {
  return Math.floor(Math.random() * (35000 - 30000 + 1)) + 30000;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function hitLink(item) {
  const url = item.url;
  clickCounts[url] = (clickCounts[url] || 0) + 1;

  try {
    const res = await axios.get(url, {
      timeout: 20000,
      maxRedirects: 5,
      validateStatus: () => true
    });

    const bodyStr =
      typeof res.data === 'object' ? JSON.stringify(res.data, null, 2) : String(res.data ?? '');

    detailsMap[url] = {
      status: res.status,
      headers: res.headers,
      body: bodyStr,
      lastClickAt: new Date().toISOString()
    };
  } catch (err) {
    detailsMap[url] = {
      status: err.code || 'ERROR',
      headers: {},
      body: err.message || 'Request failed',
      lastClickAt: new Date().toISOString()
    };
  }
}

async function loopRunner() {
  if (!isRunning) {
    liveStatus = 'Stopped';
    return;
  }

  try {
    liveStatus = 'Fetching links from GitHub...';
    const currentLinks = await fetchLinksFromGitHub();

    if (!currentLinks.length) {
      liveStatus = 'No links found in data/links.json. Retrying in 30s...';
      if (isRunning) timer = setTimeout(loopRunner, 30000);
      return;
    }

    for (let i = 0; i < currentLinks.length; i++) {
      if (!isRunning) {
        liveStatus = 'Stopped';
        return;
      }

      const item = currentLinks[i];
      liveStatus = `Clicking (${i + 1}/${currentLinks.length}): ${item.title}`;
      await hitLink(item);

      if (i < currentLinks.length - 1 && isRunning) {
        const gapSec = Math.round(randomGapMs() / 1000);
        for (let sec = gapSec; sec > 0; sec--) {
          if (!isRunning) {
            liveStatus = 'Stopped';
            return;
          }
          liveStatus = `Next link in ${sec}s...`;
          await sleep(1000);
        }
      }
    }

    if (isRunning) {
      liveStatus = 'Cycle complete. Restarting loop...';
      timer = setTimeout(loopRunner, 2000);
    }
  } catch (err) {
    console.error('Loop error:', err.message);
    liveStatus = `Error: ${err.message}. Retrying in 30s...`;
    if (isRunning) timer = setTimeout(loopRunner, 30000);
  }
}

function startLoop() {
  clearTimeout(timer);
  isRunning = true;
  liveStatus = 'Starting...';
  loopRunner();
}

function stopLoop() {
  isRunning = false;
  clearTimeout(timer);
  timer = null;
  liveStatus = 'Stopped';
}

app.get('/api/state', async (req, res) => {
  try {
    if (!linksList.length) {
      await fetchLinksFromGitHub();
    }

    const items = linksList.map((item) => ({
      id: item.id,
      title: item.title,
      url: item.url,
      clicks: clickCounts[item.url] || 0,
      detail: detailsMap[item.url] || null
    }));

    const totalClicks = items.reduce((sum, x) => sum + x.clicks, 0);

    res.json({
      isRunning,
      liveStatus,
      totalClicks,
      items
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/start', (req, res) => {
  startLoop();
  res.json({ isRunning: true });
});

app.post('/api/stop', (req, res) => {
  stopLoop();
  res.json({ isRunning: false });
});

app.get('/', (req, res) => {
  res.send(`<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Link Looper</title>
  <style>
    body { font-family: Arial, sans-serif; max-width: 900px; margin: 24px auto; padding: 0 16px; background: #111; color: #f3f4f6; }
    .top-bar { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; margin-bottom: 16px; }
    button { padding: 8px 14px; border: none; border-radius: 5px; cursor: pointer; font-weight: bold; }
    .start-btn { background: #16a34a; color: #fff; }
    .stop-btn { background: #dc2626; color: #fff; }
    .status-line { font-size: 13px; color: #93c5fd; margin-bottom: 14px; }
    .row-card { background: #1c1f26; border: 1px solid #2d333b; border-radius: 6px; margin-bottom: 10px; overflow: hidden; }
    .row-head { display: flex; justify-content: space-between; align-items: center; padding: 12px 14px; gap: 10px; }
    .name-group { display: flex; align-items: center; gap: 8px; }
    .link-title { font-weight: bold; font-size: 15px; color: #fff; }
    .dd-btn { background: #2b313c; color: #e5e7eb; padding: 4px 10px; border-radius: 4px; font-size: 12px; }
    .count-badge { background: #2563eb; color: #fff; padding: 4px 10px; border-radius: 999px; font-size: 13px; font-weight: bold; white-space: nowrap; }
    .dd-body { display: none; padding: 12px 14px; background: #12151b; border-top: 1px solid #2d333b; font-size: 13px; }
    .dd-body.open { display: block; }
    .url-box { color: #38bdf8; word-break: break-all; margin-bottom: 8px; }
    pre { background: #07090d; padding: 10px; border-radius: 5px; max-height: 260px; overflow: auto; white-space: pre-wrap; word-break: break-word; color: #d1d5db; }
  </style>
</head>
<body>
  <h2>Links Loop Runner</h2>

  <div class="top-bar">
    <button class="start-btn" onclick="startLoop()">Start</button>
    <button class="stop-btn" onclick="stopLoop()">Stop</button>
    <span id="stateLabel" style="font-weight: bold;"></span>
    <span id="totalLabel" style="color: #4ade80; font-weight: bold;"></span>
  </div>

  <div id="liveStatus" class="status-line">Loading...</div>
  <div id="linksContainer"></div>

  <script>
    const openSet = new Set();
    let latestState = { isRunning: false, liveStatus: '', totalClicks: 0, items: [] };

    function toggleDropdown(id) {
      if (openSet.has(id)) openSet.delete(id);
      else openSet.add(id);
      render();
    }

    function render() {
      const d = latestState;
      document.getElementById('stateLabel').innerText = 'Loop: ' + (d.isRunning ? 'RUNNING' : 'STOPPED');
      document.getElementById('totalLabel').innerText = 'Total Clicks: ' + (d.totalClicks || 0);
      document.getElementById('liveStatus').innerText = d.liveStatus || '';

      const container = document.getElementById('linksContainer');
      const items = d.items || [];

      if (!items.length) {
        container.innerHTML = '<div style="color:#9ca3af;">Koi link nahi mila.</div>';
        return;
      }

      container.innerHTML = '';
      items.forEach((item) => {
        const isOpen = openSet.has(item.id);
        const card = document.createElement('div');
        card.className = 'row-card';

        const detailText = item.detail
          ? 'Status: ' + item.detail.status + ' | Last Click: ' + item.detail.lastClickAt + '\\n\\nResponse:\\n' + (item.detail.body || '(empty)')
          : 'Abhi tak click nahi hua hai.';

        card.innerHTML =
          '<div class="row-head">' +
            '<div class="name-group">' +
              '<span class="link-title">' + esc(item.title) + '</span>' +
              '<button class="dd-btn" onclick="toggleDropdown(\\'' + esc(item.id) + '\\')">' + (isOpen ? '▲ Hide Link' : '▼ Link') + '</button>' +
            '</div>' +
            '<span class="count-badge">Clicks: ' + item.clicks + '</span>' +
          '</div>' +
          '<div class="dd-body ' + (isOpen ? 'open' : '') + '">' +
            '<div class="url-box">URL: <a href="' + esc(item.url) + '" target="_blank" style="color:#38bdf8;">' + esc(item.url) + '</a></div>' +
            '<pre>' + esc(detailText) + '</pre>' +
          '</div>';

        container.appendChild(card);
      });
    }

    async function syncState() {
      try {
        const r = await fetch('/api/state');
        const d = await r.json();
        if (!r.ok || d.error) {
          document.getElementById('liveStatus').innerText = 'Error: ' + (d.error || r.status);
          return;
        }
        latestState = d;
        render();
      } catch (err) {
        document.getElementById('liveStatus').innerText = 'Network Error: ' + err.message;
      }
    }

    async function startLoop() {
      await fetch('/api/start', { method: 'POST' });
      syncState();
    }

    async function stopLoop() {
      await fetch('/api/stop', { method: 'POST' });
      syncState();
    }

    function esc(s) {
      return String(s ?? '')
        .replace(/&/g, '&')
        .replace(/</g, '<')
        .replace(/>/g, '>')
        .replace(/"/g, '"')
        .replace(/'/g, ''');
    }

    syncState();
    setInterval(syncState, 1500);
  </script>
</body>
</html>`);
});

const PORT = process.env.PORT || 3001;
app.listen(PORT, async () => {
  console.log(`Server running on ${PORT}`);
  try {
    await fetchLinksFromGitHub();
    liveStatus = 'Links fetched. Starting loop...';
  } catch (e) {
    liveStatus = 'Initial fetch error: ' + e.message;
  }
  if (isRunning) loopRunner();
});
