/**
 * Pure cache-safety policy matching `public/sw.js`, exported for unit testing.
 * Ensures the service worker never caches API calls, Authorization requests,
 * query strings, sensitive transfer routes, cross-origin files, or no-store responses.
 */

const FORBIDDEN_PATH_PREFIXES = ['/functions/', '/rest/', '/storage/', '/auth/', '/api/'];
const SENSITIVE_ROUTE_PREFIXES = ['/receive', '/send', '/collect', '/finished', '/error'];
const ALLOWED_STATIC_PREFIXES = ['/assets/', '/fonts/', '/icons/'];
const ALLOWED_STATIC_EXACT = new Set([
  '/',
  '/index.html',
  '/manifest.webmanifest',
  '/offline.html',
  '/offline.css',
]);

export function shouldCacheStaticRequest(request: Request, appOrigin: string): boolean {
  if (request.method !== 'GET') return false;
  if (request.headers.has('authorization')) return false;

  let url: URL;
  try {
    url = new URL(request.url);
  } catch {
    return false;
  }

  if (url.origin !== appOrigin) return false;
  if (url.search.length > 0) return false;

  const { pathname } = url;
  if (FORBIDDEN_PATH_PREFIXES.some((prefix) => pathname.startsWith(prefix))) return false;
  if (
    SENSITIVE_ROUTE_PREFIXES.some(
      (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
    )
  ) {
    return false;
  }

  return (
    ALLOWED_STATIC_EXACT.has(pathname) ||
    ALLOWED_STATIC_PREFIXES.some((prefix) => pathname.startsWith(prefix))
  );
}

export function isCacheableSwResponse(response: {
  ok: boolean;
  type: string;
  headers: Headers;
}): boolean {
  if (!response.ok || response.type !== 'basic') return false;
  const cacheControl = (response.headers.get('cache-control') ?? '').toLowerCase();
  if (cacheControl.includes('no-store') || cacheControl.includes('private')) return false;
  return true;
}
