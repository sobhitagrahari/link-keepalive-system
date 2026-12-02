require('dotenv').config();
const express = require('express');
const axios = require('axios');

const app = express();

const GH_TOKEN = process.env.GITHUB_TOKEN;
const GH_OWNER = process.env.GITHUB_OWNER;
const GH_REPO = process.env.GITHUB_REPO;
const GH_BRANCH = process.env.GITHUB_BRANCH || 'main';
const FILE_PATH = process.env.LINKS_FILE_PATH || 'data/links.json';

// Har kitne ms baad naya loop chale (default: 10 minutes)
const INTERVAL_MS = Number(process.env.LOOP_INTERVAL_MS || 10 * 60 * 1000);

let running = false;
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

async function executeLoop(trigger = 'scheduled') {
  if (running) return { skipped: true };
  running = true;

  const startTime = new Date().toISOString();
  const logs = [];

  try {
    const items = await loadUrls();

    for (const item of items) {
      try {
        const res = await axios.get(item.url, {
          timeout: 15000,
          maxRedirects: 5,
          headers: {
            'User-Agent': 'Mozilla/5.0 (compatible; KeepAliveLooper/1.0)'
          }
        });
        logs.push({
          title: item.title || 'Link',
          url: item.url,
          ok: true,
          status: res.status
        });
      } catch (err) {
        logs.push({
          title: item.title || 'Link',
          url: item.url,
          ok: false,
          status: err.response ? err.response.status : 'ERR'
        });
      }

      // Har link hit karne ke baad 2 sec ka gap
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
    running = false;
  }
}

app.get('/status', (req, res) => {
  res.json({ running, intervalMs: INTERVAL_MS, lastReport });
});

app.post('/run-now', async (req, res) => {
  try {
    const out = await executeLoop('manual');
    res.json(out);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/', (req, res) => {
  res.send(`<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8" />
  <title>Bot 2 - KeepAlive Loop</title>
  <style>
    body { font-family: Arial, sans-serif; max-width: 780px; margin: 30px auto; padding: 0 15px; background: #0f172a; color: #f8fafc; }
    button { padding: 8px 14px; border: none; border-radius: 5px; cursor: pointer; background: #16a34a; color: #fff; }
    .item { background: #1e293b; padding: 10px; border-radius: 6px; margin-top: 8px; font-size: 14px; }
    .meta { color: #94a3b8; font-size: 13px; margin-top: 10px; }
  </style>
</head>
<body>
  <h2>Bot 2: Link Loop Keep-Alive Runner</h2>
  <button onclick="triggerRun()">Run Loop Now</button>
  <div id="summary" class="meta"></div>
  <div id="logs"></div>

  <script>
    async function loadStatus() {
      const r = await fetch('/status');
      const d = await r.json();
      const rep = d.lastReport;
      const sum = document.getElementById('summary');
      const logsBox = document.getElementById('logs');
      logsBox.innerHTML = '';

      if (!rep) {
        sum.innerText = 'Status: ' + (d.running ? 'Running...' : 'Idle — waiting for first loop');
        return;
      }

      sum.innerText = \`Last Run: \${rep.endTime} | Active: \${rep.activeCount}/\${rep.total} | Running: \${d.running}\`;
      (rep.logs || []).forEach(l => {
        const div = document.createElement('div');
        div.className = 'item';
        div.innerText = \`\${l.ok ? 'OK' : 'FAIL'} [\${l.status}] \${l.title} -> \${l.url}\`;
        logsBox.appendChild(div);
      });
    }

    async function triggerRun() {
      await fetch('/run-now', { method: 'POST' });
      loadStatus();
    }

    loadStatus();
    setInterval(loadStatus, 10000);
  </script>
</body>
</html>`);
});

const PORT = process.env.PORT || 3001;
app.listen(PORT, () => {
  console.log(`Bot 2 running on ${PORT}`);

  setTimeout(() => {
    executeLoop('startup').catch(console.error);
  }, 12000);

  setInterval(() => {
    executeLoop('interval').catch(console.error);
  }, INTERVAL_MS);
});