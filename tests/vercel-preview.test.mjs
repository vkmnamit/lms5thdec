import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import nodeHandler, { handleVercelPreview } from '../api/mirror.mjs';

const site = 'https://preview.example.test';
const dispatch = (route, headers, method) => handleVercelPreview(new Request(new URL(route, site), { headers, method }));

test('Vercel preview fails closed and serves the mirror only after authentication', async t => {
  const originalPassword = process.env.LMS_PREVIEW_PASSWORD;
  t.after(() => {
    if (originalPassword === undefined) delete process.env.LMS_PREVIEW_PASSWORD;
    else process.env.LMS_PREVIEW_PASSWORD = originalPassword;
  });

  delete process.env.LMS_PREVIEW_PASSWORD;
  assert.equal(dispatch('/dashboard').status, 503);
  assert.equal(dispatch('/api/mirror?__lms_replay_path=%2F_mirror%2Fsolve-nav.js').status, 503);

  const password = randomBytes(24).toString('hex');
  process.env.LMS_PREVIEW_PASSWORD = password;
  const authorization = 'Basic ' + Buffer.from('preview:' + password).toString('base64');
  const valid = { authorization };
  const denied = dispatch('/api/mirror?__lms_replay_path=%2Fdashboard', { authorization: 'Basic d3Jvbmc6d3Jvbmc=' });
  assert.equal(denied.status, 401);
  assert.match(denied.headers.get('www-authenticate'), /^Basic /);
  assert.equal(dispatch('/_mirror/solve-nav.js').status, 401);

  const root = dispatch('/api/mirror?__lms_replay_path=%2F', valid);
  assert.equal(root.status, 302);
  assert.equal(root.headers.get('location'), '/dashboard');

  const dashboard = dispatch('/dashboard', valid);
  assert.equal(dashboard.status, 200);
  assert.match(await dashboard.text(), /Start random practice/);
  assert.match(dashboard.headers.get('cache-control'), /private, no-store/);

  let nodeStatus, nodeBody;
  await nodeHandler({
    method: 'GET', url: '/api/mirror', query: { __lms_replay_path: '/dashboard' },
    headers: { host: 'preview.example.test', authorization },
  }, {
    writeHead(status) { nodeStatus = status; },
    end(body) { nodeBody = body; },
  });
  assert.equal(nodeStatus, 200);
  assert.match(nodeBody.toString(), /Start random practice/);

  const assets = dispatch('/api/mirror?__lms_replay_path=%2F_mirror%2Fsolve-nav.js', valid);
  assert.equal(assets.status, 200);
  assert.match(await assets.text(), /sessionStorage/);

  const dataDirectory = fileURLToPath(new URL('../mirror-data/', import.meta.url));
  const manifest = JSON.parse(fs.readFileSync(path.join(dataDirectory, 'manifest.json'), 'utf8'));
  const solve = Object.values(manifest.pages).find(page => page.status === 'captured' &&
    new URL(page.url).pathname.endsWith('/solve') && new URL(page.url).searchParams.has('courseId'));
  const original = new URL(solve.url);
  const rewrite = new URL('/api/mirror' + original.search, site);
  rewrite.searchParams.set('__lms_replay_path', original.pathname);
  const question = handleVercelPreview(new Request(rewrite, { headers: valid }));
  assert.equal(question.status, 200);
  const html = await question.text();
  assert.match(html, /mirror-solve-nav-data/);
  assert(!html.includes('http://127.0.0.1'));

  const script = Object.entries(manifest.entries).find(([, entry]) =>
    entry.contentType.includes('javascript') &&
    fs.readFileSync(path.join(dataDirectory, entry.file), 'utf8').includes('https://cdn.jsdelivr.net/'));
  const servedScript = await dispatch(new URL(script[0]).pathname, valid).text();
  assert(servedScript.includes(site + '/_mirror/external/cdn.jsdelivr.net/'));

  const random = dispatch('/_mirror/random', valid);
  assert.equal(random.status, 302);
  assert.match(random.headers.get('location'), /^\/problems\/[^/]+\/solve/);
  assert.equal(dispatch('/profile', valid).status, 404);
  assert.equal(dispatch('/mirror-data/manifest.json', valid).status, 404);
  assert.equal(await dispatch('/dashboard', valid, 'HEAD').text(), '');
});
