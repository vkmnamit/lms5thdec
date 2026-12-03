import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import nodeHandler, { handleVercelPreview } from '../api/mirror.mjs';

const site = 'https://preview.example.test';
const dispatch = (route, method) => handleVercelPreview(new Request(new URL(route, site), { method }));
const vercelConfig = JSON.parse(fs.readFileSync(new URL('../vercel.json', import.meta.url), 'utf8'));

test('Vercel routes course and problem URLs through the mirror function', async () => {
  const paths = [
    ['/courses/:coursePath*', '/courses/competitive-coding'],
    ['/courses/:coursePath*', '/courses/competitive-coding/lessons'],
    ['/problems/:problemPath*', '/problems/os26-32-follow-the-fat-chain/solve'],
  ];

  for (const [source, path] of paths) {
    const rewrite = vercelConfig.rewrites.find(route => route.source === source);
    assert.ok(rewrite, `Missing Vercel rewrite for ${source}`);
    const prefix = source.slice(0, source.indexOf('/:'));
    const suffix = path.slice(prefix.length + 1);
    const destination = rewrite.destination.replace(source.slice(source.indexOf(':')), suffix);
    const response = handleVercelPreview(new Request(new URL(destination, site)));
    assert.equal(response.status, 200, path);
  }
});

test('Vercel route capture parameters do not affect mirrored page lookup', async () => {
  const course = dispatch('/courses/competitive-coding?coursePath=competitive-coding');
  assert.equal(course.status, 200);
  assert.match(await course.text(), /Competitive Coding/);

  const problem = dispatch(
    '/problems/os26-32-follow-the-fat-chain/solve?problemPath=os26-32-follow-the-fat-chain&courseId=cmukqulxo07b92iuftcmscwzy',
  );
  assert.equal(problem.status, 200);
  assert.match(await problem.text(), /Follow the FAT Chain/);
});

test('Node adapter joins wildcard rewrite path segments', async () => {
  const repeatedQuery = dispatch(
    '/api/mirror?__lms_replay_path=%2Fcourses&__lms_replay_path=competitive-coding',
  );
  assert.equal(repeatedQuery.status, 200);
  assert.match(await repeatedQuery.text(), /Competitive Coding/);

  for (const url of [
    '/api/mirror',
    '/api/mirror?__lms_replay_path=%2Fcourses',
  ]) {
    let status;
    let body;
    await nodeHandler({
      method: 'GET',
      url,
      query: { __lms_replay_path: ['/courses', 'competitive-coding'] },
      headers: { host: 'preview.example.test' },
    }, {
      writeHead(code) { status = code; },
      end(value) { body = value; },
    });

    assert.equal(status, 200);
    assert.match(body.toString(), /Competitive Coding/);
  }
});

test('Vercel opens the dashboard and solve pages without a password', async () => {
  const root = dispatch('/api/mirror?__lms_replay_path=%2F');
  assert.equal(root.status, 302);
  assert.equal(root.headers.get('location'), '/dashboard');

  const dashboard = dispatch('/dashboard');
  assert.equal(dashboard.status, 200);
  assert.match(await dashboard.text(), /Start random practice/);
  assert.equal(dashboard.headers.get('www-authenticate'), null);
  assert.match(dashboard.headers.get('cache-control'), /no-store/);

  let nodeStatus, nodeBody;
  await nodeHandler({
    method: 'GET', url: '/api/mirror', query: { __lms_replay_path: '/dashboard' },
    headers: { host: 'preview.example.test' },
  }, {
    writeHead(status) { nodeStatus = status; },
    end(body) { nodeBody = body; },
  });
  assert.equal(nodeStatus, 200);
  assert.match(nodeBody.toString(), /Start random practice/);

  const assets = dispatch('/api/mirror?__lms_replay_path=%2F_mirror%2Fsolve-nav.js');
  assert.equal(assets.status, 200);
  assert.match(await assets.text(), /sessionStorage/);

  const dataDirectory = fileURLToPath(new URL('../mirror-data/', import.meta.url));
  const manifest = JSON.parse(fs.readFileSync(path.join(dataDirectory, 'manifest.json'), 'utf8'));
  const solve = Object.values(manifest.pages).find(page => page.status === 'captured' &&
    new URL(page.url).pathname.endsWith('/solve') && new URL(page.url).searchParams.has('courseId'));
  const original = new URL(solve.url);
  const rewrite = new URL('/api/mirror' + original.search, site);
  rewrite.searchParams.set('__lms_replay_path', original.pathname);
  const question = handleVercelPreview(new Request(rewrite));
  assert.equal(question.status, 200);
  const html = await question.text();
  assert.match(html, /mirror-solve-nav-data/);
  assert(!html.includes('http://127.0.0.1'));

  const script = Object.entries(manifest.entries).find(([, entry]) =>
    entry.contentType.includes('javascript') &&
    fs.readFileSync(path.join(dataDirectory, entry.file), 'utf8').includes('https://cdn.jsdelivr.net/'));
  const servedScript = await dispatch(new URL(script[0]).pathname).text();
  assert(servedScript.includes(site + '/_mirror/external/cdn.jsdelivr.net/'));

  const random = dispatch('/_mirror/random');
  assert.equal(random.status, 302);
  assert.match(random.headers.get('location'), /^\/problems\/[^/]+\/solve/);
  assert.equal(dispatch('/profile').status, 404);
  assert.equal(dispatch('/mirror-data/manifest.json').status, 404);
  assert.equal(await dispatch('/dashboard', 'HEAD').text(), '');
});
