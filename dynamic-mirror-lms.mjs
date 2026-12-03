// BMSCE LMS capture and replay for dynamic-mirror.mjs --lms-batch.
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { createHash, randomInt } from 'node:crypto';
import { createMirrorPrivacy, readMirrorIdentity } from './dynamic-mirror-privacy.mjs';

const origin = 'https://lms.bmsce.in';
const host = new URL(origin).hostname;
const cdn = new Set(['cdn.jsdelivr.net', 'fonts.googleapis.com', 'fonts.gstatic.com']);
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const readJSON = name => JSON.parse(fs.readFileSync(name, 'utf8'));
const home = '/courses/competitive-coding';

function requestKey(raw) {
  const url = new URL(raw, origin);
  url.hash = '';
  url.searchParams.delete('_rsc');
  url.searchParams.sort();
  return url.href;
}

function entriesFromExports(directory) {
  const read = name => readJSON(path.join(directory, name + '.json'));
  const courses = read('lms-course-urls').courses;
  const competitive = read('lms-competitive-coding-questions').questions;
  const bank = read('lms-all-problems').problems;
  const pages = new Map();
  const add = (url, title, status = 'pending') => {
    if (new URL(url).origin !== origin) return;
    const key = requestKey(url);
    if (!pages.has(key)) pages.set(key, { url: key, title, status });
  };
  const addProblem = (question, link, restricted = false) => {
    const title = question.title;
    const page = new URL(question.urls.page);
    if (link) page.search = new URL(link).search;
    const solve = new URL(page);
    solve.pathname += '/solve';
    const editorial = new URL(page);
    editorial.searchParams.set('tab', 'editorial');
    const status = restricted ? 'access-denied' : 'pending';
    add(page.href, title, status);
    add(solve.href, 'Solve · ' + title, status);
    if (question.details?.hasEditorial) add(editorial.href, 'Editorial · ' + title);
  };
  for (const course of courses.filter(c => c.slug === 'competitive-coding')) {
    for (const page of course.pages) add(page.url, page.headings?.join(' · ') || course.title);
  }
  for (const question of competitive) {
    const link = question.discoveredLinks.find(url => new URL(url).searchParams.has('courseId'));
    addProblem(question, link);
  }
  add(origin + '/courses', 'Courses');
  add(origin + '/problems', 'Assigned Problems');
  for (const course of courses.filter(c => c.slug !== 'competitive-coding')) {
    for (const page of course.pages) add(page.url, page.headings?.join(' · ') || course.title);
  }
  for (const question of bank) {
    addProblem(question, null, /HTTP (401|403)\b/.test(question.detailError || ''));
  }
  return pages;
}

function allowedApi(pathname) {
  return pathname === '/api/auth/session' ||
    /^\/api\/problems(?:\/[^/]+(?:\/(?:editorial|visual))?)?$/.test(pathname) ||
    /^\/api\/quizzes\/[^/]+$/.test(pathname) ||
    pathname === '/api/feature-flags/check-batch' ||
    ['/api/me/arena-hud', '/api/me/sprint', '/api/problems/roadmap-marks'].includes(pathname);
}

function permittedRequest(request) {
  if (!['GET', 'HEAD'].includes(request.method())) return false;
  const url = new URL(request.url());
  if (url.username || url.password || [...url.searchParams.keys()].some(key => /token|secret|signature|^x-amz-/i.test(key))) return false;
  if (cdn.has(url.hostname) && url.protocol === 'https:') {
    return ['script', 'stylesheet', 'font', 'image', 'fetch', 'xhr', 'other'].includes(request.resourceType());
  }
  if (url.origin !== origin || url.searchParams.has('_rsc')) return false;
  if (request.resourceType() === 'media' || /\/(?:stream|playback)\b/.test(url.pathname)) return false;
  return !url.pathname.startsWith('/api/') || allowedApi(url.pathname);
}

function cleanJSON(body, pathname) {
  const input = JSON.parse(body.toString('utf8'));
  if (pathname === '/api/auth/session') {
    if (!input.user) return Buffer.from('{}');
    const user = Object.fromEntries(['id', 'role', 'customRoleName', 'firstName', 'lastName', 'displayName', 'avatar']
      .filter(key => key in input.user).map(key => [key, input.user[key]]));
    return Buffer.from(JSON.stringify({ user, expires: input.expires }));
  }
  if (pathname.endsWith('/editorial') && input.requiresAcknowledgement) {
    return Buffer.from(JSON.stringify({ enabled: input.enabled, requiresAcknowledgement: true }));
  }
  return Buffer.from(JSON.stringify(input, (field, value) => {
    if (/^(?:credentialVersion|sessionToken|accessToken|refreshToken|csrfToken|correctAnswer|correctOption|correctOptions|isCorrect|downloadUrl|videoUrl)$/i.test(field)) return undefined;
    if (field === 'testCases' && Array.isArray(value)) return value.filter(test => test?.type === 'PUBLIC');
    return value;
  }));
}

export async function captureLmsBatch({ chromium, directory, storageFile, exportsDirectory, pilot, editorialsOnly }) {
  const manifestFile = path.join(directory, 'manifest.json');
  const source = readJSON(storageFile);
  const storageState = {
    cookies: source.cookies.filter(cookie => cookie.domain.replace(/^\./, '') === host),
    origins: source.origins.filter(entry => entry.origin === origin),
  };
  const secrets = storageState.cookies.filter(cookie => /session|csrf|token/i.test(cookie.name))
    .map(cookie => cookie.value).filter(value => value?.length > 10);
  const requested = entriesFromExports(exportsDirectory);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(directory, 'assets'), { recursive: true });
  const prior = fs.existsSync(manifestFile) ? readJSON(manifestFile) : {};
  if (prior.mode && prior.mode !== 'lms-batch') throw new Error('Choose a directory dedicated to the LMS mirror.');
  const manifest = {
    mode: 'lms-batch',
    origin,
    startPath: home,
    entries: prior.entries || {},
    pages: Object.fromEntries([...requested].map(([url, record]) => [
      url, prior.pages?.[url]?.status === 'captured' ? prior.pages[url] : record,
    ])),
  };
  const save = () => {
    manifest.updatedAt = new Date().toISOString();
    const temporary = manifestFile + '.tmp-' + process.pid;
    fs.writeFileSync(temporary, JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(temporary, manifestFile);
  };
  save();
  const writeAsset = (key, status, type, body) => {
    const digest = createHash('sha256').update(body).digest('hex');
    const file = 'assets/' + digest;
    try { fs.writeFileSync(path.join(directory, file), body, { flag: 'wx' }); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    const entry = { file, status, contentType: type };
    manifest.entries[key] = entry;
    return entry;
  };
  const restore = async (route, entry) => {
    const extra = new URL(route.request().url()).origin === origin ? {} : { 'access-control-allow-origin': '*' };
    try { await route.fulfill({ status: entry.status, contentType: entry.contentType, path: path.join(directory, entry.file), headers: extra }); }
    catch { await route.abort().catch(() => {}); }
  };
  const captureResponse = async response => {
    const request = response.request();
    if (!permittedRequest(request) || request.method() !== 'GET' || response.status() !== 200) return;
    const key = requestKey(response.url());
    const url = new URL(key);
    const type = response.headers()['content-type'] || 'application/octet-stream';
    if (manifest.entries[key] || /^text\/x-component|^video\/|^audio\//i.test(type)) return;
    if (request.resourceType() === 'document' && !requested.has(key)) return;
    if (Number(response.headers()['content-length']) > 12 * 1024 * 1024) return;
    try {
      const body = await response.body();
      if (!body.length || body.length > 12 * 1024 * 1024 || secrets.some(secret => body.includes(secret))) return;
      const asset = url.pathname.startsWith('/api/') && type.includes('json') ? cleanJSON(body, url.pathname) : body;
      writeAsset(key, response.status(), type, asset);
    } catch { /* requests canceled by a navigation or a non-JSON response */ }
  };

  const browser = await chromium.launch({ headless: true, timeout: 30000 });
  try {
    const context = await browser.newContext({ storageState, viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
    await context.route('**/*', route => {
      const request = route.request();
      if (!permittedRequest(request)) return route.abort();
      const url = new URL(request.url());
      const cached = manifest.entries[requestKey(request.url())];
      if (cached && (url.pathname.startsWith('/_next/static/') || cdn.has(url.hostname))) return restore(route, cached);
      return route.continue();
    });

    let todo = Object.values(manifest.pages).filter(record => record.status === 'pending');
    if (editorialsOnly) todo = [];
    if (pilot) {
      const overview = manifest.pages[origin + home];
      const sample = todo.filter(record => new URL(record.url).pathname.includes('os26-32-follow-the-fat-chain')).slice(0, 3);
      todo = [overview, ...sample].filter(record => record?.status === 'pending');
    }
    console.log(`LMS mirror: ${todo.length} routes queued (${Object.keys(manifest.pages).length} in the manifest)`);
    const workers = await Promise.all(Array.from({ length: Math.min(4, todo.length) }, () => context.newPage()));
    let next = 0;
    let completed = 0;
    await Promise.all(workers.map(async page => {
      const pending = new Set();
      page.on('response', response => {
        const task = captureResponse(response).finally(() => pending.delete(task));
        pending.add(task);
      });
      while (next < todo.length) {
        const record = todo[next++];
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            const response = await page.goto(record.url, { waitUntil: 'domcontentloaded', timeout: 26000 });
            if ([401, 403].includes(response?.status())) {
              record.status = 'access-denied';
              break;
            }
            if (response?.status() !== 200 || new URL(page.url()).pathname !== new URL(record.url).pathname) {
              throw new Error(`navigation returned ${response?.status() || 'no document'}`);
            }
            const main = page.locator('main').first();
            await main.waitFor({ timeout: 9500 });
            await pause(720);
            await page.evaluate(() => {
              const scroller = document.scrollingElement;
              if (scroller && scroller.scrollHeight > innerHeight) {
                scroller.scrollTop = Math.min(innerHeight, scroller.scrollHeight);
                requestAnimationFrame(() => { scroller.scrollTop = 0; });
              }
            });
            await Promise.race([Promise.allSettled([...pending]), pause(2200)]);
            const key = requestKey(record.url);
            if (!manifest.entries[key]) await captureResponse(response);
            if (!manifest.entries[key]) throw new Error('document did not pass capture checks');
            record.status = 'captured';
            record.label = await main.locator('h1').first().textContent({ timeout: 1400 }).catch(() => null);
            break;
          } catch (error) {
            if (attempt === 0) await pause(900);
            else {
              record.status = 'failed';
              record.error = error.message.split('\n')[0];
            }
          }
        }
        completed++;
        if (completed % 5 === 0 || completed === todo.length || pilot) {
          save();
          console.log(`Captured wave ${completed}/${todo.length}, ${Object.keys(manifest.entries).length} resources`);
        }
      }
      await page.close();
    }));
    if (!pilot) {
      const bank = readJSON(path.join(exportsDirectory, 'lms-all-problems.json')).problems;
      const needsEditorial = bank.filter(record => record.details?.hasEditorial).map(record =>
        origin + '/api/problems/' + encodeURIComponent(record.details.id) + '/editorial');
      const uncaptured = [...new Set(needsEditorial)].filter(url => !manifest.entries[url]);
      const editorials = { requested: needsEditorial.length, unavailable: 0, failed: 0 };
      let index = 0;
      if (uncaptured.length) console.log(`Filling ${uncaptured.length} editorial responses requested by the LMS pages`);
      await Promise.all(Array.from({ length: Math.min(4, uncaptured.length) }, async () => {
        while (index < uncaptured.length) {
          const url = uncaptured[index++];
          let response;
          try {
            response = await context.request.get(url, { timeout: 18000, maxRedirects: 0 });
            if (!response.ok()) {
              if ([401, 403, 404].includes(response.status())) editorials.unavailable++;
              else editorials.failed++;
              continue;
            }
            const body = await response.body();
            if (secrets.some(secret => body.includes(secret))) {
              editorials.unavailable++;
              continue;
            }
            const type = response.headers()['content-type'] || 'application/json';
            writeAsset(url, 200, type, cleanJSON(body, new URL(url).pathname));
          } catch {
            editorials.failed++;
          } finally {
            await response?.dispose();
          }
        }
      }));
      editorials.saved = needsEditorial.filter(url => manifest.entries[url]).length;
      manifest.editorials = editorials;
      console.log('LMS editorial response totals: ' + JSON.stringify(editorials));
    }
    save();
    const totals = Object.values(manifest.pages).reduce((counts, record) => {
      counts[record.status] = (counts[record.status] || 0) + 1;
      return counts;
    }, {});
    console.log('LMS mirror route totals: ' + JSON.stringify(totals));
    if (totals.failed) process.exitCode = 2;
  } finally {
    await browser.close();
  }
}

const escape = value => String(value).replace(/[&<>"']/g, char => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]
));

function variants(url) {
  const keys = [requestKey(url.href)];
  const simplified = new URL(url);
  simplified.searchParams.delete('returnTo');
  keys.push(requestKey(simplified));
  simplified.searchParams.delete('courseId');
  keys.push(requestKey(simplified));
  if (simplified.pathname.length > 1 && simplified.pathname.endsWith('/')) {
    simplified.pathname = simplified.pathname.replace(/\/+$/, '');
    keys.push(requestKey(simplified));
  }
  return [...new Set(keys)];
}

function solvePath(url) {
  return new URL(url, origin).pathname.replace(/\/+$/, '');
}

function availableSolves(manifest) {
  const candidates = Object.values(manifest.pages).filter(page =>
    page.status === 'captured' && /^\/problems\/[^/]+\/solve$/.test(solvePath(page.url)));
  const byPath = new Map();
  for (const page of candidates) {
    const url = new URL(page.url);
    if (!byPath.has(url.pathname) || !url.search) byPath.set(url.pathname, page);
  }
  return [...byPath.values()].map(page => ({
    title: page.title.replace(/^Solve · /, ''),
    href: localPath(page.url),
  }));
}

function localPath(raw) {
  const url = new URL(raw, origin);
  return url.pathname + url.search;
}

function solveBarData(solves, source, record) {
  const currentPath = solvePath(source);
  const current = solves.findIndex(question => solvePath(question.href) === currentPath);
  const questions = solves.slice();
  if (current >= 0) questions[current] = { ...questions[current], href: localPath(record.url) };
  return {
    current,
    title: record.title.replace(/^Solve · /, ''),
    questions,
  };
}

function dashboard(manifest, solveCount) {
  const courses = Object.values(manifest.pages).filter(page =>
    page.status === 'captured' && /^\/courses\/[^/]+$/.test(new URL(page.url).pathname));
  const courseLinks = courses.map(page =>
    '<li><a href="' + escape(localPath(page.url)) + '">' + escape(page.title.split(' · ')[0]) + '</a></li>').join('');
  return '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>BMSCE LMS local dashboard</title><link rel="stylesheet" href="/_mirror/privacy.css">' +
    '<body class="mirror-dashboard"><header><h1>BMSCE LMS</h1><p>Local practice mirror</p>' +
    '<nav aria-label="Dashboard"><a href="/courses">Courses</a><a href="/problems">Assigned Problems</a>' +
    '<a href="/_mirror/index">All archived pages</a>' +
    (solveCount ? '<a href="/_mirror/random">Start random practice</a>' : '') +
    '</nav></header><main><h2>Course pages</h2><ul>' + courseLinks + '</ul></main></body></html>';
}

export function createLmsMirrorHandler(directory) {
  const manifestFile = path.join(directory, 'manifest.json');
  let manifest = readJSON(manifestFile);
  let modified = fs.statSync(manifestFile).mtimeMs;
  let solves = availableSolves(manifest);
  let privacy = createMirrorPrivacy(readMirrorIdentity(directory, manifest));
  const policy = "default-src 'self' data: blob:; script-src 'self' 'unsafe-inline' 'unsafe-eval' blob:; style-src 'self' 'unsafe-inline'; connect-src 'self'; worker-src 'self' blob:; frame-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'";
  const solveBarFiles = {
    '/_mirror/privacy.css': { name: './dynamic-mirror-privacy.css', type: 'text/css; charset=utf-8' },
    '/_mirror/solve-nav.css': { name: './dynamic-mirror-solve-nav.css', type: 'text/css; charset=utf-8' },
    '/_mirror/solve-nav.js': { name: './dynamic-mirror-solve-nav.js', type: 'text/javascript; charset=utf-8' },
  };
  return (request, requestURL = new URL(request.url)) => {
    const headers = { 'content-security-policy': policy, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' };
    const send = (status, type, body) => new Response(request.method === 'HEAD' ? null : body, {
      status, headers: { ...headers, 'content-type': type },
    });
    const redirect = location => new Response(null, { status: 302, headers: { ...headers, location } });
    if (!['GET', 'HEAD'].includes(request.method)) return send(405, 'application/json', '{"error":"Live LMS actions are unavailable in the mirror."}');
    try {
      const latest = fs.statSync(manifestFile).mtimeMs;
      if (latest !== modified) {
        manifest = readJSON(manifestFile);
        modified = latest;
        solves = availableSolves(manifest);
        privacy = createMirrorPrivacy(readMirrorIdentity(directory, manifest));
      }
      const url = new URL(origin);
      url.pathname = requestURL.pathname;
      url.search = requestURL.search;
      const publicOrigin = requestURL.origin;
      if (Object.hasOwn(solveBarFiles, url.pathname)) {
        const asset = solveBarFiles[url.pathname];
        return send(200, asset.type, fs.readFileSync(new URL(asset.name, import.meta.url)));
      }
      if (url.pathname === '/') {
        return redirect('/dashboard');
      }
      if (url.pathname === '/_mirror/random') {
        const question = solves.length ? solves[randomInt(solves.length)] : null;
        return redirect(question?.href || '/dashboard');
      }
      if (/^\/profile(?:\/|$)/.test(url.pathname)) return send(404, 'text/plain; charset=utf-8', 'Profile unavailable in the local mirror.');
      if (url.pathname === '/dashboard' && !request.headers.has('rsc') && !url.searchParams.has('_rsc')) {
        return send(200, 'text/html; charset=utf-8', dashboard(manifest, solves.length));
      }
      if (url.pathname === '/_mirror/index') {
        const rows = Object.values(manifest.pages).map(record => {
          const url = new URL(record.url);
          return '<li><a href="' + escape(url.pathname + url.search) + '">' + escape(record.title) + '</a> · ' +
            escape(record.status) + '</li>';
        }).join('');
        return send(200, 'text/html; charset=utf-8', '<!doctype html><meta charset="utf-8"><title>LMS dynamic mirror</title><h1>LMS dynamic mirror</h1><ul>' + rows + '</ul>');
      }
      if (request.headers.has('rsc') || url.searchParams.has('_rsc')) {
        // Next.js falls back to a normal document load when an RSC request
        // gets HTML. That uses the complete captured page for this URL.
        return send(200, 'text/html; charset=utf-8', '<!doctype html>');
      }
      const external = url.pathname.match(/^\/_mirror\/external\/([^/]+)(\/.*)$/);
      const source = external && cdn.has(external[1])
        ? new URL('https://' + external[1] + external[2] + url.search) : url;
      const keys = variants(source);
      const hit = keys.map(key => manifest.entries[key]).find(Boolean);
      if (!hit) {
        if (url.pathname === '/api/notifications') return send(200, 'application/json', '{"notifications":[],"unreadCount":0}');
        if (url.pathname.startsWith('/api/')) return send(404, 'application/json', '{}');
        const restricted = keys.some(key => manifest.pages[key]?.status === 'access-denied');
        const message = restricted ? 'The LMS restricted access to this page.' : 'This route is unavailable in the local mirror.';
        return send(restricted ? 403 : 404, 'text/html; charset=utf-8', '<!doctype html><h1>' + message + '</h1><p><a href="/_mirror/index">Mirror index</a></p>');
      }
      if (!/^assets\/[a-f0-9]{64}$/.test(hit.file)) return send(404, 'text/plain', 'Resource unavailable');
      let body = fs.readFileSync(path.join(directory, hit.file));
      if (/\b(?:html|javascript|css|json)\b/i.test(hit.contentType)) {
        let content = body.toString('utf8').replaceAll(origin, publicOrigin);
        for (const host of cdn) {
          content = content.replaceAll('https://' + host, publicOrigin + '/_mirror/external/' + host);
        }
        if (url.pathname === '/api/auth/session') content = privacy.session(content);
        else if (/\b(?:html|json)\b/i.test(hit.contentType)) content = privacy.text(content);
        if (hit.contentType.includes('text/html')) {
          content = content.replace('</head>', '<link rel="stylesheet" href="/_mirror/privacy.css"></head>');
        }
        if (hit.contentType.includes('text/html') && /^\/problems\/[^/]+\/solve$/.test(solvePath(url))) {
          const record = keys.map(key => manifest.pages[key]).find(page => page?.status === 'captured');
          if (record) {
            const data = solveBarData(solves, url, record);
            if (data.current >= 0) {
              const json = JSON.stringify(data).replaceAll('<', '\\u003c');
              const extras = '<link rel="stylesheet" href="/_mirror/solve-nav.css">' +
                '<script type="application/json" id="mirror-solve-nav-data">' + json + '</script>' +
                '<script src="/_mirror/solve-nav.js" defer></script>';
              content = content.replace('</head>', () => extras + '</head>');
            }
          }
        }
        body = content;
      }
      return send(hit.status, hit.contentType, body);
    } catch {
      return send(500, 'text/plain; charset=utf-8', 'Could not read local mirror data.');
    }
  };
}

export function serveLmsMirror(directory, port) {
  const handle = createLmsMirrorHandler(directory);
  const local = 'http://127.0.0.1:' + port;
  const server = http.createServer(async (request, response) => {
    try {
      const url = new URL(request.url, local);
      if (url.origin !== local) {
        response.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
        return response.end('Invalid request URL.');
      }
      const result = handle({ method: request.method, headers: new Headers(request.headers) }, url);
      response.writeHead(result.status, Object.fromEntries(result.headers));
      response.end(result.body ? Buffer.from(await result.arrayBuffer()) : undefined);
    } catch {
      if (!response.headersSent) response.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
      response.end('Could not read local mirror data.');
    }
  });
  server.listen(port, '127.0.0.1', () => console.log(`LMS dynamic mirror ready at ${local}/ (${local}/_mirror/index lists all routes)`));
}
