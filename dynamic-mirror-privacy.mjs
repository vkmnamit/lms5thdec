import fs from 'node:fs';
import path from 'node:path';

const sessionURL = 'https://lms.bmsce.in/api/auth/session';
const localIdentity = {
  id: 'local-practice-user',
  email: 'learner@local.invalid',
  firstName: 'Learner',
  lastName: '',
  displayName: 'Learner',
  avatar: null,
};
const escapeRegExp = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const emailPattern = /[\w.%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi;

export function readMirrorIdentity(directory, manifest) {
  const entry = manifest.entries[sessionURL];
  if (!entry || !/^assets\/[a-f0-9]{64}$/.test(entry.file)) return {};
  try {
    return JSON.parse(fs.readFileSync(path.join(directory, entry.file), 'utf8')).user || {};
  } catch {
    return {};
  }
}

export function createMirrorPrivacy(account) {
  const names = [...new Set([account.displayName, [account.firstName, account.lastName].filter(Boolean).join(' '), account.firstName])]
    .filter(name => typeof name === 'string' && name.length > 1 && name !== localIdentity.displayName)
    .sort((a, b) => b.length - a.length);
  const namePattern = names.length ? new RegExp('\\b(?:' + names.map(escapeRegExp).join('|') + ')\\b', 'gi') : null;
  function text(body) {
    let clean = body.replace(emailPattern, localIdentity.email);
    if (account.id && account.id !== localIdentity.id) clean = clean.replaceAll(account.id, localIdentity.id);
    if (account.avatar && typeof account.avatar === 'string') clean = clean.replaceAll(account.avatar, '');
    if (namePattern) clean = clean.replace(namePattern, localIdentity.displayName);
    if (account.lastName) {
      for (const quote of ['"', '\\"']) {
        clean = clean.replaceAll(quote + 'lastName' + quote + ':' + quote + account.lastName + quote,
          quote + 'lastName' + quote + ':' + quote + quote);
      }
    }
    return clean;
  }
  function session(body) {
    const input = JSON.parse(body);
    if (!input.user) return '{}';
    return JSON.stringify({
      user: { ...localIdentity, role: input.user.role || 'STUDENT', customRoleName: null },
      expires: input.expires,
    });
  }
  return { text, session };
}
