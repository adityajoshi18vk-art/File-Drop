const IPV4_RE = /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;
const HEXTET_RE = /^[0-9a-fA-F]{1,4}$/;

export interface TrustedProxyConfig {
  /**
   * Trust `cf-connecting-ip` ONLY when traffic is guaranteed to arrive through
   * Cloudflare / Supabase's managed edge, which overwrites client-supplied copies.
   * Defaults to `false` (fail-safe) so non-Cloudflare deployments cannot be spoofed.
   */
  readonly trustCfConnectingIp?: boolean;
  /** Trust `x-real-ip` ONLY when an upstream proxy you control strips client-supplied copies. */
  readonly trustXRealIp?: boolean;
  /** Trust `x-forwarded-for` ONLY when explicitly behind a known proxy count. */
  readonly trustXForwardedFor?: boolean;
  /** Number of trusted reverse proxies appending to X-Forwarded-For (reads from the right). */
  readonly trustedProxyHops?: number;
}

function isValidIpv4(candidate: string): boolean {
  return IPV4_RE.test(candidate);
}

/**
 * Strictly validates RFC 4291 IPv6 addresses including compressed (`::`) and
 * IPv4-mapped (`::ffff:192.0.2.1`) forms. Rejects malformed inputs such as
 * `:::::`, `a::b::c`, `2001:db8:::1`, leading/trailing single `:`, or >8 hextets.
 */
function isValidIpv6(candidate: string): boolean {
  if (!candidate || candidate.length > 45 || !candidate.includes(':')) {
    return false;
  }

  // Reject triple colons or more.
  if (candidate.includes(':::')) {
    return false;
  }

  // Reject leading or trailing single colon.
  if (
    (candidate.startsWith(':') && !candidate.startsWith('::')) ||
    (candidate.endsWith(':') && !candidate.endsWith('::'))
  ) {
    return false;
  }

  const compressionParts = candidate.split('::');
  if (compressionParts.length > 2) {
    return false;
  }

  const isCompressed = compressionParts.length === 2;
  const leftRaw = compressionParts[0] ?? '';
  const rightRaw = isCompressed ? (compressionParts[1] ?? '') : '';

  const leftGroups = leftRaw.length > 0 ? leftRaw.split(':') : [];
  const rightGroups = rightRaw.length > 0 ? rightRaw.split(':') : [];

  let ipv4Tail = false;
  if (rightGroups.length > 0) {
    const last = rightGroups[rightGroups.length - 1] ?? '';
    if (last.includes('.')) {
      if (!isValidIpv4(last)) {
        return false;
      }
      rightGroups.pop();
      ipv4Tail = true;
    }
  } else if (!isCompressed && leftGroups.length > 0) {
    const last = leftGroups[leftGroups.length - 1] ?? '';
    if (last.includes('.')) {
      if (!isValidIpv4(last)) {
        return false;
      }
      leftGroups.pop();
      ipv4Tail = true;
    }
  }

  for (const group of leftGroups) {
    if (!HEXTET_RE.test(group)) {
      return false;
    }
  }
  for (const group of rightGroups) {
    if (!HEXTET_RE.test(group)) {
      return false;
    }
  }

  const totalHextets = leftGroups.length + rightGroups.length + (ipv4Tail ? 2 : 0);
  if (isCompressed) {
    return totalHextets < 8;
  }
  return totalHextets === 8;
}

export function isValidIpLiteral(candidate: string): boolean {
  if (!candidate || candidate.length > 45) {
    return false;
  }
  if (candidate.includes(':')) {
    return isValidIpv6(candidate);
  }
  return isValidIpv4(candidate);
}

/**
 * Extracts the client IP safely with explicit opt-in proxy header trust.
 *
 * Trust hierarchy:
 * 1. `cf-connecting-ip` — ONLY when `trustCfConnectingIp` is explicitly `true`.
 * 2. `x-real-ip` — ONLY when `trustXRealIp` is explicitly `true`.
 * 3. `x-forwarded-for` — NEVER reads the user-controlled leftmost entry blindly; reads
 *    strictly from the right at `trustedProxyHops` when `trustXForwardedFor` is `true`.
 * 4. Otherwise returns `'unknown'` so rate limiting still applies fail-safe.
 */
export function resolveClientIp(request: Request, config: TrustedProxyConfig = {}): string {
  if (config.trustCfConnectingIp === true) {
    const cfIp = request.headers.get('cf-connecting-ip')?.trim() ?? '';
    if (isValidIpLiteral(cfIp)) {
      return cfIp;
    }
  }

  if (config.trustXRealIp === true) {
    const realIp = request.headers.get('x-real-ip')?.trim() ?? '';
    if (isValidIpLiteral(realIp)) {
      return realIp;
    }
  }

  if (config.trustXForwardedFor === true) {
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
