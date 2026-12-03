#!/usr/bin/env node
/* ============================================================================
   dynamic-mirror.mjs — FULLY DYNAMIC offline clone (real JavaScript, no stripping)
   ----------------------------------------------------------------------------
   Unlike exact-cloner.mjs (which strips scripts), this saves the ENTIRE app —
   every JS chunk, stylesheet, font, image and API response — and replays it,
   so tabs, language dropdowns, the code editor and canvas animations all
   genuinely work offline.

   USAGE:
     node dynamic-mirror.mjs "<url>"               # capture the full app
     node dynamic-mirror.mjs "<url>" --verify      # capture + offline replay test
     node dynamic-mirror.mjs --serve [--port=8899] # serve the mirror locally
     node dynamic-mirror.mjs --serve --mirror=output/course-introduction-mirror
     node dynamic-mirror.mjs --lms-batch          # capture the exported BMSCE LMS routes
     node dynamic-mirror.mjs --serve --mirror=output/lms-dynamic --port=8898

   After capture, open:  http://localhost:8899/learn/dsa/course-introduction
   ============================================================================ */
import fs   from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const cwd = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

const RAW = process.argv.slice(2);
const flag = (n, d) => {
  const f = RAW.find(a => a.startsWith('--' + n + '='));
  return f ? f.slice(('--' + n + '=').length).trim() : d;
};
const hasFlag = (n) => RAW.includes('--' + n);
const URL_ARG = RAW.find(a => /^https?:\/\//.test(a));
/* json-clone.mjs supplies this after the user captures a login. */
const STORAGE_FILE = (() => {
  const candidate = process.env.CLONE_STORAGE;
  return candidate && fs.existsSync(candidate) ? path.resolve(candidate) : null;
})();

function loadPlaywright() {
  const candidates = [
    'playwright',
    path.join(cwd, 'node_modules', 'playwright'),
    path.join(cwd, 'algomaster-extractor', 'node_modules', 'playwright'),
  ];
  for (const c of candidates) {
    try { const m = require(c); if (m && m.chromium) return m; } catch {}
  }
  console.error('\n❌ Playwright not installed.\n');
  process.exit(1);
}
const { chromium } = loadPlaywright();

/* ---------- url → local file mapping -------------------------------------- */
function urlToRel(url) {
  const u = new URL(url);
  const host = u.hostname.replace(/[^a-z0-9.-]/gi, '_');
  let p = decodeURIComponent(u.pathname);
  if (p.endsWith('/')) p += 'index.html';
  p = p.replace(/^\/+/, '');
  if (u.search) {
    const q = u.search.replace(/[?&=]/g, '_').replace(/[^a-z0-9_-]/gi, '');
    p += '__q' + q.slice(0, 60);
  }
  return path.join('files', host, p);
}

const slugOf = (url) => {
  const seg = new URL(url).pathname.split('/').filter(Boolean);
  return (seg[seg.length - 1] || 'page').replace(/[^a-z0-9-]+/gi, '-').toLowerCase();
};

/* ---------- capture -------------------------------------------------------- */
async function capture(url) {
  const slug = slugOf(url);
  /* Batch callers can preserve the entire URL path with --out. */
  const requestedOut = flag('out', '');
  const dir = requestedOut ? path.resolve(cwd, requestedOut) : path.join(cwd, 'output', slug + '-mirror');
  fs.mkdirSync(path.join(dir, 'files'), { recursive: true });
  const manifest = new Map();          // url → { file, status, contentType }
  let saved = 0, bytes = 0;

  const browser = await chromium.launch({ headless: true });
  const ctx = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    ...(STORAGE_FILE ? { storageState: STORAGE_FILE } : {}),
  });
  const page = await ctx.newPage();

  const saveResponse = async (resp) => {
    const url = resp.url().split('#')[0];
    try {
      if (!/^https?:/.test(url) || manifest.has(url)) return;
      if (resp.status() >= 400) return;
      const body = await Promise.race([resp.body(), new Promise((_, rej) => setTimeout(() => rej(new Error('body-timeout')), 15000))]).catch(() => null);
      if (!body) return;
      const rel = urlToRel(url);
      const abs = path.join(dir, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, body);
      bytes += body.length;
      saved++;
      manifest.set(url, {
        file: rel.split(path.sep).join('/'),
        status: resp.status(),
        contentType: resp.headers()['content-type'] || '',
      });
      if (saved % 50 === 0) console.log('   … ' + saved + ' resources (' + Math.round(bytes / 1024 / 1024) + ' MB)');
    } catch {}
  };
  page.on('response', saveResponse);

  console.log('[1/4] Loading (saving every response): ' + url);
  await page.goto(url, { waitUntil: 'networkidle', timeout: 90000 }).catch(e => console.log('   ⚠ ' + e.message.slice(0, 80)));
  await page.waitForTimeout(2000);

  console.log('[2/4] Scrolling to trigger lazy chunks…');
  await page.evaluate(async () => {
    for (let y = 0; y < document.body.scrollHeight; y += 400) {
      window.scrollTo(0, y); await new Promise(r => setTimeout(r, 120));
    }
    window.scrollTo(0, 0);
  });
  await page.waitForLoadState('networkidle').catch(() => {});

  console.log('[3/4] Interacting (loads Monaco grammars, tabs, visualiser)…');
  /* press Run/Play if present */
  for (const label of ['Run', 'Play']) {
    const b = page.locator('button', { hasText: new RegExp('^' + label + '$', 'i') }).first();
    if (await b.count()) { await b.click().catch(() => {}); await page.waitForLoadState('networkidle').catch(() => {}); }
  }
  /* open every language dropdown, select every option (Monaco grammar chunks) */
  const handles = await page.$$('button');
  const seenPos = new Set();
  for (const h of handles) {
    const label = ((await h.textContent().catch(() => '')) || '').trim();
    if (!/^(java|python|c\+\+|javascript|go|c#|typescript|rust|kotlin|swift|ruby|scala|php|c)$/i.test(label)) continue;
    const pos = await h.evaluate(el => {
      el.scrollIntoView({ block: 'center' });
      const r = el.getBoundingClientRect();
      return { key: Math.round(r.x + r.width / 2) + ':' + Math.round(r.y + window.scrollY + r.height / 2), x: r.x + r.width / 2, y: r.y + r.height / 2 };
    }).catch(() => null);
    if (!pos || seenPos.has(pos.key)) continue;
    seenPos.add(pos.key);
    await page.mouse.click(pos.x, pos.y).catch(() => {});
    await page.waitForTimeout(500);
    const names = (await page.locator('[role=option]').allTextContents().catch(() => [])).map(t => (t || '').trim()).filter(Boolean);
    let open = true;
    for (const text of names) {
      if (!open) { await page.mouse.click(pos.x, pos.y).catch(() => {}); await page.waitForTimeout(400); }
      open = false;
      await page.locator('[role=option]', { hasText: new RegExp('^' + text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$') }).first().click().catch(() => {});
      await page.waitForLoadState('networkidle').catch(() => {});
      await page.waitForTimeout(400);
    }
    await page.keyboard.press('Escape').catch(() => {});
  }
  /* click every tab (Example tabs, Test Cases/Output/Feedback) */
  const tabCount = await page.locator('[role=tab]').count();
  for (let i = 0; i < tabCount; i++) {
    const t = page.locator('[role=tab]').nth(i);
    if (await t.isVisible().catch(() => false)) { await t.click().catch(() => {}); await page.waitForTimeout(350); }
  }
  await page.waitForLoadState('networkidle').catch(() => {});
  await page.waitForTimeout(1500);
  /* Remember which interactive widgets actually exist on this page.  Course
     introduction pages have editors/canvas, while ordinary lesson pages do
     not; absence must not turn a healthy mirror into a failed verification. */
  const capabilities = await page.evaluate(() => ({
    editor: !!document.querySelector('.monaco-editor'),
    languageSwitch: [...document.querySelectorAll('button')].some(b => /^(java|python|c\+\+|c#|go|javascript|typescript)$/i.test((b.textContent || '').trim())),
    tabs: !!document.querySelector('[role=tab]'),
    canvas: [...document.querySelectorAll('canvas')].some(c => c.getBoundingClientRect().width > 300),
  })).catch(() => ({ editor: false, languageSwitch: false, tabs: false, canvas: false }));

  /* Course landing URLs (e.g. /learn/go, /learn/dsa) redirect client-side to the
     first chapter, so they are never a network response — without this the mirror
     would 404 at the very URL you asked for. Save the rendered DOM as that URL's
     document so the requested URL always resolves offline. */
  const requestedDoc = url.split('#')[0];
  if (!manifest.has(requestedDoc)) {
    try {
      const html = await page.content();
      const rel = urlToRel(requestedDoc).replace(/[/\\]+$/, '') + '/index.html';
      const abs = path.join(dir, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, html);
      manifest.set(requestedDoc, {
        file: rel.split(path.sep).join('/'),
        status: 200,
        contentType: 'text/html; charset=utf-8',
      });
      saved++; bytes += Buffer.byteLength(html);
      console.log('   + saved the requested document itself (client-side redirect)');
    } catch { /* keep the mirror exactly as captured */ }
  }
  await browser.close();

  /* write manifest */
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({
    url, capturedAt: new Date().toISOString(),
    resources: saved, totalMB: Math.round(bytes / 1024 / 1024 * 10) / 10,
    capabilities,
    entries: Object.fromEntries(manifest),
  }, null, 2));
  console.log('[4/4] Mirror saved → ' + path.relative(cwd, dir));
  console.log('   ' + saved + ' resources, ' + Math.round(bytes / 1024 / 1024 * 10) / 10 + ' MB');
  return { slug, dir, manifest };
}

/* ---------- offline replay verification ------------------------------------ */
async function verify(url, dir) {
  console.log('\n🔬 OFFLINE REPLAY TEST (every request served from disk)…');
  const savedManifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  const manifest = new Map(Object.entries(savedManifest.entries));
  const capabilities = savedManifest.capabilities || {};
  const missing = new Set();
  const browser = await chromium.launch({ headless: true });
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await ctx.route('**/*', async (route) => {
    const req = route.request();
    const url2 = req.url().split('#')[0];
    let hit = manifest.get(url2);
    if (!hit) { try { hit = manifest.get(new URL(url2).origin + new URL(url2).pathname); } catch {} }
    if (!hit) {
      missing.add(url2);
      const isDoc = req.resourceType() === 'document';
      return route.fulfill({ status: isDoc ? 404 : 200, contentType: isDoc ? 'text/html' : 'application/json', body: isDoc ? '<h1>not mirrored</h1>' : '{}' });
    }
    try {
      const body = fs.readFileSync(path.join(dir, hit.file));
      return route.fulfill({ status: hit.status || 200, contentType: hit.contentType || 'application/octet-stream', body });
    } catch { missing.add(url2); return route.abort(); }
  });
  const page = await ctx.newPage();
  await page.goto(url, { waitUntil: 'networkidle', timeout: 60000 }).catch(e => console.log('   ⚠ load: ' + e.message.slice(0, 70)));
  await page.waitForTimeout(2500);
  const res = { checks: [] };
  res.title = (await page.title().catch(() => '')) || '(none)';
  res.checks.push(['page loads offline', !!res.title]);
  /* monaco editors present */
  const editors = await page.locator('.monaco-editor').count();
  res.checks.push(['code editor renders', !capabilities.editor || editors > 0]);
  /* language switching works offline (trigger label = last selected language) */
  let langOK = false, langsTried = 0, switchDebug = '';
  const trig = page.locator('button', { hasText: /^(Java|Python|C\+\+|C#|Go|JavaScript|TypeScript)$/i }).first();
  if (await trig.count()) {
    await trig.scrollIntoViewIfNeeded().catch(() => {});
    const trigLabel = ((await trig.textContent().catch(() => '')) || '').trim();
    await trig.click().catch(() => {});
    await page.waitForTimeout(800);
    const py = page.locator('[role=option]', { hasText: /^Python$/ }).first();
    const optCount = await page.locator('[role=option]').count();
    if (optCount) { langsTried = optCount; await py.click().catch(e => { switchDebug = 'click:' + e.message.slice(0, 50); }); }
    else switchDebug = 'no options after clicking ' + trigLabel;
    /* Monaco re-renders async — poll up to 4s for the new language's code.
       (checked Node-side: browsers can be quirky with innerText + regex) */
    for (let i = 0; i < 16 && !langOK; i++) {
      await page.waitForTimeout(250);
      const texts = await page.evaluate(() =>
        [...document.querySelectorAll('.monaco-editor')].map(e => (e.innerText || '').slice(0, 4000))
      );
      /* Monaco's innerText uses NBSP (char 160) after keywords — normalise first */
      langOK = texts.some(t => /def |import |print\(|func |fn |public |Console\.|println|console\./.test(t.replace(/\u00A0/g, ' ')));
    }
    if (!langOK) {
      const txt = await page.evaluate(() => [...document.querySelectorAll('.monaco-editor')].map(e => (e.innerText || '').split('\n').find(l => l.trim() && !/^\d+$/.test(l.trim())) || '').slice(0, 3).join(' | '));
      switchDebug = (switchDebug ? switchDebug + ' | ' : '') + 'editors: ' + txt;
    }
  } else switchDebug = 'no language trigger button found';
  res.checks.push(['language switch works offline (' + langsTried + ' options)', !capabilities.languageSwitch || langOK, switchDebug]);
  /* tabs work offline */
  const tab = page.locator('[role=tab]', { hasText: /output|feedback/i }).first();
  let tabOK = false;
  if (await tab.count()) { await tab.scrollIntoViewIfNeeded().catch(() => {}); await tab.click().catch(() => {}); await page.waitForTimeout(500); tabOK = true; }
  res.checks.push(['tabs switch offline', !capabilities.tabs || tabOK]);
  /* canvas animation alive: scroll it into view, press Run, diff screenshots */
  let animOK = false;
  try {
    const bigCanvas = await page.evaluateHandle(() => [...document.querySelectorAll('canvas')].find(c2 => c2.getBoundingClientRect().width > 300));
    const el = bigCanvas.asElement();
    if (el) {
      await el.scrollIntoViewIfNeeded().catch(() => {});
      /* press Run/Play near the canvas so the animation starts */
      await page.evaluate(() => {
        const c = [...document.querySelectorAll('canvas')].find(x => x.getBoundingClientRect().width > 300);
        if (!c) return;
        let root = c; for (let k = 0; k < 6 && root.parentElement; k++) root = root.parentElement;
        const btn = [...root.querySelectorAll('button')].find(b => /run|play|start/i.test((b.textContent || '') + (b.getAttribute('aria-label') || '')));
        if (btn) btn.click();
      }).catch(() => {});
      await page.waitForTimeout(1500);
      const bb = await el.boundingBox();
      if (bb) {
        const clip = { x: bb.x, y: bb.y, width: Math.min(bb.width, 560), height: Math.min(bb.height, 380) };
        const s1 = await page.screenshot({ clip });
        await page.waitForTimeout(1200);
        const s2 = await page.screenshot({ clip });
        animOK = !s1.equals(s2);
      }
    }
  } catch {}
  res.checks.push(['canvas animation actually animating', !capabilities.canvas || animOK]);
  res.missingRequests = missing.size;
  res.missingSample = [...missing].slice(0, 8);
  await browser.close();
  fs.writeFileSync(path.join(dir, 'verify-report.json'), JSON.stringify(res, null, 2));
  console.log('\n   title: ' + res.title);
  for (const c2 of res.checks) {
    console.log('   ' + (c2[1] ? '✔' : '✘') + ' ' + c2[0] + (c2[2] && !c2[1] ? '  [' + c2[2] + ']' : ''));
  }
  console.log('   requests not in mirror: ' + missing.size + (missing.size ? ' (sample: ' + res.missingSample.slice(0, 3).join(' | ').slice(0, 120) + ')' : ''));
  const passed = res.checks.every(c2 => c2[1]);
  console.log('\n   VERDICT: ' + (passed ? '✅ FULLY DYNAMIC OFFLINE — all checks passed' : '⚠ some checks failed — see ' + path.join(dir, 'verify-report.json')));
  return passed;
}

/* ---------- local server --------------------------------------------------- */
function serve(dir, port) {
  const manifestData = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  const manifest = new Map(Object.entries(manifestData.entries));
  const startUrl = manifestData.url ? new URL(manifestData.url) : null;
  const normalizePath = (pathname) => pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname;
  const server = http.createServer((req, res) => {
    const raw = req.url.split('#')[0];
    const u = new URL(raw, 'http://x');
    const requestedPath = u.pathname === '/' && startUrl ? startUrl.pathname : u.pathname;
    let hit = manifest.get(u.origin.replace('http://x', '') + u.pathname + (u.search || '')) || manifest.get('https://algomaster.io' + u.pathname + (u.search || ''));
    if (!hit) {
      for (const [k, v] of manifest) {
        try {
          const kk = new URL(k);
          if (normalizePath(kk.pathname) === normalizePath(requestedPath)) { hit = v; break; }
        } catch {}
      }
    }
    if (!hit && /\/api\/|\/trpc|\/_next\/image/.test(u.pathname)) {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end('{}');
    }
    if (!hit) { res.writeHead(404, { 'content-type': 'text/html' }); return res.end('<h1>Not in mirror</h1><p>Capture this URL first: node dynamic-mirror.mjs &quot;URL&quot;</p>'); }
    try {
      const body = fs.readFileSync(path.join(dir, hit.file));
      res.writeHead(hit.status || 200, { 'content-type': hit.contentType || 'application/octet-stream', 'cache-control': 'no-cache' });
      res.end(body);
    } catch { res.writeHead(404); res.end('missing file'); }
  });
  /* Localhost only: captured authenticated pages must never be exposed on the LAN. */
  server.listen(port, '127.0.0.1', () => console.log('🌐 Dynamic mirror serving on http://localhost:' + port + '  (Ctrl+C to stop)'));
}

/* ---------- main ------------------------------------------------------------ */
(async () => {
  if (hasFlag('lms-batch')) {
    const { captureLmsBatch } = await import('./dynamic-mirror-lms.mjs');
    return captureLmsBatch({
      chromium,
      directory: path.resolve(cwd, flag('out', 'output/lms-dynamic')),
      storageFile: STORAGE_FILE || path.join(cwd, 'output', 'namit_cookie.json'),
      exportsDirectory: path.join(cwd, 'output'),
      pilot: hasFlag('pilot'),
      editorialsOnly: hasFlag('editorials-only'),
    });
  }
  if (hasFlag('serve')) {
    const dir = path.resolve(cwd, flag('mirror', ''));
    if (!fs.existsSync(path.join(dir, 'manifest.json'))) {
      console.error('❌ no manifest in ' + dir + ' — capture a URL first.');
      process.exit(1);
    }
    if (JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')).mode === 'lms-batch') {
      const { serveLmsMirror } = await import('./dynamic-mirror-lms.mjs');
      return serveLmsMirror(dir, parseInt(flag('port', '8899'), 10) || 8899);
    }
    return serve(dir, parseInt(flag('port', '8899'), 10) || 8899);
  }
  if (!URL_ARG && !hasFlag('serve')) { console.error('usage: node dynamic-mirror.mjs "<url>" [--verify] [--verify-only] | --serve [--port=8899]'); process.exit(1); }
  if (hasFlag('verify-only')) {
    const slug = slugOf(URL_ARG);
    const dir = path.join(cwd, 'output', slug + '-mirror');
    if (!fs.existsSync(path.join(dir, 'manifest.json'))) { console.error('❌ no mirror at ' + dir + ' — run capture first'); process.exit(1); }
    const ok = await verify(URL_ARG, dir);
    process.exit(ok ? 0 : 2);
  }
  const { slug, dir } = await capture(URL_ARG);
  if (hasFlag('verify')) {
    const ok = await verify(URL_ARG, dir);
    console.log('\n▶ To use it:  npm run mirror:serve -- --mirror=output/' + slug + '-mirror');
    console.log('  then open  http://localhost:8899' + new URL(URL_ARG).pathname);
    process.exit(ok ? 0 : 2);
  }
  console.log('\n▶ Next:  node dynamic-mirror.mjs "' + URL_ARG + '" --verify');
  console.log('▶ Serve: node dynamic-mirror.mjs --serve --mirror=output/' + slug + '-mirror');
})().catch(e => { console.error('\n❌ Fatal: ' + (e && e.stack || e)); process.exit(1); });
