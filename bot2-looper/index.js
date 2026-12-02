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
let clickCounts = {}; // { [url]: number }
let lastResults = []; // [{ title, url, clicks, status, headers, body }]

const ghApi = axios.create({
  baseURL: 'https://api.github.com',
  headers: {
    Authorization: `Bearer ${GH_TOKEN}`,
    Accept: 'application/vnd.github+json'
  }
});

async function getLinks() {
  const res = await ghApi.get(
    `/repos/${GH_OWNER}/${GH_REPO}/contents/${FILE_PATH}?ref=${GH_BRANCH}`
  );
  const text = Buffer.from(res.data.content, 'base64').toString('utf8');
  const parsed = JSON.parse(text);
  return Array.isArray(parsed) ? parsed.filter((x) => x && x.url) : [];
}

function randomGapMs() {
  return Math.floor(Math.random() * (40000 - 30000 + 1)) + 30000; // 30-40s
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function hitOneLink(item) {
  const url = item.url.trim();
  const title = item.title || url;
  clickCounts[url] = (clickCounts[url] || 0) + 1;

  try {
    const res = await axios.get(url, {
      timeout: 20000,
      maxRedirects: 5,
      validateStatus: () => true
    });

    const bodyStr =
      typeof res.data === 'object' ? JSON.stringify(res.data, null, 2) : String(res.data ?? '');

    return {
      title,
      url,
      clicks: clickCounts[url],
      status: res.status,
      headers: res.headers,
      body: bodyStr
    };
  } catch (err) {
    return {
      title,
      url,
      clicks: clickCounts[url],
      status: err.code || 'ERROR',
      headers: {},
      body: err.message || 'Request failed'
    };
  }
}

async function runLoop() {
  if (!isRunning) return;

  try {
    const links = await getLinks();
    const currentBatch = [];

    for (let i = 0; i < links.length; i++) {
      if (!isRunning) break;
      const result = await hitOneLink(links[i]);
      currentBatch.push(result);
      lastResults = [...currentBatch];

      if (i < links.length - 1 && isRunning) {
        await sleep(randomGapMs());
      }
    }
  } catch (err) {
    console.error('Loop error:', err.message);
  }

  if (isRunning) {
    timer = setTimeout(runLoop, 5000);
  }
}

function startBotLoop() {
  if (isRunning && timer) return;
  isRunning = true;
  clearTimeout(timer);
  runLoop();
}

function stopBotLoop() {
  isRunning = false;
  clearTimeout(timer);
  timer = null;
}

app.get('/api/data', (req, res) => {
  const totalClicks = Object.values(clickCounts).reduce((a, b) => a + b, 0);
  res.json({ isRunning, totalClicks, results: lastResults });
});

app.post('/api/start', (req, res) => {
  startBotLoop();
  res.json({ isRunning: true });
});

app.post('/api/stop', (req, res) => {
  stopBotLoop();
  res.json({ isRunning: false });
});

app.get('/', (req, res) => {
  res.send(`<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8" />
  <title>Link Looper</title>
  <style>
    body { font-family: Arial, sans-serif; max-width: 900px; margin: 24px auto; padding: 0 16px; background: #111; color: #eee; }
    button { padding: 8px 14px; margin-right: 8px; cursor: pointer; border: none; border-radius: 4px; font-weight: bold; }
    .start { background: #16a34a; color: #fff; }
    .stop { background: #dc2626; color: #fff; }
    .item { background: #1d1d1d; padding: 10px 12px; margin: 8px 0; border-radius: 5px; display: flex; justify-content: space-between; align-items: center; gap: 10px; }
    .link { color: #38bdf8; cursor: pointer; text-decoration: underline; font-weight: bold; word-break: break-all; }
    .count-box { background: #2563eb; color: #fff; padding: 4px 10px; border-radius: 999px; font-weight: bold; font-size: 13px; white-space: nowrap; }
    pre { background: #000; padding: 12px; border-radius: 5px; overflow: auto; max-height: 420px; white-space: pre-wrap; word-break: break-word; }
  </style>
</head>
<body>
  <h2>Bot 2 Looper</h2>
  <div>
    <button class="start" onclick="startLoop()">Start</button>
    <button class="stop" onclick="stopLoop()">Stop</button>
    <span id="state"></span>
    <span id="grandTotal" style="margin-left: 12px; font-weight: bold; color: #4ade80;"></span>
  </div>

  <h3>Links</h3>
  <div id="list"></div>

  <h3>Full Response</h3>
  <pre id="responseBox">Kisi link par click karein...</pre>

  <script>
    let items = [];

    async function loadData() {
      const r = await fetch('/api/data');
      const d = await r.json();
      items = d.results || [];
      document.getElementById('state').innerText = 'Status: ' + (d.isRunning ? 'RUNNING' : 'STOPPED');
      document.getElementById('grandTotal').innerText = 'Total Clicks: ' + (d.totalClicks || 0);

      const list = document.getElementById('list');
      list.innerHTML = '';
      items.forEach((x, idx) => {
        const div = document.createElement('div');
        div.className = 'item';
        div.innerHTML =
          '<div><span class="link" onclick="showRes(' + idx + ')">' + esc(x.url) + '</span> <span style="color:#aaa; font-size:13px;">(Status: ' + esc(String(x.status)) + ')</span></div>' +
          '<span class="count-box">Total Clicks: ' + x.clicks + '</span>';
        list.appendChild(div);
      });
    }

    function showRes(idx) {
      const item = items[idx];
      if (!item) return;
      document.getElementById('responseBox').innerText = JSON.stringify({
        title: item.title,
        url: item.url,
        totalClicks: item.clicks,
        status: item.status,
        headers: item.headers,
        body: item.body
      }, null, 2);
    }

    async function startLoop() {
      await fetch('/api/start', { method: 'POST' });
      loadData();
    }

    async function stopLoop() {
      await fetch('/api/stop', { method: 'POST' });
      loadData();
    }

    function esc(s) {
      return String(s).replace(/&/g, '&').replace(/</g, '<').replace(/>/g, '>');
    }

    loadData();
    setInterval(loadData, 2000);
  </script>
</body>
</html>`);
});

const PORT = process.env.PORT || 3001;
app.listen(PORT, () => {
  console.log(`Server running on ${PORT}`);
  runLoop();
});
