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

const ghApi = axios.create({
  baseURL: 'https://api.github.com',
  headers: {
    Authorization: `Bearer ${GH_TOKEN}`,
    Accept: 'application/vnd.github+json'
  }
});

async function getLinksFromGitHub() {
  try {
    const res = await ghApi.get(
      `/repos/${GH_OWNER}/${GH_REPO}/contents/${FILE_PATH}?ref=${GH_BRANCH}`
    );
    const jsonText = Buffer.from(res.data.content, 'base64').toString('utf8');
    const parsed = JSON.parse(jsonText);
    return {
      links: Array.isArray(parsed) ? parsed : [],
      sha: res.data.sha
    };
  } catch (err) {
    if (err.response && err.response.status === 404) {
      return { links: [], sha: null };
    }
    throw err;
  }
}

async function saveLinksToGitHub(links, sha, message) {
  const encoded = Buffer.from(JSON.stringify(links, null, 2)).toString('base64');
  const body = { message, content: encoded, branch: GH_BRANCH };
  if (sha) body.sha = sha;

  await ghApi.put(`/repos/${GH_OWNER}/${GH_REPO}/contents/${FILE_PATH}`, body);
}

// Get all links
app.get('/api/links', async (req, res) => {
  try {
    const { links } = await getLinksFromGitHub();
    res.json({ links });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Add link
app.post('/api/links', async (req, res) => {
  try {
    const { title, url } = req.body;
    if (!url || (!url.startsWith('http://') && !url.startsWith('https://'))) {
      return res.status(400).json({ error: 'Valid http/https URL bhejein' });
    }

    const { links, sha } = await getLinksFromGitHub();
    const item = {
      id: String(Date.now()),
      title: (title || 'Untitled').trim(),
      url: url.trim()
    };

    links.push(item);
    await saveLinksToGitHub(links, sha, `Add: ${item.title}`);
    res.status(201).json(item);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Edit link
app.put('/api/links/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const { title, url } = req.body;

    if (!url || (!url.startsWith('http://') && !url.startsWith('https://'))) {
      return res.status(400).json({ error: 'Valid http/https URL bhejein' });
    }

    const { links, sha } = await getLinksFromGitHub();
    const index = links.findIndex((x) => x.id === id);
    if (index === -1) return res.status(404).json({ error: 'Link nahi mila' });

    links[index].title = (title || links[index].title).trim();
    links[index].url = url.trim();

    await saveLinksToGitHub(links, sha, `Edit: ${links[index].title}`);
    res.json(links[index]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Delete link
app.delete('/api/links/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const { links, sha } = await getLinksFromGitHub();
    const nextLinks = links.filter((x) => x.id !== id);

    if (nextLinks.length === links.length) {
      return res.status(404).json({ error: 'Link nahi mila' });
    }

    await saveLinksToGitHub(nextLinks, sha, `Delete: ${id}`);
    res.json({ deleted: true, id });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// UI Page
app.get('/', (req, res) => {
  res.send(`<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8" />
  <title>Bot 1 - Link Manager</title>
  <style>
    body { font-family: Arial, sans-serif; max-width: 780px; margin: 30px auto; padding: 0 15px; background: #0f172a; color: #f8fafc; }
    input { padding: 8px; margin-right: 6px; border-radius: 5px; border: 1px solid #334155; background: #1e293b; color: #fff; }
    button { padding: 8px 12px; border: none; border-radius: 5px; cursor: pointer; background: #3b82f6; color: #fff; }
    button.edit { background: #f59e0b; color: #000; }
    button.del { background: #ef4444; }
    .row { background: #1e293b; padding: 12px; border-radius: 6px; margin-bottom: 10px; display: flex; justify-content: space-between; align-items: center; gap: 10px; }
    .url { font-size: 13px; color: #94a3b8; word-break: break-all; }
    .btns { display: flex; gap: 6px; }
  </style>
</head>
<body>
  <h2>Bot 1: Link Store & Manager</h2>
  <div>
    <input id="title" placeholder="Link Name / Title" />
    <input id="url" placeholder="https://example.com" size="35" />
    <button onclick="addLink()">Add Link</button>
  </div>
  <h3>Saved Links</h3>
  <div id="links"></div>

  <script>
    async function fetchLinks() {
      const r = await fetch('/api/links');
      const d = await r.json();
      const box = document.getElementById('links');
      box.innerHTML = '';
      (d.links || []).forEach(item => {
        const el = document.createElement('div');
        el.className = 'row';
        el.innerHTML = \`
          <div>
            <div><strong>\${item.title}</strong></div>
            <div class="url">\${item.url}</div>
          </div>
          <div class="btns">
            <button class="edit" onclick="editItem('\${item.id}', '\${encodeURIComponent(item.title)}', '\${encodeURIComponent(item.url)}')">Edit</button>
            <button class="del" onclick="deleteItem('\${item.id}')">Delete</button>
          </div>
        \`;
        box.appendChild(el);
      });
    }

    async function addLink() {
      const title = document.getElementById('title').value;
      const url = document.getElementById('url').value;
      const r = await fetch('/api/links', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title, url })
      });
      const out = await r.json();
      if (!r.ok) return alert(out.error || 'Error');
      document.getElementById('title').value = '';
      document.getElementById('url').value = '';
      fetchLinks();
    }

    async function editItem(id, tEnc, uEnc) {
      const title = prompt('New Title:', decodeURIComponent(tEnc));
      if (title === null) return;
      const url = prompt('New URL:', decodeURIComponent(uEnc));
      if (url === null) return;
      const r = await fetch('/api/links/' + id, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title, url })
      });
      const out = await r.json();
      if (!r.ok) return alert(out.error || 'Error');
      fetchLinks();
    }

    async function deleteItem(id) {
      const r = await fetch('/api/links/' + id, { method: 'DELETE' });
      if (r.ok) fetchLinks();
    }

    fetchLinks();
  </script>
</body>
</html>`);
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Bot 1 running on ${PORT}`));