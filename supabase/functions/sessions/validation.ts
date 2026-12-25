const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OPAQUE_TOKEN_RE = /^[A-Za-z0-9_-]{32,128}$/;

export const MAX_JSON_BODY_BYTES = 16 * 1024; // 16 KiB cap for metadata/auth JSON bodies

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
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly reason: 'too_large' | 'malformed' };

/**
 * Reads an optional JSON request body with a strict byte ceiling (`maxBytes`).
 * Checks `Content-Length` up front and enforces the cap while streaming chunks
 * so oversized payloads cannot exhaust Edge Function memory.
 */
export async function parseOptionalJson(
  request: Request,
  maxBytes: number = MAX_JSON_BODY_BYTES,
): Promise<JsonParseResult> {
  const contentLengthHeader = request.headers.get('content-length');
  if (contentLengthHeader !== null && contentLengthHeader.trim().length > 0) {
    const contentLength = Number(contentLengthHeader);
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      return { ok: false, reason: 'too_large' };
    }
  }

  let rawBytes: Uint8Array;
  if (request.body) {
    const reader = request.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          total += value.byteLength;
          if (total > maxBytes) {
            await reader.cancel().catch(() => undefined);
            return { ok: false, reason: 'too_large' };
          }
          chunks.push(value);
        }
      }
    } catch {
      return { ok: false, reason: 'malformed' };
    }

    rawBytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      rawBytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
  } else {
    const rawText = await request.text();
    const encoded = new TextEncoder().encode(rawText);
    if (encoded.byteLength > maxBytes) {
      return { ok: false, reason: 'too_large' };
    }
    rawBytes = encoded;
  }

  if (rawBytes.byteLength === 0) {
    return { ok: true, value: null };
  }

  const raw = new TextDecoder('utf-8', { fatal: false }).decode(rawBytes);
  if (raw.trim().length === 0) {
    return { ok: true, value: null };
  }

  try {
    const parsed: unknown = JSON.parse(raw);
    return { ok: true, value: parsed };
  } catch {
    return { ok: false, reason: 'malformed' };
  }
}

export interface ParsedRoute {
  readonly kind:
    | 'create'
    | 'create_code'
    | 'claim_code'
    | 'join'
    | 'status'
    | 'cancel'
    | 'upload_url'
    | 'complete'
    | 'download_url'
    | 'text'
    | 'approve'
    | 'not_found'
    | 'method_not_allowed';
  readonly sessionId?: string;
}

const SESSIONS_PATH_RE = /^(?:\/functions\/v1)?\/sessions(?:\/(.*))?$/;

export function parseSessionsRoute(method: string, pathname: string): ParsedRoute {
  const normalized = pathname.replace(/\/+$/g, '') || '/';
  const match = SESSIONS_PATH_RE.exec(normalized);
  if (!match) {
    return { kind: 'not_found' };
  }

  const subPath = match[1] ?? '';

  if (subPath === '') {
    if (method === 'POST') return { kind: 'create' };
    return { kind: 'method_not_allowed' };
  }

  const segments = subPath.split('/').filter(Boolean);
  if (segments.length === 1) {
    const seg = segments[0] ?? '';
    if (seg === 'code') {
      return method === 'POST' ? { kind: 'create_code' } : { kind: 'method_not_allowed' };
    }
    if (seg === 'claim') {
      return method === 'POST' ? { kind: 'claim_code' } : { kind: 'method_not_allowed' };
    }
    if (method === 'GET') return { kind: 'status', sessionId: seg };
    if (method === 'DELETE') return { kind: 'cancel', sessionId: seg };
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
    if (action === 'text') {
      return method === 'POST' ? { kind: 'text', sessionId } : { kind: 'method_not_allowed' };
    }
    if (action === 'approve') {
      return method === 'POST' ? { kind: 'approve', sessionId } : { kind: 'method_not_allowed' };
    }
  }

  return { kind: 'not_found' };
}
