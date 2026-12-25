/* File Drop static app-shell service worker.
 *
 * Security rules:
 * - Cache ONLY same-origin static application-shell assets.
 * - NEVER cache API responses, Authorization-bearing requests, session secrets,
 *   QR tokens, query strings, URL fragments, uploaded/downloaded files, or
 *   responses carrying Cache-Control: no-store.
 * - Use network-first for HTML shell entries ('/' and '/index.html') so returning
 *   users receive updated security headers and hashed asset manifests immediately.
 */

const CACHE_NAME = 'file-drop-shell-v2';

const APP_SHELL_URLS = [
  '/',
  '/index.html',
  '/manifest.webmanifest',
  '/offline.html',
  '/offline.css',
  '/fonts/inter-latin-variable.woff2',
  '/fonts/inter-latin-ext-wght-normal.woff2',
  '/icons/icon.svg',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/icon-maskable-512.png',
];

const FORBIDDEN_PATH_PREFIXES = ['/functions/', '/rest/', '/storage/', '/auth/', '/api/'];
const SENSITIVE_ROUTE_PREFIXES = ['/receive', '/send', '/collect', '/finished', '/error'];
const ALLOWED_STATIC_PREFIXES = ['/assets/', '/fonts/', '/icons/'];
const NETWORK_FIRST_EXACT = new Set(['/', '/index.html']);
const ALLOWED_STATIC_EXACT = new Set([
  '/',
  '/index.html',
  '/manifest.webmanifest',
  '/offline.html',
  '/offline.css',
]);

function isCacheableStaticRequest(request, origin) {
  if (request.method !== 'GET') return false;
  if (request.headers.has('authorization')) return false;

  let url;
  try {
    url = new URL(request.url);
  } catch {
    return false;
  }

  if (url.origin !== origin) return false;
  if (url.search.length > 0) return false;

  const pathname = url.pathname;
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

function isResponseCacheable(response) {
  if (!response || !response.ok || response.type !== 'basic') return false;
  const cacheControl = (response.headers.get('cache-control') || '').toLowerCase();
  if (cacheControl.includes('no-store') || cacheControl.includes('private')) return false;
  return true;
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(APP_SHELL_URLS))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key))),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  const origin = self.location.origin;

  // Navigation requests always hit the network first; NEVER store sensitive route responses.
  if (request.mode === 'navigate') {
    let url;
    try {
      url = new URL(request.url);
    } catch {
      return;
    }
    if (url.origin !== origin) return;

    event.respondWith(
      fetch(request).catch(async () => {
        const cache = await caches.open(CACHE_NAME);
        return (await cache.match('/offline.html')) || (await cache.match('/index.html'));
      }),
    );
    return;
  }

  // Bypass service worker completely for all non-static or sensitive requests.
  if (!isCacheableStaticRequest(request, origin)) {
    return;
  }

  const pathname = new URL(request.url).pathname;

  // Network-first for HTML shell entries so deployments update promptly.
  if (NETWORK_FIRST_EXACT.has(pathname)) {
    event.respondWith(
      caches.open(CACHE_NAME).then(async (cache) => {
        try {
          const networkResponse = await fetch(request);
          if (isResponseCacheable(networkResponse)) {
            cache.put(request, networkResponse.clone());
          }
          return networkResponse;
        } catch {
          return (
            (await cache.match(request)) ||
            (await cache.match('/offline.html')) ||
            (await cache.match('/index.html'))
          );
        }
      }),
    );
    return;
  }

  event.respondWith(
    caches.open(CACHE_NAME).then(async (cache) => {
      const cached = await cache.match(request);
      if (cached) {
        return cached;
      }

      const networkResponse = await fetch(request);
      if (isResponseCacheable(networkResponse)) {
        cache.put(request, networkResponse.clone());
      }
      return networkResponse;
    }),
  );
});
