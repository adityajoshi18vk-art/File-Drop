export type TextSegment =
  | { readonly kind: 'text'; readonly value: string }
  | { readonly kind: 'link'; readonly href: string; readonly label: string };

const URL_MATCH_RE = /https?:\/\/[^\s<>"']+/gi;
const TRAILING_PUNCT_RE = /[.,;:!?)]+$/;

/**
 * Allows ONLY `http:` and `https:` URLs. Rejects `javascript:`, `data:`,
 * `file:`, `vbscript:`, and malformed strings.
 */
export function isSafeHttpUrl(raw: string): boolean {
  const trimmed = raw.trim();
  // eslint-disable-next-line no-control-regex
  if (!trimmed || /[\s\u0000-\u001F\u007F]/.test(trimmed)) {
    return false;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return false;
    }
    // Reject embedded userinfo (e.g. https://trusted.example@evil.example) to prevent spoofing.
    if (parsed.username !== '' || parsed.password !== '') {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Splits plain text into safe inert text segments and validated HTTP/HTTPS link segments.
 * Never returns HTML strings and never accepts dangerous URL schemes.
 */
export function parseSafeTextSegments(text: string): readonly TextSegment[] {
  const segments: TextSegment[] = [];
  let cursor = 0;

  for (const match of text.matchAll(URL_MATCH_RE)) {
    const index = match.index ?? 0;
    const rawMatch = match[0];

    if (index > cursor) {
      segments.push({ kind: 'text', value: text.slice(cursor, index) });
    }

    const trailing = TRAILING_PUNCT_RE.exec(rawMatch)?.[0] ?? '';
    const candidate = trailing ? rawMatch.slice(0, -trailing.length) : rawMatch;

    if (isSafeHttpUrl(candidate)) {
      segments.push({ kind: 'link', href: candidate, label: candidate });
      if (trailing) {
        segments.push({ kind: 'text', value: trailing });
      }
    } else {
      segments.push({ kind: 'text', value: rawMatch });
    }

    cursor = index + rawMatch.length;
  }

  if (cursor < text.length) {
    segments.push({ kind: 'text', value: text.slice(cursor) });
  }

  return segments;
}
