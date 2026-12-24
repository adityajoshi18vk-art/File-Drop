const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OPAQUE_TOKEN_RE = /^[A-Za-z0-9_-]{32,128}$/;

export function formatMatchNumber(value: number): string {
  const safe = Math.max(0, Math.min(99, Math.trunc(value)));
  return String(safe).padStart(2, '0');
}

export function isValidSessionUuid(value: string): boolean {
  return UUID_RE.test(value);
}

/**
 * Builds the QR join URL with the public session ID in query parameter `s`
 * and the sensitive one-time join token strictly after the URL fragment (`#`).
 * Fragments are never sent in HTTP requests or server access logs.
 */
export function buildQrJoinUrl(appUrl: string, sessionId: string, joinToken: string): string {
  const base = appUrl.replace(/\/+$/, '');
  const url = new URL(`${base}/send`);
  url.searchParams.set('s', sessionId);
  url.hash = encodeURIComponent(joinToken);
  return url.toString();
}

export type ParsedJoinLink =
  | { readonly kind: 'none' }
  | { readonly kind: 'valid'; readonly sessionId: string; readonly joinToken: string }
  | {
      readonly kind: 'invalid';
      readonly reason: 'token_in_query' | 'missing_session' | 'invalid_format';
    };

/**
 * Parses the join link from `window.location` and immediately strips BOTH query
 * parameters and URL fragment from the address bar and browser history.
 */
export function parseAndStripJoinLink(
  loc: Pick<Location, 'pathname' | 'search' | 'hash'>,
): ParsedJoinLink {
  const hasSearch = loc.search.length > 0;
  const hasHash = loc.hash.length > 0 && loc.hash !== '#';

  if (!hasSearch && !hasHash) {
    return { kind: 'none' };
  }

  const params = new URLSearchParams(loc.search);
  const rawToken = hasHash ? loc.hash.slice(1) : '';
  const hasTokenInQuery = params.has('token') || params.has('join_token') || params.has('t');
  const sessionId = params.get('s')?.trim() ?? '';

  // Strip query and fragment immediately so secrets never remain in browser history.
  window.history.replaceState(null, '', loc.pathname);

  if (hasTokenInQuery) {
    return { kind: 'invalid', reason: 'token_in_query' };
  }

  if (!hasHash) {
    if (!sessionId) {
      return { kind: 'none' };
    }
    return { kind: 'invalid', reason: 'invalid_format' };
  }

  let joinToken = '';
  try {
    joinToken = decodeURIComponent(rawToken).trim();
  } catch {
    return { kind: 'invalid', reason: 'invalid_format' };
  }

  if (!sessionId) {
    return { kind: 'invalid', reason: 'missing_session' };
  }

  if (!UUID_RE.test(sessionId) || !OPAQUE_TOKEN_RE.test(joinToken)) {
    return { kind: 'invalid', reason: 'invalid_format' };
  }

  return { kind: 'valid', sessionId, joinToken };
}
