const DEFAULT_DEV_ORIGINS: readonly string[] = [
  'http://localhost:5173',
  'http://127.0.0.1:5173',
  'http://localhost:4173',
  'http://127.0.0.1:4173',
];

export interface ParseAllowedOriginsOptions {
  /**
   * When `true` (explicit local development only), falls back to localhost dev origins
   * if `ALLOWED_ORIGINS` is unset or invalid. Defaults to `false` (fail closed).
   */
  readonly allowDevFallback?: boolean;
}

export function parseAllowedOrigins(
  raw?: string | null,
  options: ParseAllowedOriginsOptions = {},
): readonly string[] {
  const allowDevFallback = options.allowDevFallback === true;
  if (!raw || raw.trim().length === 0) {
    return allowDevFallback ? DEFAULT_DEV_ORIGINS : [];
  }

  const parsed: string[] = [];
  for (const entry of raw.split(',')) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    try {
      const url = new URL(trimmed);
      if (url.protocol === 'https:' || url.protocol === 'http:') {
        parsed.push(url.origin);
      }
    } catch {
      // Ignore malformed origin entries so one typo never opens CORS to arbitrary origins.
    }
  }

  if (parsed.length > 0) {
    return parsed;
  }
  return allowDevFallback ? DEFAULT_DEV_ORIGINS : [];
}

export function isOriginAllowed(origin: string | null, allowedOrigins: readonly string[]): boolean {
  if (!origin) {
    return false;
  }
  return allowedOrigins.includes(origin);
}

export function buildSecurityHeaders(origin?: string | null): Headers {
  const headers = new Headers({
    'Cache-Control': 'no-store, max-age=0',
    Pragma: 'no-cache',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
    'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
  });

  if (origin) {
    headers.set('Access-Control-Allow-Origin', origin);
    headers.set('Vary', 'Origin');
    headers.set('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    headers.set('Access-Control-Allow-Headers', 'Authorization, Content-Type');
    headers.set('Access-Control-Max-Age', '600');
  }

  return headers;
}
