'use strict';
/**
 * Retro AI VM: a sandboxed browser machine the AI controls.
 *  - Real Chromium. Tools: goto, read, links, click, type, scroll, search, screenshot
 *  - Live view: JPEG frames pushed over WebSocket (/live) so the app can show what the AI sees
 *  - Auth: every call needs the shared VM_TOKEN
 *  - DESKTOP=1 (paid plans, >=2GB RAM): also starts Xvfb + x11vnc + noVNC for a full live desktop
 */
const express = require('express');
const http = require('http');
const { WebSocketServer } = require('ws');
const puppeteer = require('puppeteer-core');
const { spawn } = require('child_process');

const PORT = Number(process.env.PORT) || 10000;
const TOKEN = process.env.VM_TOKEN || '';
const DESKTOP = process.env.DESKTOP === '1';
const W = 1024;
const H = 640;

if (!TOKEN) {
  console.error('VM_TOKEN is required');
  process.exit(1);
}

const log = [];
const note = (m) => {
  log.push({ t: Date.now(), m });
  if (log.length > 200) log.shift();
};

let browser = null;
let page = null;
let busy = 0;
let lastRestart = 0;
const startedAt = Date.now();
const procs = [];

function guard(url) {
  const u = new URL(url);
  if (!/^https?:$/.test(u.protocol)) throw new Error('Only http(s) URLs');
  const h = u.hostname;
  if (/^(localhost|127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|0\.|\[)/i.test(h) || h.endsWith('.internal') || h.endsWith('.local')) {
    throw new Error('Private addresses are blocked');
  }
  return u.toString();
}


async function setupPage(pg) {
  await pg.setUserAgent('Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36');
  // lite mode: no images/media/fonts. The AI reads text, and this cuts memory by well over half.
  await pg.setRequestInterception(true);
  pg.on('request', (r) => {
    const t = r.resourceType();
    if (t === 'media' || t === 'font' || (!DESKTOP && t === 'image')) r.abort();
    else r.continue();
  });
  return pg;
}

// A fresh tab per navigation avoids detached-frame errors from reusing one page across sites.
async function freshPage() {
  await ensure();
  const old = page;
  page = await setupPage(await browser.newPage());
  if (old && !old.isClosed()) { try { await old.close(); } catch (e) { /* ignore */ } }
  return page;
}

async function ensure() {
  if (browser && browser.connected && page && !page.isClosed()) return page;
  if (browser) {
    try { await browser.close(); } catch (e) { /* ignore */ }
  }
  const env = { ...process.env };
  if (DESKTOP) env.DISPLAY = ':99';
  browser = await puppeteer.launch({
    executablePath: process.env.CHROME_PATH || '/usr/bin/chromium',
    headless: DESKTOP ? false : 'shell',
    env,
    args: [
      '--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-gpu', '--no-zygote',
      '--js-flags=--max-old-space-size=128', '--disable-background-networking', '--disable-default-apps', '--disable-sync', '--no-first-run', '--disable-features=TranslateUI,BackForwardCache', `--window-size=${W},${H}`, '--disable-extensions', '--mute-audio',
    ],
    defaultViewport: { width: W, height: H },
  });
  page = await setupPage(await browser.newPage());
  note('browser started');
  return page;
}

async function shot() {
  const p = await ensure();
  return Buffer.from(await p.screenshot({ type: 'jpeg', quality: 55 }));
}

const squash = (s) => s.replace(/\s+/g, ' ').trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const tools = {
  async goto({ url }) {
    const p = await freshPage();
    await p.goto(guard(url), { waitUntil: 'domcontentloaded', timeout: 25000 });
    await sleep(600);
    note(`goto ${url}`);
    return { url: p.url(), title: await p.title() };
  },
  async read({ maxChars = 6000, selector }) {
    const p = await ensure();
    const text = await p.evaluate((sel) => {
      const root = sel ? document.querySelector(sel) : document.body;
      if (!root) return '';
      const c = root.cloneNode(true);
      c.querySelectorAll('script,style,noscript,svg,nav,footer,header').forEach((e) => e.remove());
      return c.innerText || c.textContent || '';
    }, selector || null);
    const t = squash(text);
    return { url: p.url(), title: await p.title(), text: t.slice(0, maxChars), truncated: t.length > maxChars };
  },
  async links({ limit = 25 }) {
    const p = await ensure();
    const l = await p.evaluate(() =>
      [...document.querySelectorAll('a[href]')]
        .map((a) => ({ text: (a.innerText || '').trim().slice(0, 80), href: a.href }))
        .filter((x) => x.text && /^https?:/.test(x.href)));
    return { links: l.slice(0, limit) };
  },
  async click({ selector, text }) {
    const p = await ensure();
    if (selector) {
      await p.click(selector, { delay: 40 });
    } else if (text) {
      const ok = await p.evaluate((t) => {
        const e = [...document.querySelectorAll('a,button,[role=button],input[type=submit]')]
          .find((x) => (x.innerText || x.value || '').trim().toLowerCase().includes(t.toLowerCase()));
        if (e) { e.click(); return true; }
        return false;
      }, text);
      if (!ok) throw new Error(`No clickable element containing "${text}"`);
    } else {
      throw new Error('Give selector or text');
    }
    await sleep(800);
    note(`click ${selector || text}`);
    return { url: p.url(), title: await p.title() };
  },
  async type({ selector, text, submit }) {
    const p = await ensure();
    await p.click(selector);
    await p.keyboard.type(String(text), { delay: 15 });
    if (submit) await p.keyboard.press('Enter');
    await sleep(800);
    note(`type into ${selector}`);
    return { url: p.url() };
  },
  async scroll({ dy = 600 }) {
    const p = await ensure();
    await p.evaluate((d) => window.scrollBy(0, d), dy);
    return { ok: true };
  },
  async search({ query }) {
    const p = await freshPage();
    await p.goto(`https://www.bing.com/search?q=${encodeURIComponent(query)}`, { waitUntil: 'domcontentloaded', timeout: 25000 });
    note(`search ${query}`);
    const raw = await p.evaluate(() =>
      [...document.querySelectorAll('li.b_algo')].slice(0, 8).map((li) => {
        const a = li.querySelector('h2 a') || li.querySelector('a');
        const s = li.querySelector('.b_caption p, .b_lineclamp2, .b_lineclamp3, p');
        return a ? { title: (a.textContent || '').trim(), url: a.href, snippet: s ? (s.textContent || '').trim() : '' } : null;
      }).filter(Boolean));
    // Bing wraps links in a tracker; the real target is base64 in the u= param ("a1" prefix).
    const unwrap = (u) => {
      try {
        const x = new URL(u);
        if (!/bing\.com$/.test(x.hostname) || !x.searchParams.get('u')) return u;
        const v = x.searchParams.get('u');
        const b64 = v.replace(/^a1/, '').replace(/-/g, '+').replace(/_/g, '/');
        const d = Buffer.from(b64, 'base64').toString('utf8');
        return /^https?:\/\//.test(d) ? d : u;
      } catch (e) { return u; }
    };
    const results = raw.map((r) => ({ ...r, url: unwrap(r.url) }));
    return { results };
  },
  async screenshot() {
    const b = await shot();
    return { image: `data:image/jpeg;base64,${b.toString('base64')}` };
  },
};

const app = express();
app.use(express.json({ limit: '200kb' }));
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  return next();
});
const authed = (req) => (req.headers.authorization || '') === `Bearer ${TOKEN}` || req.query.token === TOKEN;

app.get('/health', (req, res) => res.json({
  status: 'ok',
  mode: DESKTOP ? 'desktop' : 'lite',
  browser: !!(browser && browser.connected),
  uptime: Math.round((Date.now() - startedAt) / 1000),
  mem: `${Math.round(process.memoryUsage().rss / 1048576)}MB`,
  container: `${containerMemMB()}MB`,
  browserMem: `${chromeMemMB()}MB`,
}));

app.post('/tool/:name', async (req, res) => {
  if (!authed(req)) return res.status(401).json({ error: 'unauthorized' });
  const fn = tools[req.params.name];
  if (!fn) return res.status(404).json({ error: 'unknown tool', tools: Object.keys(tools) });
  busy += 1;
  try {
    return res.json({ ok: true, result: await fn(req.body || {}) });
  } catch (e) {
    return res.json({ ok: false, error: String(e.message || e).slice(0, 400) });
  } finally {
    busy -= 1;
  }
});

app.get('/log', (req, res) => (authed(req) ? res.json(log.slice(-60)) : res.status(401).json({ error: 'unauthorized' })));
app.get('/frame.jpg', async (req, res) => {
  if (!authed(req)) return res.sendStatus(401);
  try { return res.type('jpeg').send(await shot()); } catch (e) { return res.status(500).send(String(e.message)); }
});

const server = http.createServer(app);
const wss = new WebSocketServer({ noServer: true });
server.on('upgrade', (req, socket, head) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname !== '/live' || u.searchParams.get('token') !== TOKEN) { socket.destroy(); return; }
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws));
});

// Push frames only while someone is watching (saves CPU/RAM on the free plan).
setInterval(async () => {
  if (!wss.clients.size || !browser) return;
  try {
    const b = await shot();
    for (const c of wss.clients) if (c.readyState === 1) c.send(b);
  } catch (e) { /* ignore */ }
}, 1000);


// Memory watchdog: Render kills the whole container at 512MB. Restart only the browser well before that.
const fs = require('fs');
function containerMemMB() {
  for (const f of ['/sys/fs/cgroup/memory.current', '/sys/fs/cgroup/memory/memory.usage_in_bytes']) {
    try { return Math.round(Number(fs.readFileSync(f, 'utf8')) / 1048576); } catch (e) { /* try next */ }
  }
  return 0;
}
const LIMIT_MB = Number(process.env.MEM_LIMIT_MB) || 512;
// Resident memory of the browser's own process tree (the part we can actually free by restarting it).
function chromeMemMB() {
  try {
    const pid = browser && browser.process() && browser.process().pid;
    if (!pid) return 0;
    const { execSync } = require('child_process');
    const out = execSync(`ps -o rss= --ppid ${pid} -p ${pid}`, { encoding: 'utf8' });
    const rss = Math.round(out.split('\n').map((x) => Number(x.trim()) || 0).reduce((a, b) => a + b, 0) / 1024);
    const total = containerMemMB();
    return total ? Math.min(rss, total) : rss; // RSS double-counts shared pages: never report more than the container uses
  } catch (e) { return 0; }
}
setInterval(async () => {
  if (!browser || busy > 0 || Date.now() - lastRestart < 20000) return; // never mid-call, and not in a loop
  const total = containerMemMB();
  const chrome = chromeMemMB();
  // act only if the container is near the limit AND chrome is the big part of it
  if (total > LIMIT_MB * 0.85 && chrome > LIMIT_MB * 0.35) {
    note(`memory ${total}MB (browser ${chrome}MB) near ${LIMIT_MB}MB limit: restarting browser`);
    lastRestart = Date.now();
    try { await browser.close(); } catch (e) { /* ignore */ }
    browser = null; page = null;
  }
}, 3000);

function startDesktop() {
  const run = (cmd, args) => {
    const p = spawn(cmd, args, { stdio: 'ignore' });
    procs.push(p);
    p.on('exit', (c) => note(`${cmd} exited ${c}`));
    p.on('error', () => note(`${cmd} failed to start`));
    return p;
  };
  run('Xvfb', [':99', '-screen', '0', `${W}x${H}x24`]);
  setTimeout(() => {
    run('openbox', []);
    run('x11vnc', ['-display', ':99', '-forever', '-shared', '-nopw', '-rfbport', '5900']);
    run('websockify', ['--web', '/usr/share/novnc', '6080', 'localhost:5900']);
  }, 1500);
  note('desktop stack started (Xvfb + x11vnc + noVNC)');
}
if (DESKTOP) startDesktop();

server.listen(PORT, () => console.log(`retro-ai-vm on :${PORT} mode=${DESKTOP ? 'desktop' : 'lite'}`));
process.on('SIGTERM', async () => {
  try { await browser?.close(); } catch (e) { /* ignore */ }
  procs.forEach((p) => p.kill());
  process.exit(0);
});
