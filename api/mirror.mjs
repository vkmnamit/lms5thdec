import path from 'node:path';
import { createHash, timingSafeEqual } from 'node:crypto';
import { createLmsMirrorHandler } from '../dynamic-mirror-lms.mjs';

const routeParameter = '__lms_replay_path';
const headers = {
  'cache-control': 'private, no-store',
  'content-type': 'text/plain; charset=utf-8',
  'x-robots-tag': 'noindex, nofollow',
};
const digest = value => createHash('sha256').update(value).digest();
let replay;

export function handleVercelPreview(request) {
  const password = process.env.LMS_PREVIEW_PASSWORD;
  if (!password) {
    return new Response('Set LMS_PREVIEW_PASSWORD in the Vercel environment and redeploy to enable this preview.', {
      status: 503, headers,
    });
  }

  const credential = request.headers.get('authorization')?.match(/^Basic ([A-Za-z0-9+/]+={0,2})$/i);
  const supplied = credential ? Buffer.from(credential[1], 'base64') : '';
  if (!credential || !timingSafeEqual(digest(supplied), digest('preview:' + password))) {
    return new Response('This LMS practice preview requires its preview password.', {
      status: 401, headers: { ...headers, 'www-authenticate': 'Basic realm="LMS practice preview", charset="UTF-8"' },
    });
  }

  const url = new URL(request.url);
  const routedPath = url.searchParams.get(routeParameter);
  if (url.pathname === '/api/mirror' || url.pathname === '/api/mirror/') {
    if (!routedPath?.startsWith('/') || routedPath.startsWith('//')) {
      return new Response('Mirror route unavailable.', { status: 404, headers });
    }
    url.pathname = routedPath;
  }
  url.searchParams.delete(routeParameter);

  replay ??= createLmsMirrorHandler(path.join(process.cwd(), 'mirror-data'));
  const response = replay(request, url);
  response.headers.set('cache-control', 'private, no-store');
  response.headers.set('x-robots-tag', 'noindex, nofollow');
  return response;
}

export default async function handler(request, response) {
  const host = request.headers.host;
  if (!host || !/^[a-z0-9.-]+(?::[0-9]{1,5})?$/i.test(host)) {
    response.writeHead(400, headers);
    return response.end('Invalid preview host.');
  }
  try {
    const protocol = /^(?:localhost|127\.0\.0\.1)(?::|$)/i.test(host) ? 'http:' : 'https:';
    const base = new URL(protocol + '//' + host);
    const url = new URL(request.url, base);
    if (url.origin !== base.origin) {
      response.writeHead(400, headers);
      return response.end('Invalid preview URL.');
    }
    for (const [key, value] of Object.entries(request.query || {})) {
      if (url.searchParams.has(key)) continue;
      for (const item of Array.isArray(value) ? value : [value]) {
        if (typeof item === 'string') url.searchParams.append(key, item);
      }
    }
    const result = handleVercelPreview({ url: url.href, method: request.method, headers: new Headers(request.headers) });
    const body = request.method !== 'HEAD' && result.body ? Buffer.from(await result.arrayBuffer()) : undefined;
    response.writeHead(result.status, Object.fromEntries(result.headers));
    return response.end(body);
  } catch {
    response.writeHead(500, headers);
    return response.end('Could not read the preview data.');
  }
}
