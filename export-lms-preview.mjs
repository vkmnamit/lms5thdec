#!/usr/bin/env node
// Export the content used by the local preview without private student pages.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createMirrorPrivacy, readMirrorIdentity } from './dynamic-mirror-privacy.mjs';

if (process.argv.length !== 4) {
  console.error('Usage: node export-lms-preview.mjs <private capture directory> <new preview directory>');
  process.exit(1);
}
const [source, target] = process.argv.slice(2).map(dir => path.resolve(dir));
if (fs.existsSync(target)) throw new Error('Use a new directory for the sanitized preview.');
const original = JSON.parse(fs.readFileSync(path.join(source, 'manifest.json'), 'utf8'));
if (original.mode !== 'lms-batch') throw new Error('The source directory must be an LMS capture.');

const privacy = createMirrorPrivacy(readMirrorIdentity(source, original));
const origin = 'https://lms.bmsce.in';
const publicCDNs = new Set(['cdn.jsdelivr.net', 'fonts.googleapis.com', 'fonts.gstatic.com']);
const sessionPath = '/api/auth/session';
const protectedPage = /(?:^|\/)(?:profile|grades|quiz|quizzes|my-submissions|contests|dashboard)(?:\/|$)/;
const pages = Object.fromEntries(Object.entries(original.pages).filter(([raw]) => {
  const url = new URL(raw);
  return url.origin === origin && /^\/(?:courses|problems)(?:\/|$)/.test(url.pathname) && !protectedPage.test(url.pathname);
}).map(([raw, page]) => [raw, { url: raw, title: privacy.text(page.title), status: page.status }]));
const entries = {};

function allowed(url, type) {
  if (url.origin !== origin && !publicCDNs.has(url.hostname)) return false;
  if (protectedPage.test(url.pathname)) return false;
  if (type.includes('text/html')) return pages[url.href]?.status === 'captured';
  if (url.pathname.startsWith('/api/')) {
    return url.origin === origin && (url.pathname === sessionPath ||
      url.pathname === '/api/feature-flags/check-batch' ||
      (/^\/api\/problems(?:\/[^/]+(?:\/(?:editorial|visual))?)?$/.test(url.pathname) &&
        url.pathname !== '/api/problems/roadmap-marks'));
  }
  return /\b(?:javascript|css|font|woff2?|image)\b/i.test(type) &&
    !/\b(?:avatar|profile)\b/i.test(url.pathname + url.search);
}

function cleanProblemData(body) {
  return JSON.stringify(JSON.parse(body), (field, value) => {
    if (/^(?:author|reviewer|authorId|reviewerId|createdBy|beats|studentId|userId|rollNumber|credentialVersion|sessionToken|refreshToken|accessToken|csrfToken|correctAnswer|correctOption|correctOptions|isCorrect|solutions)$/i.test(field)) return undefined;
    if (field === 'testCases' && Array.isArray(value)) return value.filter(test => test?.type === 'PUBLIC');
    if (field === 'status' && typeof value === 'string' && /^(?:SOLVED|ATTEMPTED|NOT_STARTED)$/i.test(value)) return 'NOT_STARTED';
    return value;
  });
}

fs.mkdirSync(path.join(target, 'assets'), { recursive: true });
for (const [raw, entry] of Object.entries(original.entries)) {
  const url = new URL(raw);
  if (!allowed(url, entry.contentType) || !/^assets\/[a-f0-9]{64}$/.test(entry.file)) continue;
  let content = fs.readFileSync(path.join(source, entry.file));
  if (url.pathname === sessionPath) content = Buffer.from(privacy.session(content.toString('utf8')));
  else if (entry.contentType.includes('text/html')) content = Buffer.from(privacy.text(content.toString('utf8')));
  else if (entry.contentType.includes('json')) {
    const cleaned = privacy.text(content.toString('utf8'));
    content = Buffer.from(url.pathname.startsWith('/api/problems') ? cleanProblemData(cleaned) : cleaned);
  }
  const file = 'assets/' + createHash('sha256').update(content).digest('hex');
  const destination = path.join(target, file);
  if (!fs.existsSync(destination)) fs.writeFileSync(destination, content);
  entries[raw] = { file, status: entry.status, contentType: entry.contentType };
}

const manifest = { mode: 'lms-batch', origin, startPath: '/dashboard', pages, entries };
for (const page of Object.values(pages)) {
  if (page.status === 'captured' && !entries[page.url]) throw new Error('Missing preview page: ' + page.url);
}
fs.writeFileSync(path.join(target, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
console.log('Sanitized preview: ' + Object.values(pages).filter(page => page.status === 'captured').length +
  ' pages and ' + Object.keys(entries).length + ' responses.');
