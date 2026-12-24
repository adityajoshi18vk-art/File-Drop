import { buildSecurityHeaders } from './cors.ts';

export interface ApiErrorBody {
  readonly error: string;
  readonly message: string;
}

export function jsonResponse(
  status: number,
  body: unknown,
  allowedOrigin?: string | null,
): Response {
  const headers = buildSecurityHeaders(allowedOrigin);
  headers.set('Content-Type', 'application/json; charset=utf-8');
  return new Response(JSON.stringify(body), { status, headers });
}

export function errorResponse(
  status: number,
  code: string,
  message: string,
  allowedOrigin?: string | null,
): Response {
  const body: ApiErrorBody = { error: code, message };
  return jsonResponse(status, body, allowedOrigin);
}
