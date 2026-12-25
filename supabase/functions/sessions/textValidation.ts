export const MAX_TEXT_CHARS = 20_000;
export const MAX_TEXT_BODY_BYTES = 128 * 1024; // 128 KiB raw JSON guard

export type TextKind = 'plain' | 'link' | 'code';

const ALLOWED_TEXT_KINDS: ReadonlySet<string> = new Set(['plain', 'link', 'code']);

export interface TextValidationSuccess {
  readonly ok: true;
  readonly textKind: TextKind;
  readonly textBody: string;
  readonly charCount: number;
}

export interface TextValidationFailure {
  readonly ok: false;
  readonly status: number;
  readonly code: string;
  readonly message: string;
}

export type ServerTextValidationResult = TextValidationSuccess | TextValidationFailure;

function countUnicodeChars(value: string): number {
  return Array.from(value).length;
}

function isSafeHttpUrl(raw: string): boolean {
  if (/[\s\u0000-\u001F\u007F]/.test(raw)) {
    // eslint-disable-line no-control-regex
    return false;
  }
  try {
    const parsed = new URL(raw);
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
 * Authoritative server-side validation for text, HTTP/HTTPS link, and C/C++ code transfers.
 * Preserves whitespace, indentation, line breaks, Unicode, emojis, and HTML-like syntax
 * unchanged (rendering is always plain text on the client, never raw HTML).
 */
export function validateServerTextSubmission(
  rawKind: unknown,
  rawBody: unknown,
): ServerTextValidationResult {
  if (typeof rawKind !== 'string' || !ALLOWED_TEXT_KINDS.has(rawKind)) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_TEXT_KIND',
      message: 'Content type must be plain, link, or code.',
    };
  }

  if (typeof rawBody !== 'string') {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_TEXT_BODY',
      message: 'Text content must be a string.',
    };
  }

  if (rawBody.includes('\u0000')) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_TEXT_CONTENT',
      message: 'Text content cannot contain null bytes.',
    };
  }

  if (rawBody.trim().length === 0) {
    return {
      ok: false,
      status: 400,
      code: 'EMPTY_TEXT',
      message: 'Enter text, a link, or code before sending.',
    };
  }

  const charCount = countUnicodeChars(rawBody);
  if (charCount > MAX_TEXT_CHARS) {
    return {
      ok: false,
      status: 413,
      code: 'TEXT_TOO_LONG',
      message: `Text content must be ${MAX_TEXT_CHARS.toLocaleString()} characters or fewer.`,
    };
  }

  const textKind = rawKind as TextKind;

  if (textKind === 'link') {
    const trimmed = rawBody.trim();
    if (!isSafeHttpUrl(trimmed)) {
      return {
        ok: false,
        status: 400,
        code: 'UNSUPPORTED_URL_SCHEME',
        message: 'Only valid http:// and https:// links are allowed.',
      };
    }
    return {
      ok: true,
      textKind,
      textBody: trimmed,
      charCount: countUnicodeChars(trimmed),
    };
  }

  return {
    ok: true,
    textKind,
    textBody: rawBody,
    charCount,
  };
}
