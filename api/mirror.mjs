import path from 'node:path';
import { createLmsMirrorHandler } from '../dynamic-mirror-lms.mjs';

const routeParameter = '__lms_replay_path';
const headers = {
  'cache-control': 'no-store',
  'content-type': 'text/plain; charset=utf-8',
  'x-robots-tag': 'noindex, nofollow',
};
let replay;

export function handleVercelPreview(request) {
  const url = new URL(request.url);
  const routeSegments = url.searchParams.getAll(routeParameter);
  const routedPath = routeSegments.length > 1
    ? '/' + routeSegments.map(segment => segment.replace(/^\/+|\/+$/g, '')).filter(Boolean).join('/')
    : routeSegments[0];
  if (url.pathname === '/api/mirror' || url.pathname === '/api/mirror/') {
    if (!routedPath?.startsWith('/') || routedPath.startsWith('//')) {
      return new Response('Mirror route unavailable.', { status: 404, headers });
    }
    url.pathname = routedPath;
  }
  url.searchParams.delete(routeParameter);

  replay ??= createLmsMirrorHandler(path.join(process.cwd(), 'mirror-data'));
  const response = replay(request, url);
  response.headers.set('cache-control', 'no-store');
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
      const values = Array.isArray(value) ? value : [value];
      if (key === routeParameter && values.length > 1) {
        const segments = values.map(item => typeof item === 'string' ? item.replace(/^\/+|\/+$/g, '') : '')
          .filter(Boolean);
        if (segments.length) {
          url.searchParams.delete(key);
          url.searchParams.set(key, '/' + segments.join('/'));
        }
        continue;
      }
      if (url.searchParams.has(key)) continue;
      for (const item of values) {
        if (typeof item === 'string') url.searchParams.append(key, item);
      }
    }
    const result = handleVercelPreview({ url: url.href, method: request.method, headers: new Headers(request.headers) });
    if (result.status === 404) {
      result.headers.set('x-mirror-route-debug', JSON.stringify({
        requestPath: url.pathname,
        urlValues: url.searchParams.getAll(routeParameter),
        queryValue: request.query?.[routeParameter],
        otherQueryKeys: [...url.searchParams.keys()].filter(key => key !== routeParameter),
      }));
    }
    const body = request.method !== 'HEAD' && result.body ? Buffer.from(await result.arrayBuffer()) : undefined;
    response.writeHead(result.status, Object.fromEntries(result.headers));
    return response.end(body);
  } catch {
    response.writeHead(500, headers);
    return response.end('Could not read the preview data.');
  }
}
