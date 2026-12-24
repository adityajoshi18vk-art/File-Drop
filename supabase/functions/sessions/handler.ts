import { buildSecurityHeaders, isOriginAllowed } from './cors.ts';
import {
  constantTimeEqual,
  generateMatchNumber,
  generateOpaqueSecret,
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
import type { SessionRecord, SessionRepository, SessionRole, StorageAdapter } from './types.ts';
import {
  extractBearerToken,
  isValidUuid,
  parseOptionalJson,
  parseSessionsRoute,
} from './validation.ts';

const SESSION_TTL_MS = 10 * 60 * 1000; // 10 minutes
const DOWNLOAD_URL_TTL_SECONDS = 60;
const DEFAULT_GLOBAL_STORAGE_CAP_BYTES = 500 * 1024 * 1024; // 500 MiB
const DEFAULT_UPLOAD_RATE_LIMIT = 10;
const RATE_LIMIT_WINDOW_SECONDS = 600;

export interface SessionsHandlerConfig {
  readonly repository: SessionRepository;
  readonly storage: StorageAdapter;
  readonly allowedOrigins: readonly string[];
  readonly uploadsEnabled?: boolean;
  readonly allowZipUploads?: boolean;
  readonly globalStorageCapBytes?: number;
  readonly uploadRateLimitPer10m?: number;
  readonly ipHashPepper?: string;
  readonly now?: () => Date;
}

function authenticateParticipant(session: SessionRecord, secretHash: string): SessionRole | null {
  const matchesReceiver = constantTimeEqual(session.receiver_hash, secretHash);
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

function buildRoleStatusPayload(session: SessionRecord, role: SessionRole, now: Date) {
  const isExpired = new Date(session.expires_at).getTime() <= now.getTime();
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
    };
  }

  return {
    id: session.id,
    role: 'sender' as const,
    status: effectiveStatus,
    match_number: session.match_number,
    expires_at: session.expires_at,
    can_download: false,
    file:
      (effectiveStatus === 'uploading' || effectiveStatus === 'ready') && hasFile
        ? {
            name: session.file_name,
            size: session.file_size,
            mime_type: session.mime_type,
          }
        : null,
  };
}

function readClientIp(request: Request): string {
  const forwarded = request.headers.get('x-forwarded-for');
  if (forwarded) {
    const first = forwarded.split(',')[0]?.trim();
    if (first) return first;
  }
  return request.headers.get('cf-connecting-ip')?.trim() || 'unknown';
}

export function createSessionsHandler(config: SessionsHandlerConfig) {
  const nowFn = config.now ?? (() => new Date());
  const uploadsEnabled = config.uploadsEnabled ?? true;
  const allowZipUploads = config.allowZipUploads ?? false;
  const globalStorageCapBytes = config.globalStorageCapBytes ?? DEFAULT_GLOBAL_STORAGE_CAP_BYTES;
  const uploadRateLimitPer10m = config.uploadRateLimitPer10m ?? DEFAULT_UPLOAD_RATE_LIMIT;
  const ipHashPepper = config.ipHashPepper ?? '';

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

      // -----------------------------------------------------------------------
      // POST /sessions
      // -----------------------------------------------------------------------
      if (route.kind === 'create') {
        const parsedBody = await parseOptionalJson(request);
        if (!parsedBody.ok) {
          return errorResponse(
            400,
            'MALFORMED_JSON',
            'Request body must be valid JSON.',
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
        const parsedBody = await parseOptionalJson(request);
        if (!parsedBody.ok) {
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
      if (!role) {
        return errorResponse(401, 'UNAUTHORIZED', 'Session credentials are invalid.', corsOrigin);
      }

      const now = nowFn();

      // -----------------------------------------------------------------------
      // GET /sessions/:id
      // -----------------------------------------------------------------------
      if (route.kind === 'status') {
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
          await purgeSessionStorageObjects(config.storage, sessionId, [session.file_path]);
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
        if (!parsedBody.ok || typeof parsedBody.value !== 'object' || parsedBody.value === null) {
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

        // Enforce per-IP upload rate limit using a hashed bucket key (never raw IP).
        const ipHash = await sha256Hex(`${ipHashPepper}:${readClientIp(request)}`);
        const rateLimit = await config.repository.checkRateLimit(
          `upload:${ipHash}`,
          uploadRateLimitPer10m,
          RATE_LIMIT_WINDOW_SECONDS,
        );
        if (!rateLimit.allowed) {
          const response = errorResponse(
            429,
            'RATE_LIMITED',
            'Too many upload requests. Wait a few minutes and try again.',
            corsOrigin,
          );
          response.headers.set('Retry-After', String(rateLimit.retry_after_seconds));
          return response;
        }

        // Enforce global storage cap.
        const currentBytes = await config.repository.getActiveStorageBytes();
        const existingBytes = session.status === 'uploading' ? (session.file_size ?? 0) : 0;
        if (currentBytes - existingBytes + meta.fileSize > globalStorageCapBytes) {
          return errorResponse(
            507,
            'STORAGE_CAP_REACHED',
            'File Drop storage is temporarily full. Try again in a few minutes.',
            corsOrigin,
          );
        }

        const randomObjectKey = `${sessionId}/${crypto.randomUUID()}`;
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

        // Remove any previous object path replaced during a retry.
        if (transition.previous_file_path && transition.previous_file_path !== randomObjectKey) {
          await config.storage.removeObjects([transition.previous_file_path]);
        }

        const signedUpload = await config.storage.createSignedUploadUrl(
          randomObjectKey,
          meta.canonicalMimeType,
        );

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
        );
        if (!inspection.ok) {
          await config.storage.removeObjects([storedPath]);
          return errorResponse(inspection.status, inspection.code, inspection.message, corsOrigin);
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
          // remove the late-uploaded object immediately.
          await purgeSessionStorageObjects(config.storage, sessionId, [storedPath]);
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
            expires_at: transition.expires_at ?? session.expires_at,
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
            await purgeSessionStorageObjects(config.storage, sessionId, [session.file_path]);
            await config.repository.markStorageDeleted(sessionId);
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
            await purgeSessionStorageObjects(config.storage, sessionId, [session.file_path]);
            await config.repository.markStorageDeleted(sessionId);
            fileDeleted = true;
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
              await purgeSessionStorageObjects(config.storage, sessionId, [
                transition.previous_file_path,
                session.file_path,
              ]);
              await config.repository.markStorageDeleted(sessionId);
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
        // If storage deletion throws, keep storage_deleted_at NULL so cleanup retries safely.
        let fileDeleted = false;
        try {
          await purgeSessionStorageObjects(config.storage, sessionId, [
            transition.previous_file_path,
            session.file_path,
          ]);
          await config.repository.markStorageDeleted(sessionId);
          fileDeleted = true;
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
