const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OPAQUE_TOKEN_RE = /^[A-Za-z0-9_-]{32,128}$/;

export function isValidUuid(value: string): boolean {
  return UUID_RE.test(value);
}

export type BearerParseResult =
  | { readonly ok: true; readonly token: string }
  | { readonly ok: false; readonly reason: 'missing' | 'malformed' };

export function extractBearerToken(request: Request): BearerParseResult {
  const header = request.headers.get('authorization');
  if (!header || header.trim().length === 0) {
    return { ok: false, reason: 'missing' };
  }

  const parts = header.trim().split(/\s+/);
  if (parts.length !== 2 || parts[0]?.toLowerCase() !== 'bearer') {
    return { ok: false, reason: 'malformed' };
  }

  const token = parts[1]?.trim() ?? '';
  if (!OPAQUE_TOKEN_RE.test(token)) {
    return { ok: false, reason: 'malformed' };
  }

  return { ok: true, token };
}

export type JsonParseResult =
  { readonly ok: true; readonly value: unknown } | { readonly ok: false };

/**
 * Safely parses an optional JSON request body. Empty bodies succeed with `null`.
 */
export async function parseOptionalJson(request: Request): Promise<JsonParseResult> {
  const raw = await request.text();
  if (raw.trim().length === 0) {
    return { ok: true, value: null };
  }

  try {
    const parsed: unknown = JSON.parse(raw);
    return { ok: true, value: parsed };
  } catch {
    return { ok: false };
  }
}

export interface ParsedRoute {
  readonly kind:
    | 'create'
    | 'join'
    | 'status'
    | 'cancel'
    | 'upload_url'
    | 'complete'
    | 'download_url'
    | 'not_found'
    | 'method_not_allowed';
  readonly sessionId?: string;
}

/**
 * Extracts the sessions route relative to `/sessions` whether invoked directly
 * (`/sessions`, `/sessions/:id/join`) or behind Supabase's function prefix
 * (`/functions/v1/sessions`, `/functions/v1/sessions/:id/join`).
 */
export function parseSessionsRoute(method: string, pathname: string): ParsedRoute {
  const normalized = pathname.replace(/\/+$/g, '') || '/';
  const marker = '/sessions';
  const idx = normalized.indexOf(marker);
  const subPath = idx >= 0 ? normalized.slice(idx + marker.length) : normalized;

  if (subPath === '' || subPath === '/') {
    if (method === 'POST') return { kind: 'create' };
    return { kind: 'method_not_allowed' };
  }

  const segments = subPath.split('/').filter(Boolean);
  if (segments.length === 1) {
    const sessionId = segments[0] ?? '';
    if (method === 'GET') return { kind: 'status', sessionId };
    if (method === 'DELETE') return { kind: 'cancel', sessionId };
    return { kind: 'method_not_allowed' };
  }

  if (segments.length === 2) {
    const sessionId = segments[0] ?? '';
    const action = segments[1] ?? '';

    if (action === 'join') {
      return method === 'POST' ? { kind: 'join', sessionId } : { kind: 'method_not_allowed' };
    }
    if (action === 'upload-url') {
      return method === 'POST' ? { kind: 'upload_url', sessionId } : { kind: 'method_not_allowed' };
    }
    if (action === 'complete') {
      return method === 'POST' ? { kind: 'complete', sessionId } : { kind: 'method_not_allowed' };
    }
    if (action === 'download-url') {
      return method === 'GET'
        ? { kind: 'download_url', sessionId }
        : { kind: 'method_not_allowed' };
    }
  }

  return { kind: 'not_found' };
}
