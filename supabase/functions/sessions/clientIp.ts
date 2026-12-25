const IPV4_RE = /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;
const IPV6_RE = /^[0-9a-fA-F:]{2,45}$/;

export interface TrustedProxyConfig {
  /** Trust `x-real-ip` ONLY when an upstream proxy you control strips client-supplied copies. */
  readonly trustXRealIp?: boolean;
  /** Trust `x-forwarded-for` ONLY when explicitly behind a known proxy count. */
  readonly trustXForwardedFor?: boolean;
  /** Number of trusted reverse proxies appending to X-Forwarded-For (reads from the right). */
  readonly trustedProxyHops?: number;
}

function isValidIpLiteral(candidate: string): boolean {
  if (!candidate || candidate.length > 45) {
    return false;
  }
  if (candidate.includes(':')) {
    return IPV6_RE.test(candidate);
  }
  return IPV4_RE.test(candidate);
}

/**
 * Extracts the client IP safely respecting Supabase Edge Functions' proxy boundary.
 *
 * Trust hierarchy:
 * 1. `cf-connecting-ip` — populated/overwritten by Cloudflare at Supabase's managed edge.
 * 2. `x-real-ip` — ONLY if `trustXRealIp` is explicitly enabled for your proxy topology.
 * 3. `x-forwarded-for` — NEVER reads the user-controlled leftmost entry blindly; reads
 *    strictly from the right at `trustedProxyHops` when `trustXForwardedFor` is enabled.
 * 4. Otherwise returns `'unknown'` so rate limiting still applies fail-safe.
 */
export function resolveClientIp(request: Request, config: TrustedProxyConfig = {}): string {
  const cfIp = request.headers.get('cf-connecting-ip')?.trim() ?? '';
  if (isValidIpLiteral(cfIp)) {
    return cfIp;
  }

  if (config.trustXRealIp) {
    const realIp = request.headers.get('x-real-ip')?.trim() ?? '';
    if (isValidIpLiteral(realIp)) {
      return realIp;
    }
  }

  if (config.trustXForwardedFor) {
    const rawXff = request.headers.get('x-forwarded-for');
    if (rawXff) {
      const hops = rawXff
        .split(',')
        .map((part) => part.trim())
        .filter((part) => part.length > 0);
      const trustedCount = Math.max(1, config.trustedProxyHops ?? 1);
      const index = hops.length - trustedCount;
      const candidate = index >= 0 ? (hops[index] ?? '') : '';
      if (isValidIpLiteral(candidate)) {
        return candidate;
      }
    }
  }

  return 'unknown';
}
