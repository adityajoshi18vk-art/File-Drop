import { resolveClientIp, type TrustedProxyConfig } from './clientIp.ts';
import { buildSecurityHeaders, isOriginAllowed } from './cors.ts';
import {
  constantTimeEqual,
  generateCollectionCode,
  generateMatchNumber,
  generateOpaqueSecret,
  hmacSha256Hex,
  sha256Hex,
} from './crypto.ts';
import { errorResponse, jsonResponse } from './errors.ts';
import {
  MAX_FILE_SIZE_BYTES,
  inspectUploadedBytes,
  sanitizeDownloadFilename,
  validateUploadMetadata,
} from './fileValidation.ts';
import { purgeSessionStorageObjects } from './storageCleanup.ts';
import { MAX_TEXT_BODY_BYTES, validateServerTextSubmission } from './textValidation.ts';
import {
  CodeHashConflictError,
  type SessionRecord,
  type SessionRepository,
  type SessionRole,
  type StorageAdapter,
} from './types.ts';
import {
  extractBearerToken,
  isValidUuid,
  parseOptionalJson,
  parseSessionsRoute,
} from './validation.ts';

const SESSION_TTL_MS = 10 * 60 * 1000; // 10 minutes
const DOWNLOAD_URL_TTL_SECONDS = 60;
const DEFAULT_GLOBAL_STORAGE_CAP_BYTES = 500 * 1024 * 1024; // 500 MiB
const DEFAULT_GLOBAL_DAILY_UPLOAD_CAP = 500;
const DEFAULT_MAX_ACTIVE_SESSIONS = 500;
const DEFAULT_MAX_UPLOAD_URLS_PER_SESSION = 3;
const MIN_IP_HASH_PEPPER_LENGTH = 32;
const DEFAULT_SESSION_CREATE_RATE_LIMIT = 10;
const DEFAULT_JOIN_RATE_LIMIT = 20;
const DEFAULT_STATUS_IP_RATE_LIMIT = 600;
const DEFAULT_STATUS_SESSION_RATE_LIMIT = 400;
const DEFAULT_UPLOAD_RATE_LIMIT = 10;
const DEFAULT_COMPLETE_RATE_LIMIT = 20;
const DEFAULT_DOWNLOAD_RATE_LIMIT = 30;
const DEFAULT_CANCEL_RATE_LIMIT = 30;
const DEFAULT_TEXT_RATE_LIMIT = 20;
const DEFAULT_CODE_ATTEMPTS_RATE_LIMIT = 10;
const DEFAULT_GLOBAL_CODE_CLAIMS_RATE_LIMIT = 100;
const DEFAULT_APPROVE_RATE_LIMIT = 10;
const APPROVAL_WINDOW_SECONDS = 120;
const MAX_CODE_GENERATION_ATTEMPTS = 5;
const MIN_CODE_HMAC_KEY_LENGTH = 32;
const SIX_DIGIT_CODE_RE = /^\d{6}$/;
const RATE_LIMIT_WINDOW_SECONDS = 600; // 10 minutes
const DAILY_WINDOW_SECONDS = 86_400; // 24 hours

export interface SessionsHandlerConfig {
  readonly repository: SessionRepository;
  readonly storage: StorageAdapter;
  readonly allowedOrigins: readonly string[];
  readonly uploadsEnabled?: boolean;
  readonly allowZipUploads?: boolean;
  readonly globalStorageCapBytes?: number;
  readonly globalDailyUploadCap?: number;
  readonly maxActiveSessions?: number;
  readonly maxUploadUrlsPerSession?: number;
  readonly sessionCreateRateLimitPer10m?: number;
  readonly joinRateLimitPer10m?: number;
  readonly statusIpRateLimitPer10m?: number;
  readonly statusSessionRateLimitPer10m?: number;
  readonly uploadRateLimitPer10m?: number;
  readonly completeRateLimitPer10m?: number;
  readonly downloadRateLimitPer10m?: number;
  readonly cancelRateLimitPer10m?: number;
  readonly textRateLimitPer10m?: number;
  readonly codeAttemptsRateLimitPer10m?: number;
  readonly globalCodeClaimsPer10m?: number;
  readonly approveRateLimitPer10m?: number;
  readonly codeHmacKey?: string;
  readonly ipHashPepper?: string;
  readonly trustedProxy?: TrustedProxyConfig;
  readonly now?: () => Date;
}

function authenticateParticipant(session: SessionRecord, secretHash: string): SessionRole | null {
  const matchesReceiver =
    session.receiver_hash !== null && constantTimeEqual(session.receiver_hash, secretHash);
  const matchesSender =
    session.sender_hash !== null && constantTimeEqual(session.sender_hash, secretHash);

  if (matchesReceiver) {
    return 'receiver';
  }
  if (matchesSender) {
    return 'sender';
  }
  return null;
}

function isPendingClaimant(session: SessionRecord, secretHash: string): boolean {
  return (
    session.flow_type === 'code' &&
    session.status === 'awaiting_approval' &&
    Boolean(session.claim_receiver_hash) &&
    constantTimeEqual(session.claim_receiver_hash ?? '', secretHash)
  );
}

function buildRoleStatusPayload(session: SessionRecord, role: SessionRole, now: Date) {
  const isExpired =
    new Date(session.expires_at).getTime() <= now.getTime() ||
    (session.status === 'awaiting_approval' &&
      Boolean(session.claim_expires_at) &&
      new Date(session.claim_expires_at ?? '').getTime() <= now.getTime());
  const effectiveStatus =
    isExpired && !['done', 'expired', 'cancelled'].includes(session.status)
      ? 'expired'
      : session.status;
  const hasFile =
    session.file_name !== null && session.file_size !== null && session.mime_type !== null;

  if (role === 'receiver') {
    return {
      id: session.id,
      role: 'receiver' as const,
      status: effectiveStatus,
      match_number: session.match_number,
      expires_at: session.expires_at,
      claim_expires_at:
        effectiveStatus === 'awaiting_approval' ? (session.claim_expires_at ?? null) : null,
      phone_connected: session.sender_hash !== null && effectiveStatus !== 'waiting',
      can_download: effectiveStatus === 'ready' && !isExpired && hasFile,
      file:
        effectiveStatus === 'ready' && hasFile
          ? {
              name: session.file_name,
              size: session.file_size,
              mime_type: session.mime_type,
            }
          : null,
      text_body: effectiveStatus === 'ready' ? session.text_body : null,
      text_kind:
        effectiveStatus === 'ready'
          ? (session.text_kind ?? (session.text_body ? 'plain' : null))
          : null,
    };
  }

  return {
    id: session.id,
    role: 'sender' as const,
    status: effectiveStatus,
    match_number: session.match_number,
    expires_at: session.expires_at,
    claim_expires_at:
      effectiveStatus === 'awaiting_approval' ? (session.claim_expires_at ?? null) : null,
    can_download: false,
    file:
      (effectiveStatus === 'uploading' ||
        effectiveStatus === 'ready' ||
        effectiveStatus === 'awaiting_approval') &&
      hasFile
        ? {
            name: session.file_name,
            size: session.file_size,
            mime_type: session.mime_type,
          }
        : null,
  };
}

export function createSessionsHandler(config: SessionsHandlerConfig) {
  const nowFn = config.now ?? (() => new Date());
  const uploadsEnabled = config.uploadsEnabled ?? true;
  const allowZipUploads = config.allowZipUploads ?? false;
  const globalStorageCapBytes = config.globalStorageCapBytes ?? DEFAULT_GLOBAL_STORAGE_CAP_BYTES;
  const globalDailyUploadCap = config.globalDailyUploadCap ?? DEFAULT_GLOBAL_DAILY_UPLOAD_CAP;
  const maxActiveSessions = config.maxActiveSessions ?? DEFAULT_MAX_ACTIVE_SESSIONS;
  const maxUploadUrlsPerSession = Math.max(
    1,
    Math.min(3, config.maxUploadUrlsPerSession ?? DEFAULT_MAX_UPLOAD_URLS_PER_SESSION),
  );
  const sessionCreateRateLimit =
    config.sessionCreateRateLimitPer10m ?? DEFAULT_SESSION_CREATE_RATE_LIMIT;
  const joinRateLimit = config.joinRateLimitPer10m ?? DEFAULT_JOIN_RATE_LIMIT;
  const statusIpRateLimit = config.statusIpRateLimitPer10m ?? DEFAULT_STATUS_IP_RATE_LIMIT;
  const statusSessionRateLimit =
    config.statusSessionRateLimitPer10m ?? DEFAULT_STATUS_SESSION_RATE_LIMIT;
  const uploadRateLimitPer10m = config.uploadRateLimitPer10m ?? DEFAULT_UPLOAD_RATE_LIMIT;
  const completeRateLimit = config.completeRateLimitPer10m ?? DEFAULT_COMPLETE_RATE_LIMIT;
  const downloadRateLimit = config.downloadRateLimitPer10m ?? DEFAULT_DOWNLOAD_RATE_LIMIT;
  const cancelRateLimit = config.cancelRateLimitPer10m ?? DEFAULT_CANCEL_RATE_LIMIT;
  const textRateLimit = config.textRateLimitPer10m ?? DEFAULT_TEXT_RATE_LIMIT;
  const codeAttemptsRateLimit =
    config.codeAttemptsRateLimitPer10m ?? DEFAULT_CODE_ATTEMPTS_RATE_LIMIT;
  const globalCodeClaimsLimit =
    config.globalCodeClaimsPer10m ?? DEFAULT_GLOBAL_CODE_CLAIMS_RATE_LIMIT;
  const approveRateLimit = config.approveRateLimitPer10m ?? DEFAULT_APPROVE_RATE_LIMIT;
  const codeHmacKey = config.codeHmacKey?.trim() ?? '';
  const ipHashPepper = config.ipHashPepper?.trim() ?? '';
  const isIpPepperConfigured = ipHashPepper.length >= MIN_IP_HASH_PEPPER_LENGTH;

  function isCodeFlowConfigured(): boolean {
    return (
      codeHmacKey.length >= MIN_CODE_HMAC_KEY_LENGTH &&
      typeof config.repository.createCodeSession === 'function' &&
      (typeof config.repository.setCollectionCode === 'function' ||
        (typeof config.repository.finalizeCodeTextSession === 'function' &&
          typeof config.repository.finalizeCodeFileSession === 'function')) &&
      typeof config.repository.claimCodeSession === 'function' &&
      typeof config.repository.decideCodeClaim === 'function'
    );
  }

  async function finalizeCodeTextWithRetry(
    sessionId: string,
    senderHash: string,
    textBody: string,
    textKind: 'plain' | 'link' | 'code',
    now: Date,
  ): Promise<
    | { readonly ok: true; readonly code: string; readonly expiresAt: string }
    | { readonly ok: false; readonly status: number; readonly error: string; readonly message: string }
  > {
    const codeExpiresAt = new Date(now.getTime() + SESSION_TTL_MS).toISOString();
    for (let attempt = 1; attempt <= MAX_CODE_GENERATION_ATTEMPTS; attempt += 1) {
      const candidateCode = generateCollectionCode();
      const codeHash = await hmacSha256Hex(codeHmacKey, candidateCode);
      try {
        const result = await config.repository.finalizeCodeTextSession!(
          sessionId,
          senderHash,
          textBody,
          textKind,
          codeHash,
          codeExpiresAt,
        );
        if (!result.ok) {
          if (result.error_code === 'SESSION_EXPIRED') {
            return {
              ok: false,
              status: 410,
              error: 'SESSION_EXPIRED',
              message: 'This session has expired.',
            };
          }
          if (result.error_code === 'SESSION_CANCELLED') {
            return {
              ok: false,
              status: 409,
              error: 'SESSION_CANCELLED',
              message: 'This session was cancelled.',
            };
          }
          return {
            ok: false,
            status: 409,
            error: result.error_code ?? 'INVALID_TRANSITION',
            message: 'Could not save text for this session.',
          };
        }
        return { ok: true, code: candidateCode, expiresAt: result.expires_at ?? codeExpiresAt };
      } catch (error) {
        if (error instanceof CodeHashConflictError) {
          continue;
        }
        throw error;
      }
    }
    return {
      ok: false,
      status: 503,
      error: 'SERVICE_UNAVAILABLE',
      message: 'Could not generate a unique collection code right now. Try again.',
    };
  }

  async function finalizeCodeFileWithRetry(
    sessionId: string,
    senderHash: string,
    fileSize: number,
    mimeType: string,
    now: Date,
  ): Promise<
    | { readonly ok: true; readonly code: string; readonly expiresAt: string }
    | { readonly ok: false; readonly error_code: string | null; readonly status: number; readonly error: string; readonly message: string }
  > {
    const codeExpiresAt = new Date(now.getTime() + SESSION_TTL_MS).toISOString();
    for (let attempt = 1; attempt <= MAX_CODE_GENERATION_ATTEMPTS; attempt += 1) {
      const candidateCode = generateCollectionCode();
      const codeHash = await hmacSha256Hex(codeHmacKey, candidateCode);
      try {
        const result = await config.repository.finalizeCodeFileSession!(
          sessionId,
          senderHash,
          fileSize,
          mimeType,
          codeHash,
          codeExpiresAt,
        );
        if (!result.ok) {
          if (result.error_code === 'SESSION_EXPIRED') {
            return {
              ok: false,
              error_code: 'SESSION_EXPIRED',
              status: 410,
              error: 'SESSION_EXPIRED',
              message: 'This session expired while verifying the file. The file was deleted.',
            };
          }
          if (result.error_code === 'SESSION_CANCELLED') {
            return {
              ok: false,
              error_code: 'SESSION_CANCELLED',
              status: 409,
              error: 'SESSION_CANCELLED',
              message: 'This session was cancelled. The uploaded file was deleted.',
            };
          }
          return {
            ok: false,
            error_code: result.error_code,
            status: 409,
            error: result.error_code ?? 'INVALID_TRANSITION',
            message: 'Could not finalize this upload.',
          };
        }
        return { ok: true, code: candidateCode, expiresAt: result.expires_at ?? codeExpiresAt };
      } catch (error) {
        if (error instanceof CodeHashConflictError) {
          continue;
        }
        throw error;
      }
    }
    return {
      ok: false,
      error_code: 'SERVICE_UNAVAILABLE',
      status: 503,
      error: 'SERVICE_UNAVAILABLE',
      message: 'Could not generate a unique collection code right now. Try again.',
    };
  }

  async function issueCollectionCodeWithRetry(
    sessionId: string,
    senderHash: string,
    now: Date,
  ): Promise<
    | { readonly ok: true; readonly code: string; readonly expiresAt: string }
    | { readonly ok: false; readonly response: Response }
  > {
    if (!config.repository.setCollectionCode) {
      return {
        ok: false,
        response: errorResponse(
          503,
          'CODE_FLOW_NOT_CONFIGURED',
          'Collection codes are temporarily unavailable.',
        ),
      };
    }

    const codeExpiresAt = new Date(now.getTime() + SESSION_TTL_MS).toISOString();

    for (let attempt = 1; attempt <= MAX_CODE_GENERATION_ATTEMPTS; attempt += 1) {
      const candidateCode = generateCollectionCode();
      const codeHash = await hmacSha256Hex(codeHmacKey, candidateCode);
      try {
        const result = await config.repository.setCollectionCode(
          sessionId,
          senderHash,
          codeHash,
          codeExpiresAt,
        );
        if (!result.ok) {
          return {
            ok: false,
            response: errorResponse(
              409,
              result.error_code ?? 'INVALID_TRANSITION',
              'Could not issue a collection code for this session.',
            ),
          };
        }
        return {
          ok: true,
          code: candidateCode,
          expiresAt: result.expires_at ?? codeExpiresAt,
        };
      } catch (error) {
        if (error instanceof CodeHashConflictError) {
          continue; // Retry strictly on genuine sessions_code_hash_uidx conflict.
        }
        throw error;
      }
    }

    return {
      ok: false,
      response: errorResponse(
        503,
        'SERVICE_UNAVAILABLE',
        'Could not generate a unique collection code right now. Try again.',
      ),
    };
  }
  const trustedProxy = config.trustedProxy ?? {};

  async function enforceRateLimit(
    bucketKey: string,
    limit: number,
    windowSeconds: number,
    message: string,
    corsOrigin: string | null,
  ): Promise<Response | null> {
    const result = await config.repository.checkRateLimit(bucketKey, limit, windowSeconds);
    if (!result.allowed) {
      const response = errorResponse(429, 'RATE_LIMITED', message, corsOrigin);
      response.headers.set('Retry-After', String(result.retry_after_seconds));
      return response;
    }
    return null;
  }

  async function getIpHash(request: Request): Promise<string> {
    return sha256Hex(`${ipHashPepper}:${resolveClientIp(request, trustedProxy)}`);
  }

  return async function handleRequest(request: Request): Promise<Response> {
    const requestOrigin = request.headers.get('origin');
    const originAllowed =
      requestOrigin === null || isOriginAllowed(requestOrigin, config.allowedOrigins);
    const corsOrigin = requestOrigin !== null && originAllowed ? requestOrigin : null;

    if (!originAllowed) {
      return errorResponse(
        403,
        'ORIGIN_NOT_ALLOWED',
        'This origin is not allowed to call this API.',
      );
    }

    if (request.method === 'OPTIONS') {
      const headers = buildSecurityHeaders(corsOrigin);
      return new Response(null, { status: 204, headers });
    }

    try {
      const url = new URL(request.url);
      const route = parseSessionsRoute(request.method, url.pathname);

      if (route.kind === 'not_found') {
        return errorResponse(404, 'NOT_FOUND', 'Endpoint not found.', corsOrigin);
      }

      if (route.kind === 'method_not_allowed') {
        return errorResponse(
          405,
          'METHOD_NOT_ALLOWED',
          'HTTP method is not allowed for this route.',
          corsOrigin,
        );
      }

      // Fail closed if IP_HASH_PEPPER is missing or too short so raw IPs are never unsalted-hashed.
      if (!isIpPepperConfigured) {
        return errorResponse(
          503,
          'SERVICE_UNAVAILABLE',
          'Rate limiting security configuration is incomplete.',
          corsOrigin,
        );
      }

      // -----------------------------------------------------------------------
      // POST /sessions
      // -----------------------------------------------------------------------
      if (route.kind === 'create') {
        const parsedBody = await parseOptionalJson(request);
        if (!parsedBody.ok) {
          if (parsedBody.reason === 'too_large') {
            return errorResponse(
              413,
              'PAYLOAD_TOO_LARGE',
              'Request body exceeds the maximum allowed size.',
              corsOrigin,
            );
          }
          return errorResponse(
            400,
            'MALFORMED_JSON',
            'Request body must be valid JSON.',
            corsOrigin,
          );
        }

        const ipHash = await getIpHash(request);
        const limited = await enforceRateLimit(
          `session_create:${ipHash}`,
          sessionCreateRateLimit,
          RATE_LIMIT_WINDOW_SECONDS,
          'Too many new sessions created. Wait a few minutes and try again.',
          corsOrigin,
        );
        if (limited) return limited;

        const activeCount = await config.repository.countActiveSessions();
        if (activeCount >= maxActiveSessions) {
          return errorResponse(
            503,
            'CAPACITY_REACHED',
            'File Drop is temporarily busy. Try again in a few minutes.',
            corsOrigin,
          );
        }

        const now = nowFn();
        const sessionId = crypto.randomUUID();
        const receiverSecret = generateOpaqueSecret();
        const joinToken = generateOpaqueSecret();
        const matchNumber = generateMatchNumber();
        const expiresAt = new Date(now.getTime() + SESSION_TTL_MS).toISOString();

        const [receiverHash, joinHash] = await Promise.all([
          sha256Hex(receiverSecret),
          sha256Hex(joinToken),
        ]);

        const created = await config.repository.createSession({
          id: sessionId,
          receiver_hash: receiverHash,
          join_hash: joinHash,
          match_number: matchNumber,
          expires_at: expiresAt,
        });

        return jsonResponse(
          201,
          {
            id: created.id,
            receiver_secret: receiverSecret,
            join_token: joinToken,
            match_number: created.match_number,
            status: created.status,
            expires_at: created.expires_at,
          },
          corsOrigin,
        );
      }

      // -----------------------------------------------------------------------
      // POST /sessions/code (phone creates upload-first code session)
      // -----------------------------------------------------------------------
      if (route.kind === 'create_code') {
        if (!isCodeFlowConfigured()) {
          return errorResponse(
            503,
            'CODE_FLOW_NOT_CONFIGURED',
            'Collection codes are temporarily unavailable.',
            corsOrigin,
          );
        }

        const ipHash = await getIpHash(request);
        const limited = await enforceRateLimit(
          `session_create:${ipHash}`,
          sessionCreateRateLimit,
          RATE_LIMIT_WINDOW_SECONDS,
          'Too many new sessions created. Wait a few minutes and try again.',
          corsOrigin,
        );
        if (limited) return limited;

        const activeCount = await config.repository.countActiveSessions();
        if (activeCount >= maxActiveSessions) {
          return errorResponse(
            503,
            'CAPACITY_REACHED',
            'File Drop is temporarily busy. Try again in a few minutes.',
            corsOrigin,
          );
        }

        const now = nowFn();
        const sessionId = crypto.randomUUID();
        const senderSecret = generateOpaqueSecret();
        const matchNumber = generateMatchNumber();
        const expiresAt = new Date(now.getTime() + SESSION_TTL_MS).toISOString();
        const senderHash = await sha256Hex(senderSecret);

        const created = await config.repository.createCodeSession!({
          id: sessionId,
          sender_hash: senderHash,
          match_number: matchNumber,
          expires_at: expiresAt,
        });

        return jsonResponse(
          201,
          {
            id: created.id,
            flow_type: 'code',
            sender_secret: senderSecret,
            match_number: created.match_number,
            status: created.status,
            expires_at: created.expires_at,
          },
          corsOrigin,
        );
      }

      // -----------------------------------------------------------------------
      // POST /sessions/claim (PC submits 6-digit collection code)
      // -----------------------------------------------------------------------
      if (route.kind === 'claim_code') {
        if (!isCodeFlowConfigured()) {
          return errorResponse(
            503,
            'CODE_FLOW_NOT_CONFIGURED',
            'Collection codes are temporarily unavailable.',
            corsOrigin,
          );
        }

        const ipHash = await getIpHash(request);
        const ipLimited = await enforceRateLimit(
          `code_claim:${ipHash}`,
          codeAttemptsRateLimit,
          RATE_LIMIT_WINDOW_SECONDS,
          'Too many code attempts. Wait a few minutes and try again.',
          corsOrigin,
        );
        if (ipLimited) return ipLimited;

        const globalLimited = await enforceRateLimit(
          'global:code_claims',
          globalCodeClaimsLimit,
          RATE_LIMIT_WINDOW_SECONDS,
          'Collection service is busy. Try again in a few minutes.',
          corsOrigin,
        );
        if (globalLimited) return globalLimited;

        const parsedBody = await parseOptionalJson(request);
        if (!parsedBody.ok) {
          if (parsedBody.reason === 'too_large') {
            return errorResponse(
              413,
              'PAYLOAD_TOO_LARGE',
              'Request body exceeds the maximum allowed size.',
              corsOrigin,
            );
          }
          return errorResponse(
            404,
            'INVALID_OR_EXPIRED_CODE',
            'This code is invalid, expired, or already used.',
            corsOrigin,
          );
        }
        if (typeof parsedBody.value !== 'object' || parsedBody.value === null) {
          return errorResponse(
            404,
            'INVALID_OR_EXPIRED_CODE',
            'This code is invalid, expired, or already used.',
            corsOrigin,
          );
        }

        const rawCode = (parsedBody.value as Record<string, unknown>)['code'];
        if (typeof rawCode !== 'string' || !SIX_DIGIT_CODE_RE.test(rawCode.trim())) {
          return errorResponse(
            404,
            'INVALID_OR_EXPIRED_CODE',
            'This code is invalid, expired, or already used.',
            corsOrigin,
          );
        }

        const receiverSecret = generateOpaqueSecret();
        const [codeHash, claimReceiverHash] = await Promise.all([
          hmacSha256Hex(codeHmacKey, rawCode.trim()),
          sha256Hex(receiverSecret),
        ]);

        const claim = await config.repository.claimCodeSession!(
          codeHash,
          claimReceiverHash,
          APPROVAL_WINDOW_SECONDS,
        );

        if (!claim.ok || !claim.id) {
          return errorResponse(
            404,
            'INVALID_OR_EXPIRED_CODE',
            'This code is invalid, expired, or already used.',
            corsOrigin,
          );
        }

        return jsonResponse(
          200,
          {
            id: claim.id,
            receiver_secret: receiverSecret,
            match_number: claim.match_number,
            status: 'awaiting_approval',
            claim_expires_at: claim.claim_expires_at,
            expires_at: claim.expires_at,
          },
          corsOrigin,
        );
      }

      const sessionId = route.sessionId ?? '';
      if (!isValidUuid(sessionId)) {
        return errorResponse(
          400,
          'INVALID_SESSION_ID',
          'Session ID must be a valid UUID.',
          corsOrigin,
        );
      }

      // -----------------------------------------------------------------------
      // POST /sessions/:id/join
      // -----------------------------------------------------------------------
      if (route.kind === 'join') {
        const ipHash = await getIpHash(request);
        const limited = await enforceRateLimit(
          `join:${ipHash}`,
          joinRateLimit,
          RATE_LIMIT_WINDOW_SECONDS,
          'Too many join attempts. Wait a few minutes and try again.',
          corsOrigin,
        );
        if (limited) return limited;

        const parsedBody = await parseOptionalJson(request);
        if (!parsedBody.ok) {
          if (parsedBody.reason === 'too_large') {
            return errorResponse(
              413,
              'PAYLOAD_TOO_LARGE',
              'Request body exceeds the maximum allowed size.',
              corsOrigin,
            );
          }
          return errorResponse(
            400,
            'MALFORMED_JSON',
            'Request body must be valid JSON.',
            corsOrigin,
          );
        }

        const bearer = extractBearerToken(request);
        if (!bearer.ok) {
          if (bearer.reason === 'missing') {
            return errorResponse(
              401,
              'MISSING_AUTHORIZATION',
              'Authorization Bearer token is required.',
              corsOrigin,
            );
          }
          return errorResponse(401, 'INVALID_JOIN_TOKEN', 'Join token is invalid.', corsOrigin);
        }

        const senderSecret = generateOpaqueSecret();
        const [joinHash, senderHash] = await Promise.all([
          sha256Hex(bearer.token),
          sha256Hex(senderSecret),
        ]);

        const result = await config.repository.joinSession(sessionId, joinHash, senderHash);
        if (!result.ok) {
          switch (result.error_code) {
            case 'SESSION_NOT_FOUND':
              return errorResponse(404, 'SESSION_NOT_FOUND', 'Session was not found.', corsOrigin);
            case 'INVALID_JOIN_TOKEN':
              return errorResponse(401, 'INVALID_JOIN_TOKEN', 'Join token is invalid.', corsOrigin);
            case 'SESSION_EXPIRED':
              return errorResponse(
                410,
                'SESSION_EXPIRED',
                'This session has expired. Create a new QR code on the computer.',
                corsOrigin,
              );
            case 'SESSION_ALREADY_JOINED':
              return errorResponse(
                409,
                'SESSION_ALREADY_JOINED',
                'Another phone has already joined this session.',
                corsOrigin,
              );
            case 'SESSION_CANCELLED':
              return errorResponse(
                409,
                'SESSION_CANCELLED',
                'This session was cancelled.',
                corsOrigin,
              );
            default:
              return errorResponse(409, 'SESSION_CLOSED', 'This session is closed.', corsOrigin);
          }
        }

        return jsonResponse(
          200,
          {
            id: sessionId,
            sender_secret: senderSecret,
            match_number: result.match_number,
            status: 'joined',
            expires_at: result.expires_at,
          },
          corsOrigin,
        );
      }

      // -----------------------------------------------------------------------
      // Pre-lookup per-IP rate limiting (prevents unauthenticated DB read floods)
      // -----------------------------------------------------------------------
      const ipHash = await getIpHash(request);
      let preLookupLimit: Response | null = null;
      switch (route.kind) {
        case 'status':
          preLookupLimit = await enforceRateLimit(
            `status_ip:${ipHash}`,
            statusIpRateLimit,
            RATE_LIMIT_WINDOW_SECONDS,
            'Too many status requests. Slow down and try again shortly.',
            corsOrigin,
          );
          break;
        case 'text':
          preLookupLimit = await enforceRateLimit(
            `text:${ipHash}`,
            textRateLimit,
            RATE_LIMIT_WINDOW_SECONDS,
            'Too many text submissions. Wait a few minutes and try again.',
            corsOrigin,
          );
          break;
        case 'approve':
          preLookupLimit = await enforceRateLimit(
            `approve:${ipHash}`,
            approveRateLimit,
            RATE_LIMIT_WINDOW_SECONDS,
            'Too many approval requests. Wait a moment and try again.',
            corsOrigin,
          );
          break;
        case 'upload_url':
          preLookupLimit = await enforceRateLimit(
            `upload:${ipHash}`,
            uploadRateLimitPer10m,
            RATE_LIMIT_WINDOW_SECONDS,
            'Too many upload requests. Wait a few minutes and try again.',
            corsOrigin,
          );
          break;
        case 'complete':
          preLookupLimit = await enforceRateLimit(
            `complete:${ipHash}`,
            completeRateLimit,
            RATE_LIMIT_WINDOW_SECONDS,
            'Too many upload completion requests. Wait a few minutes and try again.',
            corsOrigin,
          );
          break;
        case 'download_url':
          preLookupLimit = await enforceRateLimit(
            `download:${ipHash}`,
            downloadRateLimit,
            RATE_LIMIT_WINDOW_SECONDS,
            'Too many download link requests. Wait a few minutes and try again.',
            corsOrigin,
          );
          break;
        case 'cancel':
          preLookupLimit = await enforceRateLimit(
            `cancel:${ipHash}`,
            cancelRateLimit,
            RATE_LIMIT_WINDOW_SECONDS,
            'Too many cancel requests. Wait a few minutes and try again.',
            corsOrigin,
          );
          break;
        default:
          break;
      }
      if (preLookupLimit) return preLookupLimit;

      // -----------------------------------------------------------------------
      // Shared authentication for session-scoped endpoints
      // -----------------------------------------------------------------------
      const bearer = extractBearerToken(request);
      if (!bearer.ok) {
        if (bearer.reason === 'missing') {
          return errorResponse(
            401,
            'MISSING_AUTHORIZATION',
            'Authorization Bearer secret is required.',
            corsOrigin,
          );
        }
        return errorResponse(401, 'UNAUTHORIZED', 'Session credentials are invalid.', corsOrigin);
      }

      const secretHash = await sha256Hex(bearer.token);
      const session = await config.repository.getSessionById(sessionId);
      if (!session) {
        return errorResponse(404, 'SESSION_NOT_FOUND', 'Session was not found.', corsOrigin);
      }

      const role = authenticateParticipant(session, secretHash);
      const pendingClaimant = role === null && isPendingClaimant(session, secretHash);

      // Pending claimant may ONLY read GET /sessions/:id in awaiting_approval state
      // with zero access to filename, size, text_body, or download-url.
      if (pendingClaimant && route.kind === 'status') {
        const sessionLimited = await enforceRateLimit(
          `status_session:${sessionId}`,
          statusSessionRateLimit,
          RATE_LIMIT_WINDOW_SECONDS,
          'Too many status checks for this session. Slow down and try again.',
          corsOrigin,
        );
        if (sessionLimited) return sessionLimited;

        const now = nowFn();
        const expired =
          new Date(session.expires_at).getTime() <= now.getTime() ||
          (Boolean(session.claim_expires_at) &&
            new Date(session.claim_expires_at ?? '').getTime() <= now.getTime());
        if (expired) {
          await config.repository.expireSessionIfOverdue(sessionId);
          return jsonResponse(
            200,
            {
              id: session.id,
              role: 'receiver',
              status: 'expired',
              match_number: session.match_number,
              expires_at: session.expires_at,
              claim_expires_at: null,
              phone_connected: true,
              can_download: false,
              file: null,
              text_body: null,
              text_kind: null,
            },
            corsOrigin,
          );
        }

        return jsonResponse(
          200,
          {
            id: session.id,
            role: 'receiver',
            status: 'awaiting_approval',
            match_number: session.match_number,
            expires_at: session.expires_at,
            claim_expires_at: session.claim_expires_at ?? null,
            phone_connected: true,
            can_download: false,
            file: null,
            text_body: null,
            text_kind: null,
          },
          corsOrigin,
        );
      }

      if (!role) {
        return errorResponse(401, 'UNAUTHORIZED', 'Session credentials are invalid.', corsOrigin);
      }

      const now = nowFn();

      // -----------------------------------------------------------------------
      // GET /sessions/:id
      // -----------------------------------------------------------------------
      if (route.kind === 'status') {
        const sessionLimited = await enforceRateLimit(
          `status_session:${sessionId}`,
          statusSessionRateLimit,
          RATE_LIMIT_WINDOW_SECONDS,
          'Too many status checks for this session. Slow down and try again.',
          corsOrigin,
        );
        if (sessionLimited) return sessionLimited;

        let current = session;
        if (
          new Date(session.expires_at).getTime() <= now.getTime() &&
          !['done', 'expired', 'cancelled'].includes(session.status)
        ) {
          const expired = await config.repository.expireSessionIfOverdue(sessionId);
          if (expired) {
            current = expired;
          }
        }

        return jsonResponse(200, buildRoleStatusPayload(current, role, now), corsOrigin);
      }

      // -----------------------------------------------------------------------
      // POST /sessions/:id/text (sender only — plain text, http/https link, or code)
      // -----------------------------------------------------------------------
      if (route.kind === 'text') {
        if (role !== 'sender') {
          return errorResponse(
            403,
            'FORBIDDEN',
            'Only the paired sender can submit text.',
            corsOrigin,
          );
        }

        if (!uploadsEnabled) {
          return errorResponse(
            503,
            'UPLOADS_DISABLED',
            'Transfers are temporarily turned off. Try again later.',
            corsOrigin,
          );
        }

        if (session.status === 'cancelled') {
          return errorResponse(409, 'SESSION_CANCELLED', 'This session was cancelled.', corsOrigin);
        }

        if (
          session.status === 'expired' ||
          new Date(session.expires_at).getTime() <= now.getTime()
        ) {
          await config.repository.expireSessionIfOverdue(sessionId);
          return errorResponse(
            410,
            'SESSION_EXPIRED',
            'This session has expired. Create a new QR code on the computer.',
            corsOrigin,
          );
        }

        if (session.status === 'ready') {
          if (
            session.flow_type === 'code' &&
            !session.code_hash &&
            !session.receiver_hash &&
            session.text_body !== null
          ) {
            const issued = await issueCollectionCodeWithRetry(sessionId, secretHash, now);
            if (!issued.ok) {
              const errPayload = (await issued.response.json()) as {
                error: string;
                message: string;
              };
              return errorResponse(
                issued.response.status,
                errPayload.error,
                errPayload.message,
                corsOrigin,
              );
            }
            return jsonResponse(
              200,
              {
                id: sessionId,
                status: 'ready',
                text_kind: session.text_kind ?? 'plain',
                char_count: [...session.text_body].length,
                collection_code: issued.code,
                expires_at: issued.expiresAt,
              },
              corsOrigin,
            );
          }
          return errorResponse(
            409,
            'SESSION_ALREADY_READY',
            'Content has already been submitted for this session.',
            corsOrigin,
          );
        }

        if (session.status !== 'joined') {
          return errorResponse(
            409,
            'INVALID_TRANSITION',
            'This session cannot accept text right now.',
            corsOrigin,
          );
        }

        const contentLengthHeader = Number(request.headers.get('content-length'));
        if (Number.isFinite(contentLengthHeader) && contentLengthHeader > MAX_TEXT_BODY_BYTES) {
          return errorResponse(
            413,
            'PAYLOAD_TOO_LARGE',
            'Text payload exceeds the maximum allowed size.',
            corsOrigin,
          );
        }

        const rawBody = await request.text();
        if (new TextEncoder().encode(rawBody).byteLength > MAX_TEXT_BODY_BYTES) {
          return errorResponse(
            413,
            'PAYLOAD_TOO_LARGE',
            'Text payload exceeds the maximum allowed size.',
            corsOrigin,
          );
        }

        let parsed: unknown;
        try {
          parsed = JSON.parse(rawBody) as unknown;
        } catch {
          return errorResponse(
            400,
            'MALFORMED_JSON',
            'Request body must be valid JSON.',
            corsOrigin,
          );
        }

        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
          return errorResponse(
            400,
            'MALFORMED_JSON',
            'Request body must be a JSON object with text_kind and text_body.',
            corsOrigin,
          );
        }

        const bodyObj = parsed as Record<string, unknown>;
        const validation = validateServerTextSubmission(bodyObj['text_kind'], bodyObj['text_body']);
        if (!validation.ok) {
          return errorResponse(validation.status, validation.code, validation.message, corsOrigin);
        }

        // Code-flow sessions MUST finalize payload + ready + code_hash atomically so
        // PostgreSQL's strict sessions_state_requirements constraint is never violated.
        if (
          session.flow_type === 'code' &&
          typeof config.repository.finalizeCodeTextSession === 'function'
        ) {
          if (!isCodeFlowConfigured()) {
            return errorResponse(
              503,
              'CODE_FLOW_NOT_CONFIGURED',
              'Collection codes are temporarily unavailable.',
              corsOrigin,
            );
          }
          const finalized = await finalizeCodeTextWithRetry(
            sessionId,
            secretHash,
            validation.textBody,
            validation.textKind,
            now,
          );
          if (!finalized.ok) {
            return errorResponse(finalized.status, finalized.error, finalized.message, corsOrigin);
          }
          return jsonResponse(
            200,
            {
              id: sessionId,
              status: 'ready',
              text_kind: validation.textKind,
              char_count: validation.charCount,
              collection_code: finalized.code,
              expires_at: finalized.expiresAt,
            },
            corsOrigin,
          );
        }

        const transition = await config.repository.transitionSession(
          sessionId,
          'sender',
          secretHash,
          'ready',
          {
            text_body: validation.textBody,
            text_kind: validation.textKind,
          },
        );

        if (!transition.ok) {
          if (transition.error_code === 'SESSION_EXPIRED') {
            return errorResponse(410, 'SESSION_EXPIRED', 'This session has expired.', corsOrigin);
          }
          if (transition.error_code === 'SESSION_CANCELLED') {
            return errorResponse(
              409,
              'SESSION_CANCELLED',
              'This session was cancelled.',
              corsOrigin,
            );
          }
          return errorResponse(
            409,
            'INVALID_TRANSITION',
            'Could not save text for this session.',
            corsOrigin,
          );
        }

        let collectionCode: string | undefined;
        let finalExpiresAt = transition.expires_at ?? session.expires_at;
        if (session.flow_type === 'code') {
          const issued = await issueCollectionCodeWithRetry(sessionId, secretHash, now);
          if (!issued.ok) {
            const errPayload = (await issued.response.json()) as {
              error: string;
              message: string;
            };
            return errorResponse(
              issued.response.status,
              errPayload.error,
              errPayload.message,
              corsOrigin,
            );
          }
          collectionCode = issued.code;
          finalExpiresAt = issued.expiresAt;
        }

        return jsonResponse(
          200,
          {
            id: sessionId,
            status: 'ready',
            text_kind: validation.textKind,
            char_count: validation.charCount,
            ...(collectionCode ? { collection_code: collectionCode } : {}),
            expires_at: finalExpiresAt,
          },
          corsOrigin,
        );
      }

      // -----------------------------------------------------------------------
      // POST /sessions/:id/approve (code-flow sender approves or rejects claim)
      // -----------------------------------------------------------------------
      if (route.kind === 'approve') {
        if (!isCodeFlowConfigured()) {
          return errorResponse(
            503,
            'CODE_FLOW_NOT_CONFIGURED',
            'Collection codes are temporarily unavailable.',
            corsOrigin,
          );
        }

        if (role !== 'sender' || session.flow_type !== 'code') {
          return errorResponse(
            403,
            'FORBIDDEN',
            'Only the uploading phone can approve or reject a claim.',
            corsOrigin,
          );
        }

        const parsedBody = await parseOptionalJson(request);
        if (!parsedBody.ok) {
          if (parsedBody.reason === 'too_large') {
            return errorResponse(
              413,
              'PAYLOAD_TOO_LARGE',
              'Request body exceeds the maximum allowed size.',
              corsOrigin,
            );
          }
          return errorResponse(
            400,
            'MALFORMED_JSON',
            'Request body must contain decision: "approve" or "reject".',
            corsOrigin,
          );
        }
        if (typeof parsedBody.value !== 'object' || parsedBody.value === null) {
          return errorResponse(
            400,
            'MALFORMED_JSON',
            'Request body must contain decision: "approve" or "reject".',
            corsOrigin,
          );
        }

        const decision = (parsedBody.value as Record<string, unknown>)['decision'];
        if (decision !== 'approve' && decision !== 'reject') {
          return errorResponse(
            400,
            'INVALID_DECISION',
            'Decision must be "approve" or "reject".',
            corsOrigin,
          );
        }

        const result = await config.repository.decideCodeClaim!(sessionId, secretHash, decision);
        if (!result.ok) {
          if (result.error_code === 'CLAIM_EXPIRED') {
            let fileDeleted = false;
            try {
              const purge = await purgeSessionStorageObjects(config.storage, sessionId, [
                result.previous_file_path,
                session.file_path,
                ...(session.issued_upload_paths ?? []),
              ]);
              if (purge.listSucceeded) {
                await config.repository.markStorageDeleted(sessionId);
                fileDeleted = true;
              }
            } catch {
              fileDeleted = false;
            }
            return jsonResponse(
              410,
              {
                error: 'CLAIM_EXPIRED',
                message: 'The approval window expired and this session was closed.',
                status: 'expired',
                file_deleted: fileDeleted,
                deletion_status: fileDeleted ? 'deleted' : 'pending_cleanup',
              },
              corsOrigin,
            );
          }

          if (result.error_code === 'FORBIDDEN') {
            return errorResponse(
              403,
              'FORBIDDEN',
              'Only the uploading phone can approve or reject a claim.',
              corsOrigin,
            );
          }

          return errorResponse(
            409,
            'INVALID_TRANSITION',
            'There is no pending claim to approve or reject.',
            corsOrigin,
          );
        }

        if (decision === 'reject') {
          let fileDeleted = false;
          try {
            const purge = await purgeSessionStorageObjects(config.storage, sessionId, [
              result.previous_file_path,
              session.file_path,
              ...(session.issued_upload_paths ?? []),
            ]);
            if (purge.listSucceeded) {
              await config.repository.markStorageDeleted(sessionId);
              fileDeleted = true;
            }
          } catch {
            fileDeleted = false;
          }

          return jsonResponse(
            200,
            {
              id: sessionId,
              status: 'cancelled',
              decision: 'reject',
              file_deleted: fileDeleted,
              deletion_status: fileDeleted ? 'deleted' : 'pending_cleanup',
              expires_at: result.expires_at ?? session.expires_at,
            },
            corsOrigin,
          );
        }

        return jsonResponse(
          200,
          {
            id: sessionId,
            status: 'ready',
            decision: 'approve',
            expires_at: result.expires_at ?? session.expires_at,
          },
          corsOrigin,
        );
      }

      // -----------------------------------------------------------------------
      // POST /sessions/:id/upload-url (sender only)
      // -----------------------------------------------------------------------
      if (route.kind === 'upload_url') {
        if (role !== 'sender') {
          return errorResponse(
            403,
            'FORBIDDEN',
            'Only the paired sender can request an upload link.',
            corsOrigin,
          );
        }

        if (!uploadsEnabled) {
          return errorResponse(
            503,
            'UPLOADS_DISABLED',
            'Uploads are temporarily turned off. Try again later.',
            corsOrigin,
          );
        }

        if (session.status === 'cancelled') {
          return errorResponse(409, 'SESSION_CANCELLED', 'This session was cancelled.', corsOrigin);
        }

        if (
          session.status === 'expired' ||
          new Date(session.expires_at).getTime() <= now.getTime()
        ) {
          await config.repository.expireSessionIfOverdue(sessionId);
          await purgeSessionStorageObjects(config.storage, sessionId, [
            session.file_path,
            ...(session.issued_upload_paths ?? []),
          ]);
          return errorResponse(
            410,
            'SESSION_EXPIRED',
            'This session has expired. Create a new QR code on the computer.',
            corsOrigin,
          );
        }

        if (session.status !== 'joined' && session.status !== 'uploading') {
          return errorResponse(
            409,
            'INVALID_TRANSITION',
            'This session is not ready to accept an upload.',
            corsOrigin,
          );
        }

        const parsedBody = await parseOptionalJson(request);
        if (!parsedBody.ok) {
          if (parsedBody.reason === 'too_large') {
            return errorResponse(
              413,
              'PAYLOAD_TOO_LARGE',
              'Request body exceeds the maximum allowed size.',
              corsOrigin,
            );
          }
          return errorResponse(
            400,
            'MALFORMED_JSON',
            'Request body must be a JSON object with file metadata.',
            corsOrigin,
          );
        }
        if (typeof parsedBody.value !== 'object' || parsedBody.value === null) {
          return errorResponse(
            400,
            'MALFORMED_JSON',
            'Request body must be a JSON object with file metadata.',
            corsOrigin,
          );
        }

        const body = parsedBody.value as Record<string, unknown>;
        const meta = validateUploadMetadata(
          body['file_name'],
          body['file_size'],
          body['mime_type'],
          allowZipUploads,
        );
        if (!meta.ok) {
          return errorResponse(meta.status, meta.code, meta.message, corsOrigin);
        }

        const dailyLimited = await enforceRateLimit(
          'global:daily_uploads',
          globalDailyUploadCap,
          DAILY_WINDOW_SECONDS,
          'Daily upload capacity reached. Try again tomorrow.',
          corsOrigin,
        );
        if (dailyLimited) return dailyLimited;

        const randomObjectKey = `${sessionId}/${crypto.randomUUID()}`;
        let previousFilePath: string | null = session.file_path;

        if (typeof config.repository.reserveUploadSlot === 'function') {
          const reservation = await config.repository.reserveUploadSlot(
            sessionId,
            secretHash,
            randomObjectKey,
            meta.sanitizedName,
            meta.fileSize,
            meta.canonicalMimeType,
            globalStorageCapBytes,
            maxUploadUrlsPerSession,
          );

          if (!reservation.ok) {
            if (reservation.error_code === 'UPLOAD_RETRY_LIMIT_REACHED') {
              return errorResponse(
                429,
                'UPLOAD_RETRY_LIMIT_REACHED',
                'Too many upload attempts for this session. Start a new session.',
                corsOrigin,
              );
            }
            if (reservation.error_code === 'STORAGE_CAP_REACHED') {
              return errorResponse(
                507,
                'STORAGE_CAP_REACHED',
                'File Drop storage is temporarily full. Try again in a few minutes.',
                corsOrigin,
              );
            }
            if (reservation.error_code === 'SESSION_EXPIRED') {
              return errorResponse(410, 'SESSION_EXPIRED', 'This session has expired.', corsOrigin);
            }
            if (reservation.error_code === 'SESSION_CANCELLED') {
              return errorResponse(
                409,
                'SESSION_CANCELLED',
                'This session was cancelled.',
                corsOrigin,
              );
            }
            return errorResponse(
              409,
              'INVALID_TRANSITION',
              'This session cannot accept an upload right now.',
              corsOrigin,
            );
          }

          previousFilePath = reservation.previous_file_path;
        } else {
          // Enforce worst-case 25 MiB reservation and per-session URL cap even in fallback mode.
          if ((session.upload_url_count ?? 0) >= maxUploadUrlsPerSession) {
            return errorResponse(
              429,
              'UPLOAD_RETRY_LIMIT_REACHED',
              'Too many upload attempts for this session. Start a new session.',
              corsOrigin,
            );
          }
          const currentBytes = await config.repository.getActiveStorageBytes();
          if (currentBytes + MAX_FILE_SIZE_BYTES > globalStorageCapBytes) {
            return errorResponse(
              507,
              'STORAGE_CAP_REACHED',
              'File Drop storage is temporarily full. Try again in a few minutes.',
              corsOrigin,
            );
          }

          const transition = await config.repository.transitionSession(
            sessionId,
            'sender',
            secretHash,
            'uploading',
            {
              file_path: randomObjectKey,
              file_name: meta.sanitizedName,
              file_size: meta.fileSize,
              mime_type: meta.canonicalMimeType,
            },
          );

          if (!transition.ok) {
            if (transition.error_code === 'SESSION_EXPIRED') {
              return errorResponse(410, 'SESSION_EXPIRED', 'This session has expired.', corsOrigin);
            }
            if (transition.error_code === 'SESSION_CANCELLED') {
              return errorResponse(
                409,
                'SESSION_CANCELLED',
                'This session was cancelled.',
                corsOrigin,
              );
            }
            return errorResponse(
              409,
              'INVALID_TRANSITION',
              'This session cannot accept an upload right now.',
              corsOrigin,
            );
          }

          previousFilePath = transition.previous_file_path;
        }

        // Best-effort removal of any superseded object path already uploaded before this retry.
        if (previousFilePath && previousFilePath !== randomObjectKey) {
          await config.storage.removeObjects([previousFilePath]).catch(() => undefined);
        }

        let signedUpload;
        try {
          signedUpload = await config.storage.createSignedUploadUrl(
            randomObjectKey,
            meta.canonicalMimeType,
          );
        } catch {
          if (typeof config.repository.releaseUploadReservation === 'function') {
            await config.repository
              .releaseUploadReservation(sessionId, secretHash, randomObjectKey)
              .catch(() => undefined);
          }
          return errorResponse(
            500,
            'INTERNAL_ERROR',
            'Could not prepare an upload link right now. Try again.',
            corsOrigin,
          );
        }

        return jsonResponse(
          200,
          {
            upload_url: signedUpload.uploadUrl,
            expires_in: signedUpload.expiresInSeconds,
            max_size_bytes: MAX_FILE_SIZE_BYTES,
            content_type: meta.canonicalMimeType,
          },
          corsOrigin,
        );
      }

      // -----------------------------------------------------------------------
      // POST /sessions/:id/complete (sender only)
      // -----------------------------------------------------------------------
      if (route.kind === 'complete') {
        if (role !== 'sender') {
          return errorResponse(
            403,
            'FORBIDDEN',
            'Only the paired sender can complete an upload.',
            corsOrigin,
          );
        }

        if (session.status === 'ready') {
          if (
            session.flow_type === 'code' &&
            !session.code_hash &&
            !session.receiver_hash &&
            session.file_name !== null &&
            session.file_size !== null &&
            session.mime_type !== null
          ) {
            if (new Date(session.expires_at).getTime() <= now.getTime()) {
              await config.repository.expireSessionIfOverdue(sessionId);
              await purgeSessionStorageObjects(config.storage, sessionId, [session.file_path]);
              return errorResponse(
                410,
                'SESSION_EXPIRED',
                'This session has expired. The uploaded file was removed.',
                corsOrigin,
              );
            }
            const issued = await issueCollectionCodeWithRetry(sessionId, secretHash, now);
            if (!issued.ok) {
              const errPayload = (await issued.response.json()) as {
                error: string;
                message: string;
              };
              return errorResponse(
                issued.response.status,
                errPayload.error,
                errPayload.message,
                corsOrigin,
              );
            }
            return jsonResponse(
              200,
              {
                id: sessionId,
                status: 'ready',
                file: {
                  name: session.file_name,
                  size: session.file_size,
                  mime_type: session.mime_type,
                },
                collection_code: issued.code,
                expires_at: issued.expiresAt,
              },
              corsOrigin,
            );
          }
          return errorResponse(
            409,
            'SESSION_ALREADY_READY',
            'This upload has already been completed.',
            corsOrigin,
          );
        }

        if (session.status === 'cancelled') {
          await purgeSessionStorageObjects(config.storage, sessionId, [session.file_path]);
          return errorResponse(
            409,
            'SESSION_CANCELLED',
            'This session was cancelled. The uploaded file was removed.',
            corsOrigin,
          );
        }

        if (
          session.status === 'expired' ||
          new Date(session.expires_at).getTime() <= now.getTime()
        ) {
          await config.repository.expireSessionIfOverdue(sessionId);
          await purgeSessionStorageObjects(config.storage, sessionId, [session.file_path]);
          return errorResponse(
            410,
            'SESSION_EXPIRED',
            'This session has expired. The uploaded file was removed.',
            corsOrigin,
          );
        }

        if (
          session.status !== 'uploading' ||
          !session.file_path ||
          !session.file_name ||
          !session.mime_type
        ) {
          return errorResponse(
            409,
            'INVALID_TRANSITION',
            'Request an upload link before completing the upload.',
            corsOrigin,
          );
        }

        const storedPath = session.file_path;
        const metadata = await config.storage.getObjectMetadata(storedPath);
        if (!metadata) {
          return errorResponse(
            400,
            'STORAGE_OBJECT_MISSING',
            'No uploaded file was found. Retry the upload.',
            corsOrigin,
          );
        }

        // Check actual object size before downloading bytes into memory.
        if (metadata.size <= 0) {
          await config.storage.removeObjects([storedPath]);
          return errorResponse(
            400,
            'EMPTY_FILE',
            'The uploaded file is empty and was rejected.',
            corsOrigin,
          );
        }

        if (metadata.size > MAX_FILE_SIZE_BYTES) {
          await config.storage.removeObjects([storedPath]);
          return errorResponse(
            413,
            'FILE_TOO_LARGE',
            'The uploaded file exceeds 25 MB and was deleted.',
            corsOrigin,
          );
        }

        const bytes = await config.storage.downloadObjectBytes(storedPath);
        if (!bytes) {
          return errorResponse(
            400,
            'STORAGE_OBJECT_MISSING',
            'No uploaded file was found. Retry the upload.',
            corsOrigin,
          );
        }

        const inspection = inspectUploadedBytes(
          bytes,
          session.file_name,
          session.mime_type,
          allowZipUploads,
          metadata.mimeType,
        );
        if (!inspection.ok) {
          await purgeSessionStorageObjects(config.storage, sessionId, [
            storedPath,
            ...(session.issued_upload_paths ?? []),
          ]);
          return errorResponse(inspection.status, inspection.code, inspection.message, corsOrigin);
        }

        // Code-flow sessions MUST finalize verified file + ready + code_hash atomically so
        // PostgreSQL's strict sessions_state_requirements constraint is never violated.
        if (
          session.flow_type === 'code' &&
          typeof config.repository.finalizeCodeFileSession === 'function'
        ) {
          if (!isCodeFlowConfigured()) {
            return errorResponse(
              503,
              'CODE_FLOW_NOT_CONFIGURED',
              'Collection codes are temporarily unavailable.',
              corsOrigin,
            );
          }
          const finalized = await finalizeCodeFileWithRetry(
            sessionId,
            secretHash,
            inspection.actualSize,
            inspection.verifiedMimeType,
            now,
          );
          if (!finalized.ok) {
            if (
              finalized.error_code === 'SESSION_EXPIRED' ||
              finalized.error_code === 'SESSION_CANCELLED'
            ) {
              await purgeSessionStorageObjects(config.storage, sessionId, [
                storedPath,
                ...(session.issued_upload_paths ?? []),
              ]);
            }
            return errorResponse(finalized.status, finalized.error, finalized.message, corsOrigin);
          }

          const supersededPaths = (session.issued_upload_paths ?? []).filter(
            (p) => p !== storedPath && p.startsWith(`${sessionId}/`),
          );
          if (supersededPaths.length > 0) {
            await config.storage.removeObjects(supersededPaths).catch(() => undefined);
          }

          return jsonResponse(
            200,
            {
              id: sessionId,
              status: 'ready',
              file: {
                name: session.file_name,
                size: inspection.actualSize,
                mime_type: inspection.verifiedMimeType,
              },
              collection_code: finalized.code,
              expires_at: finalized.expiresAt,
            },
            corsOrigin,
          );
        }

        // Atomically finalize uploading -> ready with server-verified size and MIME.
        const transition = await config.repository.transitionSession(
          sessionId,
          'sender',
          secretHash,
          'ready',
          {
            file_size: inspection.actualSize,
            mime_type: inspection.verifiedMimeType,
          },
        );

        if (!transition.ok) {
          // Race guard: if the receiver cancelled or the session expired during validation,
          // remove the late-uploaded object and any previously issued keys immediately.
          await purgeSessionStorageObjects(config.storage, sessionId, [
            storedPath,
            ...(session.issued_upload_paths ?? []),
          ]);
          if (transition.error_code === 'SESSION_EXPIRED') {
            return errorResponse(
              410,
              'SESSION_EXPIRED',
              'This session expired while verifying the file. The file was deleted.',
              corsOrigin,
            );
          }
          if (transition.error_code === 'SESSION_CANCELLED') {
            return errorResponse(
              409,
              'SESSION_CANCELLED',
              'This session was cancelled. The uploaded file was deleted.',
              corsOrigin,
            );
          }
          return errorResponse(
            409,
            'INVALID_TRANSITION',
            'Could not finalize this upload.',
            corsOrigin,
          );
        }

        // Clean up any superseded upload paths from earlier retries now that the final file is verified.
        const supersededPaths = (session.issued_upload_paths ?? []).filter(
          (p) => p !== storedPath && p.startsWith(`${sessionId}/`),
        );
        if (supersededPaths.length > 0) {
          await config.storage.removeObjects(supersededPaths).catch(() => undefined);
        }

        let collectionCode: string | undefined;
        let finalExpiresAt = transition.expires_at ?? session.expires_at;
        if (session.flow_type === 'code') {
          const issued = await issueCollectionCodeWithRetry(sessionId, secretHash, now);
          if (!issued.ok) {
            const errPayload = (await issued.response.json()) as {
              error: string;
              message: string;
            };
            return errorResponse(
              issued.response.status,
              errPayload.error,
              errPayload.message,
              corsOrigin,
            );
          }
          collectionCode = issued.code;
          finalExpiresAt = issued.expiresAt;
        }

        return jsonResponse(
          200,
          {
            id: sessionId,
            status: 'ready',
            file: {
              name: session.file_name,
              size: inspection.actualSize,
              mime_type: inspection.verifiedMimeType,
            },
            ...(collectionCode ? { collection_code: collectionCode } : {}),
            expires_at: finalExpiresAt,
          },
          corsOrigin,
        );
      }

      // -----------------------------------------------------------------------
      // GET /sessions/:id/download-url (receiver only)
      // -----------------------------------------------------------------------
      if (route.kind === 'download_url') {
        if (role !== 'receiver') {
          return errorResponse(
            403,
            'FORBIDDEN',
            'Only the receiving computer can download this file.',
            corsOrigin,
          );
        }

        if (
          session.status === 'expired' ||
          new Date(session.expires_at).getTime() <= now.getTime()
        ) {
          await config.repository.expireSessionIfOverdue(sessionId);
          await purgeSessionStorageObjects(config.storage, sessionId, [session.file_path]);
          return errorResponse(
            410,
            'SESSION_EXPIRED',
            'This session has expired and the file is no longer available.',
            corsOrigin,
          );
        }

        if (session.status !== 'ready' || !session.file_path || !session.file_name) {
          return errorResponse(
            409,
            'FILE_NOT_READY',
            'No file is ready to download yet.',
            corsOrigin,
          );
        }

        const metadata = await config.storage.getObjectMetadata(session.file_path);
        if (!metadata) {
          return errorResponse(
            404,
            'STORAGE_OBJECT_MISSING',
            'The uploaded file could not be found in storage.',
            corsOrigin,
          );
        }

        const downloadFilename = sanitizeDownloadFilename(session.file_name);
        const signedUrl = await config.storage.createSignedDownloadUrl(
          session.file_path,
          DOWNLOAD_URL_TTL_SECONDS,
          downloadFilename,
        );

        return jsonResponse(
          200,
          {
            download_url: signedUrl,
            expires_in: DOWNLOAD_URL_TTL_SECONDS,
            file_name: downloadFilename,
            file_size: session.file_size,
            mime_type: session.mime_type,
          },
          corsOrigin,
        );
      }

      // -----------------------------------------------------------------------
      // DELETE /sessions/:id (idempotent cancel / receiver done + explicit deletion result)
      // -----------------------------------------------------------------------
      if (route.kind === 'cancel') {
        if (
          session.status === 'cancelled' ||
          session.status === 'done' ||
          session.status === 'expired'
        ) {
          // Best-effort sweep for any late upload arriving after close.
          let deletionStatus: 'already_deleted' | 'pending_cleanup' = 'already_deleted';
          try {
            const purge = await purgeSessionStorageObjects(config.storage, sessionId, [
              session.file_path,
              ...(session.issued_upload_paths ?? []),
            ]);
            if (purge.listSucceeded) {
              await config.repository.markStorageDeleted(sessionId);
            } else {
              deletionStatus = 'pending_cleanup';
            }
          } catch {
            deletionStatus = 'pending_cleanup';
          }
          return jsonResponse(
            200,
            {
              id: session.id,
              status: session.status,
              already_closed: true,
              file_deleted: deletionStatus === 'already_deleted',
              deletion_status: deletionStatus,
              expires_at: session.expires_at,
            },
            corsOrigin,
          );
        }

        if (new Date(session.expires_at).getTime() <= now.getTime()) {
          await config.repository.expireSessionIfOverdue(sessionId);
          let fileDeleted = false;
          try {
            const purge = await purgeSessionStorageObjects(config.storage, sessionId, [
              session.file_path,
              ...(session.issued_upload_paths ?? []),
            ]);
            if (purge.listSucceeded) {
              await config.repository.markStorageDeleted(sessionId);
              fileDeleted = true;
            }
          } catch {
            fileDeleted = false;
          }
          return jsonResponse(
            200,
            {
              id: session.id,
              status: 'expired',
              already_closed: true,
              file_deleted: fileDeleted,
              deletion_status: fileDeleted ? 'deleted' : 'pending_cleanup',
              expires_at: session.expires_at,
            },
            corsOrigin,
          );
        }

        const targetStatus =
          role === 'receiver' && session.status === 'ready' ? 'done' : 'cancelled';

        const transition = await config.repository.transitionSession(
          sessionId,
          role,
          secretHash,
          targetStatus,
        );

        if (!transition.ok) {
          if (
            transition.error_code === 'SESSION_CANCELLED' ||
            transition.error_code === 'SESSION_CLOSED' ||
            transition.error_code === 'SESSION_EXPIRED'
          ) {
            const finalStatus =
              transition.error_code === 'SESSION_EXPIRED'
                ? 'expired'
                : transition.error_code === 'SESSION_CANCELLED'
                  ? 'cancelled'
                  : 'done';
            let deletionStatus: 'already_deleted' | 'pending_cleanup' = 'already_deleted';
            try {
              const purge = await purgeSessionStorageObjects(config.storage, sessionId, [
                transition.previous_file_path,
                session.file_path,
                ...(session.issued_upload_paths ?? []),
              ]);
              if (purge.listSucceeded) {
                await config.repository.markStorageDeleted(sessionId);
              } else {
                deletionStatus = 'pending_cleanup';
              }
            } catch {
              deletionStatus = 'pending_cleanup';
            }
            return jsonResponse(
              200,
              {
                id: sessionId,
                status: finalStatus,
                already_closed: true,
                file_deleted: deletionStatus === 'already_deleted',
                deletion_status: deletionStatus,
                expires_at: transition.expires_at ?? session.expires_at,
              },
              corsOrigin,
            );
          }

          if (transition.error_code === 'INVALID_TRANSITION') {
            return errorResponse(
              409,
              'INVALID_TRANSITION',
              'This session cannot be cancelled from its current state.',
              corsOrigin,
            );
          }

          if (transition.error_code === 'FORBIDDEN') {
            return errorResponse(
              401,
              'UNAUTHORIZED',
              'Session credentials are invalid.',
              corsOrigin,
            );
          }

          return errorResponse(404, 'SESSION_NOT_FOUND', 'Session was not found.', corsOrigin);
        }

        // Delete any stored or late-uploaded objects immediately and scrub metadata.
        // If storage deletion or listing fails, keep storage_deleted_at NULL so cleanup retries safely.
        let fileDeleted = false;
        try {
          const purge = await purgeSessionStorageObjects(config.storage, sessionId, [
            transition.previous_file_path,
            session.file_path,
            ...(session.issued_upload_paths ?? []),
          ]);
          if (purge.listSucceeded) {
            await config.repository.markStorageDeleted(sessionId);
            fileDeleted = true;
          }
        } catch {
          fileDeleted = false;
        }

        return jsonResponse(
          200,
          {
            id: sessionId,
            status: transition.new_status,
            already_closed: false,
            file_deleted: fileDeleted,
            deletion_status: fileDeleted ? 'deleted' : 'pending_cleanup',
            expires_at: transition.expires_at ?? session.expires_at,
          },
          corsOrigin,
        );
      }

      return errorResponse(404, 'NOT_FOUND', 'Endpoint not found.', corsOrigin);
    } catch {
      // Never log authorization headers, tokens, filenames, or return stack/database internals.
      return errorResponse(
        500,
        'INTERNAL_ERROR',
        'Something prevented this request from completing. Try again.',
        corsOrigin,
      );
    }
  };
}
