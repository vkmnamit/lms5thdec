#!/usr/bin/env node
// Builds a local reader from the authenticated course pages and problem exports.
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const origin = 'https://lms.bmsce.in';
const output = fileURLToPath(new URL('./output/', import.meta.url));
const archive = path.join(output, 'lms-offline');
const retryCourses = process.argv.includes('--retry-courses');
const previous = retryCourses ? JSON.parse(await fs.readFile(path.join(archive, 'manifest.json'), 'utf8')) : null;
const read = async name => JSON.parse(await fs.readFile(path.join(output, name), 'utf8'));
const [catalog, bank, competitive, state] = await Promise.all([
  read('lms-course-urls.json'), read('lms-all-problems.json'),
  read('lms-competitive-coding-questions.json'), read('namit_cookie.json'),
]);
const competition = new Map(competitive.questions.map(question => [question.slug, question]));
const questions = new Map(bank.problems.map(question => [question.slug, question]));
for (const [slug, question] of competition) {
  questions.set(slug, { ...questions.get(slug), ...question });
}
const coursePages = catalog.courses.flatMap(course => course.pages.map(page => ({ ...page, course })));
const indexFile = 'index.html';
const bankFile = 'problems/index.html';
const routes = new Map([['/courses', indexFile], ['/problems', bankFile]]);

function pageFile(url) {
  const pathname = new URL(url).pathname.replace(/^\/+|\/+$/g, '');
  if (!pathname || pathname.split('/').some(segment => !/^[a-zA-Z0-9_-]+$/.test(segment))) {
    throw new Error('Unsupported archive path');
  }
  return pathname + '/index.html';
}

for (const page of coursePages) routes.set(new URL(page.url).pathname, pageFile(page.url));
for (const question of questions.values()) {
  const pathname = new URL(question.urls.page).pathname;
  question.file = pageFile(question.urls.page);
  question.solveFile = pageFile(question.urls.solve);
  question.editorialFile = question.details?.hasEditorial ? pathname.slice(1) + '/editorial/index.html' : null;
  routes.set(pathname, question.file);
  routes.set(pathname + '/solve', question.solveFile);
  if (question.editorialFile) routes.set(pathname + '?tab=editorial', question.editorialFile);
}

const escape = text => String(text ?? '').replace(/[&<>"']/g, char =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
const relative = (from, to) => path.posix.relative(path.posix.dirname(from), to) || 'index.html';
const link = (url, text) => `<a href="${escape(url)}">${escape(text)}</a>`;
const pre = text => `<pre>${escape(text)}</pre>`;
const section = (title, html) => html ? `<section><h2>${escape(title)}</h2>${html}</section>` : '';
const list = items => items.length ? '<ul>' + items.map(item => '<li>' + item + '</li>').join('') + '</ul>' : '';
const fixed = text => `<div class="plain">${escape(text)}</div>`;

function destination(raw, from) {
  const url = new URL(raw);
  if (url.origin === origin) {
    const pathname = url.pathname.replace(/\/$/, '') || '/';
    const key = pathname + (url.searchParams.get('tab') === 'editorial' ? '?tab=editorial' : '');
    const target = routes.get(key) || routes.get(pathname);
    if (target) return relative(from, target) + url.hash;
  }
  return url.href;
}

async function write(file, value) {
  const target = path.join(archive, file);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, value);
}

async function document(file, title, content, source, navigation = []) {
  const nav = [
    [relative(file, indexFile), 'Courses'],
    [relative(file, bankFile), 'Problem bank'],
    ...navigation,
  ];
  await write(file, `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'">
<title>${escape(title)} | BMSCE offline archive</title><link rel="stylesheet" href="${relative(file, 'archive.css')}"></head>
<body><header><div class="shell"><p class="brand">BMSCE / Offline archive</p><nav aria-label="Archive">${nav.map(args => link(...args)).join('')}</nav></div></header>
<main class="shell"><h1>${escape(title)}</h1>${content}</main>
<footer class="shell">${source ? link(source, 'Open original in the LMS') : 'Local copy of your LMS course material'}</footer>
</body></html>
`);
}

// Only serialize content elements. LMS scripts, styles, forms and app chrome
// never enter the archive. Resources are resolved by Node after serialization.
function extractMarkup({ source = null, base, openMenu = false }) {
  const root = source === null
    ? document.querySelector('main')
    : new DOMParser().parseFromString(source, 'text/html').body;
  if (!root) return null;
  const allowed = new Set('address article aside blockquote br caption cite code dd details div dl dt em figcaption figure h1 h2 h3 h4 h5 h6 hr kbd li mark ol p pre q s samp section small span strong sub summary sup table tbody td th thead tr u ul var'.split(' '));
  const ignored = new Set('button form input link meta noscript script select style svg template textarea'.split(' '));
  const output = document.implementation.createHTMLDocument('');
  const references = [];
  const reference = (raw, type) => {
    if (!raw) return null;
    try {
      const url = new URL(raw, base);
      if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) return null;
      if ([...url.searchParams.keys()].some(key => /token|signature|secret|credential|^x-amz-/i.test(key))) return null;
      const key = `https://archive-reference.invalid/${references.length}`;
      references.push({ key, url: url.href, type });
      return key;
    } catch { return null; }
  };
  function copy(node, parent) {
    if (node.nodeType === 3) {
      parent.append(output.createTextNode(node.textContent));
      return;
    }
    if (node.nodeType !== 1) return;
    const tag = node.localName;
    if (ignored.has(tag) || node.hidden || node.getAttribute('aria-hidden') === 'true') return;
    if (source === null && (getComputedStyle(node).display === 'none' || getComputedStyle(node).visibility === 'hidden')) return;
    if (['video', 'audio', 'iframe', 'embed', 'object', 'canvas'].includes(tag)) {
      const label = { video: 'Watch the lesson video in the LMS', audio: 'Play the lesson audio in the LMS',
        iframe: 'Open embedded material in the LMS', embed: 'Open embedded material in the LMS',
        object: 'Open embedded material in the LMS', canvas: 'Open the interactive material in the LMS' }[tag];
      const href = reference(base, 'live');
      if (href) {
        const p = output.createElement('p');
        const a = output.createElement('a');
        a.setAttribute('href', href);
        a.textContent = label;
        p.append(a);
        parent.append(p);
      }
      return;
    }
    if (tag === 'img') {
      const src = reference(node.currentSrc || node.getAttribute('src'), 'image');
      if (!src) return;
      const img = output.createElement('img');
      img.setAttribute('src', src);
      img.setAttribute('alt', node.getAttribute('alt') || '');
      parent.append(img);
      return;
    }
    const href = tag === 'a' ? reference(node.getAttribute('href'), 'link') : null;
    const element = href || allowed.has(tag) ? output.createElement(tag) : parent;
    if (element !== parent) {
      if (href) element.setAttribute('href', href);
      if (node.id) element.id = node.id;
      for (const name of ['colspan', 'rowspan', 'start']) {
        if (/^\d+$/.test(node.getAttribute(name) || '')) element.setAttribute(name, node.getAttribute(name));
      }
      if (tag === 'details' && node.open) element.open = true;
      parent.append(element);
    }
    for (const child of node.childNodes) copy(child, element);
  }
  for (const child of root.childNodes) copy(child, output.body);
  if (openMenu) {
    for (const menu of document.querySelectorAll('[role="menu"]')) {
      if (!root.contains(menu)) copy(menu, output.body);
    }
  }
  return {
    html: output.body.innerHTML,
    references,
    headings: [...root.querySelectorAll('h1,h2')].map(h => h.textContent.trim()).filter(Boolean),
    textLength: root.textContent.trim().length,
    linkedMedia: [...root.querySelectorAll('video,audio,iframe,embed,object,canvas')].map(el => el.localName),
  };
}

const browser = await chromium.launch({ headless: true });
try {
  const context = await browser.newContext({
    storageState: {
      cookies: state.cookies.filter(cookie => cookie.domain.replace(/^\./, '') === new URL(origin).hostname),
      origins: state.origins.filter(entry => entry.origin === origin),
    },
    viewport: { width: 1440, height: 1000 },
    serviceWorkers: 'block',
  });
  await context.route('**/*', route => {
    const request = route.request();
    const url = new URL(request.url());
    const allow = url.origin === origin && ['GET', 'HEAD'].includes(request.method()) &&
      request.resourceType() !== 'media' && !/\/api\/lessons\/[^/]+\/stream/.test(url.pathname);
    return allow ? route.continue() : route.abort();
  });
  const parser = await context.newPage();
  const dashboard = await context.request.get(origin + '/dashboard', { maxRedirects: 0, timeout: 30000 });
  if (!dashboard.ok()) throw new Error('The saved session could not open the LMS dashboard.');
  await dashboard.dispose();

  const mediaTypes = new Map([
    ['image/png', 'png'], ['image/jpeg', 'jpg'], ['image/gif', 'gif'], ['image/webp', 'webp'],
    ['image/avif', 'avif'], ['application/pdf', 'pdf'],
  ]);
  const assets = new Map();
  const linkedAssets = new Set();
  async function fetchAsset(url) {
    if (new URL(url).origin !== origin) return null;
    let probe;
    let response;
    try {
      probe = await context.request.head(url, { timeout: 8000, maxRedirects: 0 });
      const headers = probe.headers();
      const type = headers['content-type']?.split(';')[0];
      const length = Number(headers['content-length']);
      const extension = mediaTypes.get(type);
      if (!probe.ok() || !extension || !length || length > 16 * 1024 * 1024) return null;
      response = await context.request.get(url, { timeout: 25000, maxRedirects: 0 });
      if (!response.ok() || response.headers()['content-type']?.split(';')[0] !== type) return null;
      const body = await response.body();
      if (body.length !== length) return null;
      const file = 'assets/' + createHash('sha256').update(body).digest('hex') + '.' + extension;
      await write(file, body);
      return file;
    } catch {
      return null;
    } finally {
      await probe?.dispose();
      await response?.dispose();
    }
  }

  async function markup(extracted, file) {
    const replacements = await Promise.all(extracted.references.map(async ({ key, url, type }) => {
      const parsed = new URL(url);
      const downloadable = type === 'image' || (/\.pdf$/i.test(parsed.pathname) && type === 'link');
      if (downloadable) {
        if (!assets.has(url)) assets.set(url, fetchAsset(url));
        const asset = await assets.get(url);
        if (asset) return { key, value: relative(file, asset) };
        linkedAssets.add(url);
        if (type === 'image') return { key, imageLink: url };
      }
      return { key, value: type === 'live' ? url : destination(url, file) };
    }));
    let html = extracted.html;
    for (const { key, value, imageLink } of replacements.reverse()) {
      if (imageLink) {
        html = html.replace(new RegExp(`<img src="${key}" alt="([^"]*)">`, 'g'),
          (_, alt) => link(imageLink, alt ? 'View image: ' + alt.replace(/&amp;/g, '&') : 'View original image'));
      } else {
        html = html.replaceAll('"' + key + '"', '"' + escape(value) + '"');
      }
    }
    return html;
  }

  async function render(text, format, base, file) {
    if (!text) return '';
    if (format?.toUpperCase() !== 'HTML' && !/^\s*<(?:article|p|div|h[1-6]|ul|ol)\b/i.test(text)) return fixed(text);
    const tree = await parser.evaluate(extractMarkup, { source: String(text), base });
    return markup(tree, file);
  }

  const pageResults = [];
  async function captureCourse(page, record) {
    const file = pageFile(record.url);
    const listedTitle = record.url === record.course.url
      ? record.course.title
      : record.headings?.find(heading => heading !== record.course.title) || record.course.title;
    const navigation = [[relative(file, pageFile(record.course.url)), record.course.title]];
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const response = await page.goto(record.url, { waitUntil: 'domcontentloaded', timeout: 25000 });
        if (!response?.ok() || new URL(page.url()).pathname !== new URL(record.url).pathname) {
          const status = response?.status();
          if (status >= 500 || status === 429) throw new Error(`HTTP ${status}`);
          await document(file, listedTitle, '<p>The LMS did not open this page during capture.</p>', record.url, navigation);
          return { url: record.url, file, status: 'unavailable', httpStatus: status };
        }
        const main = page.locator('main').first();
        await main.waitFor({ timeout: 12000 });
        await page.waitForTimeout(850);
        const more = main.getByRole('button', { name: 'More', exact: true }).filter({ visible: true }).first();
        const openMenu = await more.count() > 0 && await more.click({ timeout: 1600 }).then(() => true, () => false);
        const content = await page.evaluate(extractMarkup, { base: record.url, openMenu });
        if (!content?.textLength) throw new Error('Course content was empty');
        const title = record.url === record.course.url ? listedTitle
          : content.headings.find(heading => heading !== record.course.title) || listedTitle;
        await document(file, title, '<div class="captured">' + await markup(content, file) + '</div>', record.url, navigation);
        return { url: record.url, file, status: 'archived', images: content.references.filter(ref => ref.type === 'image').length,
          linkedMedia: content.linkedMedia };
      } catch (error) {
        if (attempt === 0) continue;
        await document(file, listedTitle, '<p>The LMS page could not be captured.</p>', record.url, navigation);
        return { url: record.url, file, status: 'failed', error: error.message.split('\n')[0] };
      }
    }
  }

  function questionNav(question, file) {
    const items = [[relative(file, question.file), 'Description'], [relative(file, question.solveFile), 'Practice']];
    if (question.editorialFile) items.push([relative(file, question.editorialFile), 'Editorial']);
    if (competition.has(question.slug)) items.unshift([relative(file, pageFile(competitive.course.url)), 'Competitive Coding']);
    return items;
  }

  async function questionBody(question, file) {
    const detail = question.details;
    const metadata = detail || question.metadata || question.listMetadata || {};
    const badges = [metadata.difficulty, metadata.timeLimit && metadata.timeLimit + ' s',
      metadata.memoryLimit && metadata.memoryLimit + ' MB', metadata.defaultPoints && metadata.defaultPoints + ' points'];
    let html = `<p class="metadata">${badges.filter(Boolean).map(escape).join(' · ')}</p>`;
    if (metadata.topics?.length) html += '<p>' + escape(metadata.topics.join(' · ')) + '</p>';
    if (!detail) return html + '<p>The LMS gave this session access to the listing only. Open the original to check its current availability.</p>';

    html += section('Problem statement', await render(detail.statement, detail.statementFormat, question.urls.page, file));
    html += section('Input format', await render(detail.inputFormat, null, question.urls.page, file));
    html += section('Output format', await render(detail.outputFormat, null, question.urls.page, file));
    html += section('Constraints', await render(detail.constraints, null, question.urls.page, file));
    const examples = [];
    for (const test of detail.testCases || []) {
      if (test.type !== 'PUBLIC') continue;
      examples.push(`<h3>Example ${examples.length + 1}</h3><div class="example"><div><h4>Input</h4>${pre(test.input)}</div>
<div><h4>Output</h4>${pre(test.expected)}</div></div>${await render(test.explanation, test.explanationFormat, question.urls.page, file)}`);
    }
    html += section('Examples', examples.join('') + await render(detail.sampleExplanation, null, question.urls.page, file));
    if (question.visual?.frames?.length) {
      const frames = question.visual.frames.map((frame, index) => `<details><summary>Step ${index + 1}</summary>${pre(JSON.stringify(frame, null, 2))}</details>`);
      html += section('Visualization steps', frames.join(''));
    }
    return html;
  }

  async function writeQuestion(question) {
    const description = await questionBody(question, question.file);
    const practice = await questionBody(question, question.solveFile);
    const editors = (question.details?.starterCodes || []).map(code =>
      `<details><summary>${escape(code.language)}</summary><label class="editor">Starter code<textarea aria-label="${escape(code.language)} starter code" spellcheck="false">\n${escape(code.code)}</textarea></label></details>`);
    const practiceContent = editors.length ? section('Scratch editor', editors.join('')) : '';
    await Promise.all([
      document(question.file, question.title, description, question.urls.page, questionNav(question, question.file)),
      document(question.solveFile, 'Practice · ' + question.title, practiceContent + practice, question.urls.solve, questionNav(question, question.solveFile)),
    ]);
  }

  async function captureEditorial(question) {
    const file = question.editorialFile;
    const source = new URL(question.urls.editorial);
    if (question.courseId) source.searchParams.set('courseId', question.courseId);
    const endpoint = new URL('/api/problems/' + encodeURIComponent(question.details.id) + '/editorial', origin);
    let status = 'unavailable';
    let content = '<p>The editorial is unavailable in this archive. Open the original in the LMS.</p>';
    for (let attempt = 0; attempt < 2; attempt++) {
      let response;
      try {
        response = await context.request.get(endpoint.href, { timeout: 20000, maxRedirects: 0 });
        if (response.status() === 429 || response.status() >= 500) throw new Error('Temporary response');
        if (response.ok()) {
          const body = await response.json();
          if (body.enabled && !body.requiresAcknowledgement && typeof body.editorial === 'string' && body.editorial.trim()) {
            content = await render(body.editorial, null, source.href, file);
            status = 'archived';
          } else if (body.requiresAcknowledgement) {
            status = 'requires-acknowledgement';
            content = '<p>The LMS requires an acknowledgement to view this editorial. Open the original page to continue.</p>';
          }
        }
        break;
      } catch {
        if (attempt === 1) status = 'failed';
      } finally {
        await response?.dispose();
      }
    }
    await document(file, 'Editorial · ' + question.title, content, source.href, questionNav(question, file));
    return { file, status };
  }

  async function pool(items, limit, run, label) {
    let next = 0;
    let completed = 0;
    await Promise.all(Array.from({ length: limit }, async (_, worker) => {
      for (;;) {
        const index = next++;
        if (index >= items.length) return;
        await run(items[index], worker, index);
        if (++completed % 10 === 0 || completed === items.length) console.log(`${label} ${completed}/${items.length}`);
      }
    }));
  }

  await fs.mkdir(archive, { recursive: true, mode: 0o700 });
  await fs.copyFile(fileURLToPath(new URL('./archive-lms.css', import.meta.url)), path.join(archive, 'archive.css'));
  const rows = (items, file) => list(items.map(q => link(relative(file, q.file), q.title) +
    (!q.details ? ' <small>· listing only</small>' : '')));
  const courseIndex = catalog.courses.map(course => section(course.title, list(course.pages.map(page => {
    const name = page.headings?.slice(1).find(heading => heading !== course.title)
      || new URL(page.url).pathname.split('/').at(-1);
    return link(relative(indexFile, pageFile(page.url)), page.url === course.url ? 'Overview' : name);
  })))).join('');
  await Promise.all([
    document(indexFile, 'Your course archive', section('Competitive Coding questions', rows(competitive.questions.map(q => questions.get(q.slug)), indexFile))
      + courseIndex + section('Reports', list([link('manifest.json', 'Archive coverage')])), origin + '/courses'),
    document(bankFile, 'Problem bank', rows([...questions.values()], bankFile), origin + '/problems'),
  ]);

  if (!previous) {
    console.log('Writing question descriptions and practice pages');
    await pool([...questions.values()], 3, writeQuestion, 'Questions');
  }

  const tabs = await Promise.all(Array.from({ length: 3 }, () => context.newPage()));
  const ordered = [...coursePages].sort((a, b) => Number(b.course.slug === 'competitive-coding') - Number(a.course.slug === 'competitive-coding'));
  const priorPages = new Map(previous?.coursePages.map(record => [record.url, record]) || []);
  console.log('Capturing authenticated course pages');
  await pool(ordered, tabs.length, async (record, worker, index) => {
    const prior = priorPages.get(record.url);
    pageResults[index] = prior?.status === 'archived' ? prior : await captureCourse(tabs[worker], record);
  }, 'Course pages');
  await Promise.all(tabs.map(tab => tab.close()));

  const editorials = new Map(previous?.questions.filter(q => q.editorial).map(q => [q.slug, q.editorial]) || []);
  if (!previous) {
    const withEditorial = [...questions.values()].filter(q => q.editorialFile);
    console.log('Capturing accessible editorial pages');
    await pool(withEditorial, 4, async question => {
      editorials.set(question.slug, await captureEditorial(question));
    }, 'Editorials');
  }

  const manifest = {
    generatedAt: new Date().toISOString(),
    courseIndex: indexFile,
    problemBank: bankFile,
    coursePages: pageResults,
    questions: [...questions.values()].map(q => ({
      slug: q.slug, title: q.title, competitiveCoding: competition.has(q.slug),
      originalURL: q.urls.page, file: q.file, solveFile: q.solveFile,
      status: q.details ? 'archived' : 'listing-only', editorial: editorials.get(q.slug) || null,
    })),
    linkedAssets: (previous?.linkedAssets || 0) + linkedAssets.size,
  };
  await write('manifest.json', JSON.stringify(manifest, null, 2) + '\n');
  console.log('Archive completed in output/lms-offline');
  if (pageResults.some(result => result.status === 'failed') || [...editorials.values()].some(result => result.status === 'failed')) {
    process.exitCode = 2;
  }
} finally {
  await browser.close();
}
