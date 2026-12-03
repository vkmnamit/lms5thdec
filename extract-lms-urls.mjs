#!/usr/bin/env node
/**
 * Extract authenticated BMSCE LMS course URLs and coding-problem data.
 *
 * Reads the Playwright storage state in output/namit_cookie.json. The session
 * itself is never copied into an output file.
 *
 * Outputs:
 *   output/lms-url-index.json
 *   output/lms-course-urls.json
 *   output/lms-competitive-coding-questions.json
 *   output/lms-all-problems.json
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const OUTPUT = path.join(ROOT, 'output');
const STORAGE = path.join(OUTPUT, 'namit_cookie.json');
const ORIGIN = 'https://lms.bmsce.in';
const COMPETITIVE_SLUG = 'competitive-coding';
const MAX_COURSE_PAGES = 250;
const DETAIL_CONCURRENCY = 5;

if (!fs.existsSync(STORAGE)) {
  console.error('Missing LMS session: output/namit_cookie.json');
  process.exit(1);
}

fs.mkdirSync(OUTPUT, { recursive: true });

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

function normalise(raw, base = ORIGIN) {
  try {
    const url = new URL(raw, base);
    if (url.origin !== ORIGIN) return null;
    url.hash = '';
    url.searchParams.delete('_rsc');
    const result = url.href;
    return result.endsWith('/') && url.pathname !== '/' ? result.slice(0, -1) : result;
  } catch {
    return null;
  }
}

function canonicalPageURL(raw) {
  const value = normalise(raw);
  if (!value) return null;
  const url = new URL(value);
  url.search = '';
  return normalise(url.href);
}

function unique(values) {
  return [...new Set(values.filter(Boolean))];
}

function writeJSON(name, data) {
  const file = path.join(OUTPUT, name);
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n');
  console.log(`   wrote output/${name}`);
}

async function mapLimit(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;
  async function run() {
    for (;;) {
      const index = next++;
      if (index >= items.length) return;
      results[index] = await worker(items[index], index);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run));
  return results;
}

async function readJSON(request, url, tries = 3) {
  let lastError;
  for (let attempt = 1; attempt <= tries; attempt++) {
    try {
      const response = await request.get(url, { timeout: 60_000 });
      if (!response.ok()) {
        lastError = new Error(`HTTP ${response.status()} for ${url}`);
      } else {
        return { ok: true, status: response.status(), data: await response.json() };
      }
    } catch (error) {
      lastError = error;
    }
    if (attempt < tries) await sleep(attempt * 500);
  }
  return { ok: false, error: String(lastError?.message || lastError || 'request failed') };
}

async function pageSnapshot(page, url) {
  const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 90_000 });
  await page.waitForTimeout(800);
  const snapshot = await page.evaluate(() => ({
    finalURL: location.href,
    pageTitle: document.title,
    headings: [...document.querySelectorAll('h1, h2')]
      .map(element => (element.textContent || '').trim().replace(/\s+/g, ' '))
      .filter(Boolean)
      .slice(0, 12),
    links: [...document.querySelectorAll('a[href]')].map(anchor => ({
      url: anchor.href,
      text: (anchor.innerText || anchor.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 500),
    })),
  }));
  return { status: response?.status() || null, ...snapshot };
}

function isCoursePage(url, slug) {
  try {
    const parsed = new URL(url);
    return parsed.origin === ORIGIN &&
      (parsed.pathname === `/courses/${slug}` || parsed.pathname.startsWith(`/courses/${slug}/`));
  } catch {
    return false;
  }
}

function problemSlug(raw) {
  try {
    const match = new URL(raw).pathname.match(/^\/problems\/([^/]+)(?:\/solve)?$/);
    return match ? decodeURIComponent(match[1]) : null;
  } catch {
    return null;
  }
}

function questionURLs(slug, courseSolveURL = null, id = null) {
  const pageUrl = `${ORIGIN}/problems/${encodeURIComponent(slug)}`;
  return {
    page: pageUrl,
    solve: courseSolveURL || `${pageUrl}/solve`,
    editorial: `${pageUrl}?tab=editorial`,
    detailApi: `${ORIGIN}/api/problems/${encodeURIComponent(slug)}`,
    visualApi: `${ORIGIN}/api/problems/${encodeURIComponent(slug)}/visual`,
    ...(id ? { submissionsApi: `${ORIGIN}/api/problems/${encodeURIComponent(id)}/submissions` } : {}),
  };
}

async function crawlCourse(page, course) {
  const queue = [course.url];
  const visited = new Set();
  const pageRecords = [];
  const linkRecords = new Map();
  const questionLinks = new Map();

  while (queue.length && visited.size < MAX_COURSE_PAGES) {
    const candidate = canonicalPageURL(queue.shift());
    if (!candidate || visited.has(candidate) || !isCoursePage(candidate, course.slug)) continue;
    visited.add(candidate);

    let snapshot;
    try {
      snapshot = await pageSnapshot(page, candidate);
    } catch (error) {
      pageRecords.push({ url: candidate, error: String(error?.message || error).slice(0, 300) });
      continue;
    }

    pageRecords.push({
      url: candidate,
      status: snapshot.status,
      finalURL: normalise(snapshot.finalURL),
      pageTitle: snapshot.pageTitle,
      headings: snapshot.headings,
    });

    for (const link of snapshot.links) {
      const url = normalise(link.url, candidate);
      if (!url) continue;
      const key = `${url}\n${link.text}`;
      if (!linkRecords.has(key)) {
        linkRecords.set(key, { url, text: link.text, foundOn: candidate });
      }

      const canonical = canonicalPageURL(url);
      if (canonical && isCoursePage(canonical, course.slug) && !visited.has(canonical)) queue.push(canonical);

      const slug = problemSlug(url);
      if (slug) {
        const existing = questionLinks.get(slug) || { slug, links: [], anchorText: [], foundOn: [] };
        existing.links.push(url);
        if (link.text) existing.anchorText.push(link.text);
        existing.foundOn.push(candidate);
        questionLinks.set(slug, existing);
      }
    }
  }

  const overview = pageRecords.find(record => record.url === course.url);
  const cleanTitle = overview?.headings?.[0] || course.title;

  return {
    ...course,
    title: cleanTitle,
    catalogText: course.title,
    pagesVisited: pageRecords.length,
    pageUrls: unique(pageRecords.map(record => record.url)),
    pages: pageRecords,
    allLinks: [...linkRecords.values()],
    questions: [...questionLinks.values()].map(question => ({
      slug: question.slug,
      links: unique(question.links),
      anchorText: unique(question.anchorText),
      foundOn: unique(question.foundOn),
    })),
  };
}

async function listAllProblems(request) {
  const all = [];
  let page = 1;
  let totalPages = 1;
  do {
    const url = `${ORIGIN}/api/problems?pageSize=100&page=${page}`;
    const response = await readJSON(request, url);
    if (!response.ok) throw new Error(response.error);
    const body = response.data || {};
    const items = Array.isArray(body.data) ? body.data : Array.isArray(body.problems) ? body.problems : [];
    all.push(...items);
    totalPages = Number(body.totalPages || body.pagination?.totalPages || 1);
    console.log(`   problem bank page ${page}/${totalPages}: ${items.length} question(s)`);
    page++;
  } while (page <= totalPages);

  return [...new Map(all.map(problem => [problem.slug, problem])).values()];
}

const browser = await chromium.launch({ headless: true });

try {
  const context = await browser.newContext({
    storageState: STORAGE,
    viewport: { width: 1440, height: 1000 },
  });
  const page = await context.newPage();
  page.setDefaultTimeout(60_000);

  console.log('\n[1/5] Checking the saved LMS session...');
  const dashboard = await pageSnapshot(page, `${ORIGIN}/dashboard`);
  if (dashboard.status !== 200 || new URL(dashboard.finalURL).pathname !== '/dashboard') {
    throw new Error('The LMS session is no longer authenticated. Save a fresh output/namit_cookie.json.');
  }
  if (!dashboard.links.some(link => normalise(link.url)?.startsWith(`${ORIGIN}/courses`))) {
    throw new Error('The dashboard loaded, but authenticated course links were not visible.');
  }
  console.log('   authenticated dashboard loaded');

  console.log('\n[2/5] Discovering courses and every course-scoped page...');
  const coursesPage = await pageSnapshot(page, `${ORIGIN}/courses`);
  const courses = [...new Map(coursesPage.links.map(link => {
    const url = canonicalPageURL(link.url);
    if (!url) return null;
    const match = new URL(url).pathname.match(/^\/courses\/([^/]+)$/);
    if (!match) return null;
    return [match[1], {
      slug: match[1],
      title: link.text || match[1],
      url,
    }];
  }).filter(Boolean)).values()];

  const courseData = [];
  for (let index = 0; index < courses.length; index++) {
    const course = courses[index];
    console.log(`   [${index + 1}/${courses.length}] ${course.title}`);
    courseData.push(await crawlCourse(page, course));
  }

  const competitiveCourse = courseData.find(course => course.slug === COMPETITIVE_SLUG);
  if (!competitiveCourse) throw new Error('Competitive Coding course was not found in the authenticated course list.');

  const competitiveCourseId = competitiveCourse.questions
    .flatMap(question => question.links)
    .map(link => {
      try { return new URL(link).searchParams.get('courseId'); } catch { return null; }
    })
    .find(Boolean) || null;

  console.log(`   ${courseData.length} course(s), ${competitiveCourse.questions.length} Competitive Coding question link(s)`);

  console.log('\n[3/5] Reading the complete Assigned Problems bank...');
  const problemList = await listAllProblems(context.request);
  console.log(`   ${problemList.length} unique accessible question(s)`);

  console.log('\n[4/5] Fetching full JSON details for every accessible question...');
  let finished = 0;
  const allProblems = await mapLimit(problemList, DETAIL_CONCURRENCY, async metadata => {
    const urls = questionURLs(metadata.slug, null, metadata.id);
    const response = await readJSON(context.request, urls.detailApi);
    finished++;
    if (finished % 10 === 0 || finished === problemList.length) {
      console.log(`   ${finished}/${problemList.length} question details`);
    }
    return {
      slug: metadata.slug,
      title: metadata.title,
      urls,
      metadata,
      ...(response.ok ? { details: response.data?.problem || response.data } : { detailError: response.error }),
    };
  });

  const allBySlug = new Map(allProblems.map(problem => [problem.slug, problem]));

  console.log('\n[5/5] Fetching course-specific question data and writing JSON...');
  const competitiveQuestions = await mapLimit(
    competitiveCourse.questions,
    DETAIL_CONCURRENCY,
    async courseQuestion => {
      const matching = allBySlug.get(courseQuestion.slug);
      const courseSolveURL = courseQuestion.links.find(link => {
        try { return new URL(link).pathname.endsWith('/solve'); } catch { return false; }
      }) || null;
      const id = matching?.metadata?.id || matching?.details?.id || null;
      const urls = questionURLs(courseQuestion.slug, courseSolveURL, id);
      if (competitiveCourseId) {
        const detail = new URL(urls.detailApi);
        detail.searchParams.set('courseId', competitiveCourseId);
        urls.courseDetailApi = detail.href;
      }

      const [detailResponse, visualResponse] = await Promise.all([
        readJSON(context.request, urls.courseDetailApi || urls.detailApi),
        readJSON(context.request, urls.visualApi, 2),
      ]);

      return {
        slug: courseQuestion.slug,
        title: matching?.title || matching?.metadata?.title || courseQuestion.slug,
        courseId: competitiveCourseId,
        coursePlacements: unique(courseQuestion.foundOn.map(foundOn => {
          const pathname = new URL(foundOn).pathname;
          if (pathname.endsWith('/competitive')) return 'competitive-tab';
          if (pathname.endsWith('/lessons')) return 'course-content';
          if (pathname === `/courses/${COMPETITIVE_SLUG}`) return 'course-overview';
          return 'other-course-page';
        })),
        urls,
        discoveredLinks: courseQuestion.links,
        foundOn: courseQuestion.foundOn,
        listMetadata: matching?.metadata || null,
        ...(detailResponse.ok
          ? { details: detailResponse.data?.problem || detailResponse.data }
          : { detailError: detailResponse.error }),
        ...(visualResponse.ok && visualResponse.data?.visual
          ? { visual: visualResponse.data.visual }
          : {}),
      };
    },
  );

  const generatedAt = new Date().toISOString();
  const problemsWithDetails = allProblems.filter(problem => problem.details).length;
  const metadataOnlyProblems = allProblems.length - problemsWithDetails;
  const allObservedLinks = unique(courseData.flatMap(course => course.allLinks.map(link => link.url)));
  const allCoursePageURLs = unique(courseData.flatMap(course => course.pageUrls));
  const allProblemPageURLs = unique(allProblems.flatMap(problem => [problem.urls.page, problem.urls.solve]));

  const courseOutput = {
    generatedAt,
    origin: ORIGIN,
    sessionFileUsed: 'output/namit_cookie.json',
    sessionDataIncluded: false,
    totalCourses: courseData.length,
    totalCoursePages: allCoursePageURLs.length,
    courses: courseData,
  };

  const competitiveOutput = {
    generatedAt,
    origin: ORIGIN,
    course: {
      slug: competitiveCourse.slug,
      title: competitiveCourse.title,
      courseId: competitiveCourseId,
      url: competitiveCourse.url,
      pageUrls: competitiveCourse.pageUrls,
    },
    totalQuestions: competitiveQuestions.length,
    questions: competitiveQuestions,
  };

  const problemOutput = {
    generatedAt,
    origin: ORIGIN,
    sourceApi: `${ORIGIN}/api/problems`,
    totalProblems: allProblems.length,
    totalWithFullDetails: problemsWithDetails,
    totalMetadataOnly: metadataOnlyProblems,
    note: metadataOnlyProblems
      ? 'The LMS listed these questions but denied their detail endpoint (for example, contest-only access). Their list metadata and URLs are still included.'
      : null,
    problems: allProblems,
  };

  const urlIndex = {
    generatedAt,
    origin: ORIGIN,
    totals: {
      courses: courseData.length,
      coursePages: allCoursePageURLs.length,
      competitiveCodingQuestions: competitiveQuestions.length,
      accessibleProblems: allProblems.length,
      problemsWithFullDetails: problemsWithDetails,
      metadataOnlyProblems,
      observedInternalLinks: allObservedLinks.length,
    },
    courseOverviewUrls: courseData.map(course => course.url),
    coursePageUrls: allCoursePageURLs,
    competitiveCodingQuestionUrls: competitiveQuestions.map(question => question.urls),
    allProblemUrls: allProblems.map(problem => ({
      slug: problem.slug,
      title: problem.title,
      ...problem.urls,
    })),
    allObservedInternalUrls: allObservedLinks,
  };

  writeJSON('lms-url-index.json', urlIndex);
  writeJSON('lms-course-urls.json', courseOutput);
  writeJSON('lms-competitive-coding-questions.json', competitiveOutput);
  writeJSON('lms-all-problems.json', problemOutput);

  console.log('\nComplete:');
  console.log(`   ${courseData.length} course(s)`);
  console.log(`   ${allCoursePageURLs.length} course page URL(s)`);
  console.log(`   ${competitiveQuestions.length} Competitive Coding question(s) with full JSON`);
  console.log(`   ${allProblems.length} listed problem(s): ${problemsWithDetails} full JSON, ${metadataOnlyProblems} metadata-only\n`);

  await context.close();
} finally {
  await browser.close();
}
