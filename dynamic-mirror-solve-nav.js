(() => {
  const source = document.getElementById('mirror-solve-nav-data');
  if (!source) return;
  const data = JSON.parse(source.textContent);
  if (!data.questions[data.current]) return;
  const letters = 'ABCDEF';
  const pathname = href => new URL(href, location.origin).pathname;
  const activePath = pathname(data.questions[data.current].href);
  const available = new Map(data.questions.map(question => [pathname(question.href), question]));
  const setKey = 'lms-mirror:practice-set:v1';

  function practiceSet() {
    try {
      const stored = JSON.parse(sessionStorage.getItem(setKey));
      if (Array.isArray(stored) && stored.length === Math.min(letters.length, available.size) &&
          new Set(stored).size === stored.length && stored.includes(activePath) &&
          stored.every(route => available.has(route))) return stored;
    } catch {
      // Storage may be unavailable in a local browser's privacy settings.
    }
    const pool = [...available.keys()].filter(route => route !== activePath);
    for (let index = pool.length - 1; index > 0; index--) {
      const other = Math.floor(Math.random() * (index + 1));
      [pool[index], pool[other]] = [pool[other], pool[index]];
    }
    const selected = [activePath, ...pool.slice(0, letters.length - 1)];
    try { sessionStorage.setItem(setKey, JSON.stringify(selected)); } catch {}
    return selected;
  }

  const questions = practiceSet().map(route => available.get(route));
  const current = questions.findIndex(question => pathname(question.href) === activePath);
  const groupTitle = 'CIE2 5A-5K 5th DEC...';

  function questionLink(question, label, accessibleLabel) {
    const link = document.createElement('a');
    link.href = question.href;
    link.textContent = label;
    link.setAttribute('aria-label', accessibleLabel);
    link.title = accessibleLabel;
    return link;
  }

  function addTrophy(history) {
    if (history.nextElementSibling?.classList.contains('mirror-solve-trophy')) return;
    const trophy = document.createElement('span');
    trophy.className = 'mirror-solve-trophy';
    trophy.setAttribute('aria-hidden', 'true');
    const existing = document.querySelector('svg.lucide-trophy');
    if (existing) {
      trophy.append(existing.cloneNode(true));
    } else {
      trophy.innerHTML = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" ' +
        'stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
        '<path d="M6 2h12v7a6 6 0 0 1-12 0zM6 9H4.5a2.5 2.5 0 0 1 0-5H6m12 5h1.5a2.5 2.5 0 0 0 0-5H18' +
        'M10 14.7V18m4-3.3V18M7 22v-2a2 2 0 0 1 2-2h6a2 2 0 0 1 2 2v2M4 22h16"/></svg>';
    }
    history.after(trophy);
  }

  function mountHeader(header, left, history, back, problemHeader, originalTitle, clock) {
    const name = document.createElement('span');
    name.className = 'mirror-solve-set';
    name.textContent = groupTitle;
    name.title = groupTitle;

    const nav = document.createElement('nav');
    nav.className = 'mirror-solve-questions';
    nav.setAttribute('aria-label', 'Questions in ' + groupTitle);
    for (const [index, label] of [...letters].entries()) {
      const question = questions[index];
      if (!question) {
        const placeholder = document.createElement('span');
        placeholder.textContent = label;
        placeholder.setAttribute('aria-hidden', 'true');
        nav.append(placeholder);
        continue;
      }
      const link = questionLink(question, label, label + '. ' + question.title);
      if (index === current) link.setAttribute('aria-current', 'page');
      nav.append(link);
    }

    left.classList.add('mirror-solve-header-group');
    problemHeader.classList.add('mirror-solve-header-group');
    back.classList.add('mirror-solve-back');
    const right = history.parentElement;
    right.classList.add('mirror-solve-tools');
    for (const item of right.children) {
      const text = item.textContent.trim();
      const showsScore = /\d+\s*\/\s*\d+|\d+(?:\.\d+)?\s*%|\btotal score\b/i.test(text);
      if (showsScore || /^editor-only paste$/i.test(text)) {
        item.classList.add('mirror-solve-original-meta');
      }
    }
    addTrophy(history);
    for (const item of problemHeader.children) {
      if (item === clock) item.classList.add('mirror-solve-clock');
      else item.classList.add('mirror-solve-original-meta');
    }
    originalTitle.classList.add('mirror-solve-original-meta');
    header.append(name, nav);
    header.parentElement.classList.add('mirror-solve-workspace');
    header.classList.add('mirror-solve-header');

    const active = nav.querySelector('[aria-current="page"]');
    nav.scrollLeft = active.offsetLeft - (nav.clientWidth - active.clientWidth) / 2;
    return nav;
  }

  function mountDescription(tabs, originalTitle, badge) {
    const row = document.createElement('section');
    row.className = 'mirror-solve-description-heading';
    const copy = document.createElement('div');
    const heading = document.createElement('h1');
    heading.textContent = letters[current] + '. ' + (originalTitle.textContent.trim() || data.title);
    copy.append(heading);
    if (badge) {
      const difficulty = document.createElement('span');
      difficulty.className = 'mirror-solve-difficulty';
      difficulty.textContent = badge.textContent.trim();
      difficulty.dataset.level = difficulty.textContent.toLowerCase();
      copy.append(difficulty);
    }

    const nav = document.createElement('nav');
    nav.className = 'mirror-solve-adjacent';
    nav.setAttribute('aria-label', 'Adjacent questions');
    for (const [index, glyph, direction] of [[current - 1, '‹', 'Previous'], [current + 1, '›', 'Next']]) {
      if (questions[index]) {
        nav.append(questionLink(questions[index], glyph, direction + ' question: ' + questions[index].title));
      } else {
        const unavailable = document.createElement('span');
        unavailable.textContent = glyph;
        unavailable.setAttribute('aria-hidden', 'true');
        nav.append(unavailable);
      }
    }
    row.append(copy, nav);
    tabs.after(row);
    return row;
  }

  let mountedNav;
  let mountedDescription;
  let scheduled = false;
  function mount() {
    scheduled = false;
    if (mountedNav?.isConnected && mountedDescription?.isConnected) return;
    const main = document.querySelector('main:has([role="tab"][data-state])') || document.querySelector('main');
    if (!main) return;
    const history = [...main.querySelectorAll('button')].find(button => button.textContent.trim() === 'History');
    const right = history?.parentElement;
    const header = right?.parentElement;
    const left = header?.firstElementChild;
    const back = left?.querySelector('a[href]');
    const problemHeader = back?.nextElementSibling;
    const originalTitle = problemHeader?.firstElementChild;
    const description = [...main.querySelectorAll('[role="tab"]')].find(tab => tab.textContent.trim() === 'Description');
    const tabs = description?.closest('[role="tablist"]');
    if (!back || !originalTitle || !tabs || left === right) return;

    const clock = [...problemHeader.children].find(child => /^\d{2}:\d{2}(?::\d{2})?$/.test(child.textContent.trim()));
    const badge = [...problemHeader.children].find(child => child !== originalTitle && child !== clock && child.textContent.trim());
    if (!mountedNav?.isConnected) mountedNav = mountHeader(header, left, history, back, problemHeader, originalTitle, clock);
    if (!mountedDescription?.isConnected) mountedDescription = mountDescription(tabs, originalTitle, badge);
  }

  const observer = new MutationObserver(() => {
    if (scheduled || (mountedNav?.isConnected && mountedDescription?.isConnected)) return;
    scheduled = true;
    requestAnimationFrame(mount);
  });
  observer.observe(document.body, { childList: true, subtree: true });
  mount();
})();
