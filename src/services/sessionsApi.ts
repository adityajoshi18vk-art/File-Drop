const DEFAULT_TIMEOUT_MS = 10_000;

export type ApiSessionStatus =
  | 'waiting'
  | 'joined'
  | 'uploading'
  | 'ready'
  | 'awaiting_approval'
  | 'done'
  | 'expired'
  | 'cancelled';

export const TERMINAL_SESSION_STATUSES: readonly ApiSessionStatus[] = [
  'done',
  'expired',
  'cancelled',
];

export function isTerminalStatus(status: ApiSessionStatus): boolean {
  return TERMINAL_SESSION_STATUSES.includes(status);
}

export interface CreateSessionResponse {
  readonly id: string;
  readonly receiver_secret: string;
  readonly join_token: string;
  readonly match_number: number;
  readonly status: 'waiting';
  readonly expires_at: string;
}

export interface JoinSessionResponse {
  readonly id: string;
  readonly sender_secret: string;
  readonly match_number: number;
  readonly status: 'joined';
  readonly expires_at: string;
}

export interface SessionFileInfo {
  readonly name: string;
  readonly size: number;
  readonly mime_type: string;
}

export type TextKind = 'plain' | 'link' | 'code';

export interface ReceiverStatusResponse {
  readonly id: string;
  readonly role: 'receiver';
  readonly status: ApiSessionStatus;
  readonly match_number: number;
  readonly expires_at: string;
  readonly claim_expires_at?: string | null;
  readonly phone_connected: boolean;
  readonly can_download: boolean;
  readonly file: SessionFileInfo | null;
  readonly text_body: string | null;
  readonly text_kind: TextKind | null;
}

export interface SubmitTextResponse {
  readonly id: string;
  readonly status: 'ready';
  readonly text_kind: TextKind;
  readonly char_count: number;
  readonly collection_code?: string;
  readonly expires_at: string;
}

export interface SenderStatusResponse {
  readonly id: string;
  readonly role: 'sender';
  readonly status: ApiSessionStatus;
  readonly match_number: number;
  readonly expires_at: string;
  readonly claim_expires_at?: string | null;
  readonly can_download: false;
  readonly file: SessionFileInfo | null;
}

export type SessionStatusResponse = ReceiverStatusResponse | SenderStatusResponse;

export type DeletionStatus = 'deleted' | 'already_deleted' | 'pending_cleanup';

export interface CancelSessionResponse {
  readonly id: string;
  readonly status: ApiSessionStatus;
  readonly already_closed: boolean;
  readonly file_deleted: boolean;
  readonly deletion_status: DeletionStatus;
  readonly expires_at: string;
}

export interface UploadUrlResponse {
  readonly upload_url: string;
  readonly expires_in: number;
  readonly max_size_bytes: number;
  readonly content_type: string;
}

export interface CompleteUploadResponse {
  readonly id: string;
  readonly status: 'ready';
  readonly file: SessionFileInfo;
  readonly collection_code?: string;
  readonly expires_at: string;
}

export interface CreateCodeSessionResponse {
  readonly id: string;
  readonly flow_type: 'code';
  readonly sender_secret: string;
  readonly match_number: number;
  readonly status: 'joined';
  readonly expires_at: string;
}

export interface ClaimCodeResponse {
  readonly id: string;
  readonly receiver_secret: string;
  readonly match_number: number;
  readonly status: 'awaiting_approval';
  readonly claim_expires_at: string;
  readonly expires_at: string;
}

export interface DecideClaimResponse {
  readonly id: string;
  readonly status: 'ready' | 'cancelled';
  readonly decision: 'approve' | 'reject';
  readonly file_deleted?: boolean;
  readonly deletion_status?: DeletionStatus;
  readonly expires_at: string;
}

export interface DownloadUrlResponse {
  readonly download_url: string;
  readonly expires_in: number;
  readonly file_name: string;
  readonly file_size: number | null;
  readonly mime_type: string | null;
}

export class ApiError extends Error {
  public readonly code: string;
  public readonly status: number;
  public readonly isNetworkError: boolean;
  public readonly isTimeout: boolean;

  constructor(
    code: string,
    message: string,
    status: number,
    options?: { isNetworkError?: boolean; isTimeout?: boolean },
  ) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = status;
    this.isNetworkError = options?.isNetworkError ?? false;
    this.isTimeout = options?.isTimeout ?? false;
  }
}

export interface SessionsApiOptions {
  readonly apiBaseUrl: string;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isValidStatus(value: unknown): value is ApiSessionStatus {
  return (
    value === 'waiting' ||
    value === 'joined' ||
    value === 'uploading' ||
    value === 'ready' ||
    value === 'awaiting_approval' ||
    value === 'done' ||
    value === 'expired' ||
    value === 'cancelled'
  );
}

function isValidIsoDate(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}

function parseFileInfo(value: unknown): SessionFileInfo | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (
    isRecord(value) &&
    typeof value['name'] === 'string' &&
    typeof value['size'] === 'number' &&
    typeof value['mime_type'] === 'string'
  ) {
    return {
      name: value['name'],
      size: value['size'],
      mime_type: value['mime_type'],
    };
  }
  throw new ApiError(
    'UNEXPECTED_RESPONSE',
    'Received an unexpected response from the server.',
    502,
  );
}

async function requestJson(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  externalSignal?: AbortSignal,
): Promise<unknown> {
  const controller = new AbortController();
  let timedOut = false;

  const timerId = window.setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  const forwardAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) {
      window.clearTimeout(timerId);
      throw new DOMException('Request aborted', 'AbortError');
    }
    externalSignal.addEventListener('abort', forwardAbort, { once: true });
  }

  try {
    const response = await fetch(url, {
      ...init,
      referrerPolicy: 'no-referrer',
      signal: controller.signal,
    });

    let payload: unknown = null;
    try {
      const text = await response.text();
      if (text.length > 0) {
        payload = JSON.parse(text) as unknown;
      }
    } catch {
      throw new ApiError(
        'UNEXPECTED_RESPONSE',
        'Received an unreadable response from the server.',
        response.status,
      );
    }

    if (!response.ok) {
      if (
        isRecord(payload) &&
        typeof payload['error'] === 'string' &&
        typeof payload['message'] === 'string'
      ) {
        throw new ApiError(payload['error'], payload['message'], response.status);
      }
      throw new ApiError(
        'UNEXPECTED_RESPONSE',
        'The server returned an unexpected error. Try again.',
        response.status,
      );
    }

    return payload;
  } catch (error) {
    if (error instanceof ApiError) {
      throw error;
    }
    if (timedOut) {
      throw new ApiError(
        'REQUEST_TIMEOUT',
        'The server took too long to respond. Check your connection and try again.',
        0,
        { isTimeout: true, isNetworkError: true },
      );
    }
    if (error instanceof DOMException && error.name === 'AbortError') {
      throw error;
    }
    throw new ApiError(
      'NETWORK_ERROR',
      'Could not reach File Drop. Check your connection and try again.',
      0,
      { isNetworkError: true },
    );
  } finally {
    window.clearTimeout(timerId);
    externalSignal?.removeEventListener('abort', forwardAbort);
  }
}

function sessionsBase(apiBaseUrl: string): string {
  return `${apiBaseUrl.replace(/\/+$/, '')}/sessions`;
}

export async function createSession(options: SessionsApiOptions): Promise<CreateSessionResponse> {
  const payload = await requestJson(
    sessionsBase(options.apiBaseUrl),
    { method: 'POST' },
    options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    options.signal,
  );

  if (
    !isRecord(payload) ||
    typeof payload['id'] !== 'string' ||
    typeof payload['receiver_secret'] !== 'string' ||
    typeof payload['join_token'] !== 'string' ||
    typeof payload['match_number'] !== 'number' ||
    payload['status'] !== 'waiting' ||
    !isValidIsoDate(payload['expires_at'])
  ) {
    throw new ApiError(
      'UNEXPECTED_RESPONSE',
      'The server returned an invalid session response.',
      502,
    );
  }

  return {
    id: payload['id'],
    receiver_secret: payload['receiver_secret'],
    join_token: payload['join_token'],
    match_number: payload['match_number'],
    status: 'waiting',
    expires_at: payload['expires_at'],
  };
}

export async function joinSession(
  options: SessionsApiOptions,
  sessionId: string,
  joinToken: string,
): Promise<JoinSessionResponse> {
  const payload = await requestJson(
    `${sessionsBase(options.apiBaseUrl)}/${encodeURIComponent(sessionId)}/join`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${joinToken}` },
    },
    options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    options.signal,
  );

  if (
    !isRecord(payload) ||
    typeof payload['id'] !== 'string' ||
    typeof payload['sender_secret'] !== 'string' ||
    typeof payload['match_number'] !== 'number' ||
    payload['status'] !== 'joined' ||
    !isValidIsoDate(payload['expires_at'])
  ) {
    throw new ApiError('UNEXPECTED_RESPONSE', 'The server returned an invalid join response.', 502);
  }

  return {
    id: payload['id'],
    sender_secret: payload['sender_secret'],
    match_number: payload['match_number'],
    status: 'joined',
    expires_at: payload['expires_at'],
  };
}

export async function getSessionStatus(
  options: SessionsApiOptions,
  sessionId: string,
  secret: string,
): Promise<SessionStatusResponse> {
  const payload = await requestJson(
    `${sessionsBase(options.apiBaseUrl)}/${encodeURIComponent(sessionId)}`,
    {
      method: 'GET',
      headers: { Authorization: `Bearer ${secret}` },
    },
    options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    options.signal,
  );

  if (
    !isRecord(payload) ||
    typeof payload['id'] !== 'string' ||
    !isValidStatus(payload['status']) ||
    typeof payload['match_number'] !== 'number' ||
    !isValidIsoDate(payload['expires_at']) ||
    (payload['role'] !== 'receiver' && payload['role'] !== 'sender')
  ) {
    throw new ApiError(
      'UNEXPECTED_RESPONSE',
      'The server returned an invalid status response.',
      502,
    );
  }

  if (payload['role'] === 'receiver') {
    return {
      id: payload['id'],
      role: 'receiver',
      status: payload['status'],
      match_number: payload['match_number'],
      expires_at: payload['expires_at'],
      claim_expires_at:
        typeof payload['claim_expires_at'] === 'string' ? payload['claim_expires_at'] : null,
      phone_connected: Boolean(payload['phone_connected']),
      can_download: Boolean(payload['can_download']),
      file: parseFileInfo(payload['file']),
      text_body: typeof payload['text_body'] === 'string' ? payload['text_body'] : null,
      text_kind:
        payload['text_kind'] === 'plain' ||
        payload['text_kind'] === 'link' ||
        payload['text_kind'] === 'code'
          ? payload['text_kind']
          : null,
    };
  }

  return {
    id: payload['id'],
    role: 'sender',
    status: payload['status'],
    match_number: payload['match_number'],
    expires_at: payload['expires_at'],
    claim_expires_at:
      typeof payload['claim_expires_at'] === 'string' ? payload['claim_expires_at'] : null,
    can_download: false,
    file: parseFileInfo(payload['file']),
  };
}

export async function cancelSession(
  options: SessionsApiOptions,
  sessionId: string,
  secret: string,
): Promise<CancelSessionResponse> {
  const payload = await requestJson(
    `${sessionsBase(options.apiBaseUrl)}/${encodeURIComponent(sessionId)}`,
    {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${secret}` },
    },
    options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    options.signal,
  );

  if (
    !isRecord(payload) ||
    typeof payload['id'] !== 'string' ||
    !isValidStatus(payload['status']) ||
    typeof payload['already_closed'] !== 'boolean' ||
    !isValidIsoDate(payload['expires_at'])
  ) {
    throw new ApiError(
      'UNEXPECTED_RESPONSE',
      'The server returned an invalid cancel response.',
      502,
    );
  }

  const rawDeletionStatus = payload['deletion_status'];
  const deletionStatus: DeletionStatus =
    rawDeletionStatus === 'deleted' ||
    rawDeletionStatus === 'already_deleted' ||
    rawDeletionStatus === 'pending_cleanup'
      ? rawDeletionStatus
      : 'pending_cleanup';

  return {
    id: payload['id'],
    status: payload['status'],
    already_closed: payload['already_closed'],
    file_deleted: Boolean(payload['file_deleted']),
    deletion_status: deletionStatus,
    expires_at: payload['expires_at'],
  };
}

export async function requestUploadUrl(
  options: SessionsApiOptions,
  sessionId: string,
  senderSecret: string,
  meta: { readonly file_name: string; readonly file_size: number; readonly mime_type: string },
): Promise<UploadUrlResponse> {
  const payload = await requestJson(
    `${sessionsBase(options.apiBaseUrl)}/${encodeURIComponent(sessionId)}/upload-url`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${senderSecret}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(meta),
    },
    options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    options.signal,
  );

  if (
    !isRecord(payload) ||
    typeof payload['upload_url'] !== 'string' ||
    typeof payload['expires_in'] !== 'number' ||
    typeof payload['max_size_bytes'] !== 'number' ||
    typeof payload['content_type'] !== 'string'
  ) {
    throw new ApiError(
      'UNEXPECTED_RESPONSE',
      'The server returned an invalid upload URL response.',
      502,
    );
  }

  return {
    upload_url: payload['upload_url'],
    expires_in: payload['expires_in'],
    max_size_bytes: payload['max_size_bytes'],
    content_type: payload['content_type'],
  };
}

export function validateSignedStorageUrl(rawUrl: string, expectedSupabaseUrl: string): boolean {
  let target: URL;
  let expected: URL;
  try {
    target = new URL(rawUrl);
    expected = new URL(expectedSupabaseUrl);
  } catch {
    return false;
  }

  if (target.username !== '' || target.password !== '') {
    return false;
  }

  const isLocalExpected =
    expected.hostname === '127.0.0.1' || expected.hostname === 'localhost';
  if (!isLocalExpected && target.protocol !== 'https:') {
    return false;
  }
  if (target.protocol !== 'https:' && target.protocol !== 'http:') {
    return false;
  }

  return target.origin === expected.origin;
}

/**
 * Uploads the file directly to private Storage via a signed upload URL using XHR
 * to report real byte-level upload progress. Never sends File Drop secrets to Storage.
 */
export function uploadFileDirect(
  uploadUrl: string,
  file: File,
  contentType: string,
  options?: {
    expectedSupabaseUrl?: string;
    onProgress?: (percent: number) => void;
    signal?: AbortSignal;
  },
): Promise<void> {
  if (
    options?.expectedSupabaseUrl &&
    !validateSignedStorageUrl(uploadUrl, options.expectedSupabaseUrl)
  ) {
    return Promise.reject(
      new ApiError(
        'UNTRUSTED_UPLOAD_URL',
        'The upload link did not match the configured storage server.',
        400,
      ),
    );
  }

  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();

    const handleAbort = () => {
      xhr.abort();
      reject(new DOMException('Upload cancelled', 'AbortError'));
    };

    if (options?.signal) {
      if (options.signal.aborted) {
        reject(new DOMException('Upload cancelled', 'AbortError'));
        return;
      }
      options.signal.addEventListener('abort', handleAbort, { once: true });
    }

    const cleanup = () => {
      options?.signal?.removeEventListener('abort', handleAbort);
    };

    xhr.upload.addEventListener('progress', (event) => {
      if (event.lengthComputable && event.total > 0) {
        const pct = Math.min(100, Math.round((event.loaded / event.total) * 100));
        options?.onProgress?.(pct);
      }
    });

    xhr.addEventListener('load', () => {
      cleanup();
      if (xhr.status >= 200 && xhr.status < 300) {
        options?.onProgress?.(100);
        resolve();
        return;
      }
      if (xhr.status === 401 || xhr.status === 403) {
        reject(
          new ApiError(
            'UPLOAD_URL_EXPIRED',
            'The temporary upload link expired. Retry to request a fresh link.',
            xhr.status,
          ),
        );
        return;
      }
      if (xhr.status === 413) {
        reject(new ApiError('FILE_TOO_LARGE', 'The file exceeds the 25 MB limit.', xhr.status));
        return;
      }
      reject(
        new ApiError(
          'UPLOAD_FAILED',
          'The upload could not finish. Check your connection and retry.',
          xhr.status,
        ),
      );
    });

    xhr.addEventListener('error', () => {
      cleanup();
      reject(
        new ApiError(
          'NETWORK_ERROR',
          'The connection dropped during upload. Retry while the session is still open.',
          0,
          { isNetworkError: true },
        ),
      );
    });

    xhr.addEventListener('abort', () => {
      cleanup();
      reject(new DOMException('Upload cancelled', 'AbortError'));
    });

    xhr.open('PUT', uploadUrl, true);
    xhr.setRequestHeader('Content-Type', contentType);
    xhr.send(file);
  });
}

export async function completeUpload(
  options: SessionsApiOptions,
  sessionId: string,
  senderSecret: string,
): Promise<CompleteUploadResponse> {
  const payload = await requestJson(
    `${sessionsBase(options.apiBaseUrl)}/${encodeURIComponent(sessionId)}/complete`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${senderSecret}` },
    },
    options.timeoutMs ?? 20_000,
    options.signal,
  );

  const file = isRecord(payload) ? parseFileInfo(payload['file']) : null;
  if (
    !isRecord(payload) ||
    typeof payload['id'] !== 'string' ||
    payload['status'] !== 'ready' ||
    !file ||
    !isValidIsoDate(payload['expires_at'])
  ) {
    throw new ApiError(
      'UNEXPECTED_RESPONSE',
      'The server returned an invalid upload completion response.',
      502,
    );
  }

  return {
    id: payload['id'],
    status: 'ready',
    file,
    collection_code:
      typeof payload['collection_code'] === 'string' ? payload['collection_code'] : undefined,
    expires_at: payload['expires_at'],
  };
}

export async function requestDownloadUrl(
  options: SessionsApiOptions,
  sessionId: string,
  receiverSecret: string,
): Promise<DownloadUrlResponse> {
  const payload = await requestJson(
    `${sessionsBase(options.apiBaseUrl)}/${encodeURIComponent(sessionId)}/download-url`,
    {
      method: 'GET',
      headers: { Authorization: `Bearer ${receiverSecret}` },
    },
    options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    options.signal,
  );

  if (
    !isRecord(payload) ||
    typeof payload['download_url'] !== 'string' ||
    typeof payload['expires_in'] !== 'number' ||
    typeof payload['file_name'] !== 'string'
  ) {
    throw new ApiError(
      'UNEXPECTED_RESPONSE',
      'The server returned an invalid download URL response.',
      502,
    );
  }

  return {
    download_url: payload['download_url'],
    expires_in: payload['expires_in'],
    file_name: payload['file_name'],
    file_size: typeof payload['file_size'] === 'number' ? payload['file_size'] : null,
    mime_type: typeof payload['mime_type'] === 'string' ? payload['mime_type'] : null,
  };
}

export async function submitTextSnippet(
  options: SessionsApiOptions,
  sessionId: string,
  senderSecret: string,
  textKind: TextKind,
  textBody: string,
): Promise<SubmitTextResponse> {
  const payload = await requestJson(
    `${sessionsBase(options.apiBaseUrl)}/${encodeURIComponent(sessionId)}/text`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${senderSecret}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ text_kind: textKind, text_body: textBody }),
    },
    options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    options.signal,
  );

  if (
    !isRecord(payload) ||
    typeof payload['id'] !== 'string' ||
    payload['status'] !== 'ready' ||
    (payload['text_kind'] !== 'plain' &&
      payload['text_kind'] !== 'link' &&
      payload['text_kind'] !== 'code') ||
    typeof payload['char_count'] !== 'number' ||
    !isValidIsoDate(payload['expires_at'])
  ) {
    throw new ApiError(
      'UNEXPECTED_RESPONSE',
      'The server returned an invalid text transfer response.',
      502,
    );
  }

  return {
    id: payload['id'],
    status: 'ready',
    text_kind: payload['text_kind'],
    char_count: payload['char_count'],
    collection_code:
      typeof payload['collection_code'] === 'string' ? payload['collection_code'] : undefined,
    expires_at: payload['expires_at'],
  };
}

export async function createCodeSession(
  options: SessionsApiOptions,
): Promise<CreateCodeSessionResponse> {
  const payload = await requestJson(
    `${sessionsBase(options.apiBaseUrl)}/code`,
    { method: 'POST' },
    options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    options.signal,
  );

  if (
    !isRecord(payload) ||
    typeof payload['id'] !== 'string' ||
    payload['flow_type'] !== 'code' ||
    typeof payload['sender_secret'] !== 'string' ||
    typeof payload['match_number'] !== 'number' ||
    payload['status'] !== 'joined' ||
    !isValidIsoDate(payload['expires_at'])
  ) {
    throw new ApiError(
      'UNEXPECTED_RESPONSE',
      'The server returned an invalid code session response.',
      502,
    );
  }

  return {
    id: payload['id'],
    flow_type: 'code',
    sender_secret: payload['sender_secret'],
    match_number: payload['match_number'],
    status: 'joined',
    expires_at: payload['expires_at'],
  };
}

export async function claimByCode(
  options: SessionsApiOptions,
  code: string,
): Promise<ClaimCodeResponse> {
  const payload = await requestJson(
    `${sessionsBase(options.apiBaseUrl)}/claim`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code }),
    },
    options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    options.signal,
  );

  if (
    !isRecord(payload) ||
    typeof payload['id'] !== 'string' ||
    typeof payload['receiver_secret'] !== 'string' ||
    typeof payload['match_number'] !== 'number' ||
    payload['status'] !== 'awaiting_approval' ||
    !isValidIsoDate(payload['claim_expires_at']) ||
    !isValidIsoDate(payload['expires_at'])
  ) {
    throw new ApiError(
      'UNEXPECTED_RESPONSE',
      'The server returned an invalid claim response.',
      502,
    );
  }

  return {
    id: payload['id'],
    receiver_secret: payload['receiver_secret'],
    match_number: payload['match_number'],
    status: 'awaiting_approval',
    claim_expires_at: payload['claim_expires_at'],
    expires_at: payload['expires_at'],
  };
}

export async function decideCodeClaim(
  options: SessionsApiOptions,
  sessionId: string,
  senderSecret: string,
  decision: 'approve' | 'reject',
): Promise<DecideClaimResponse> {
  const payload = await requestJson(
    `${sessionsBase(options.apiBaseUrl)}/${encodeURIComponent(sessionId)}/approve`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${senderSecret}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ decision }),
    },
    options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    options.signal,
  );

  if (
    !isRecord(payload) ||
    typeof payload['id'] !== 'string' ||
    (payload['status'] !== 'ready' && payload['status'] !== 'cancelled') ||
    (payload['decision'] !== 'approve' && payload['decision'] !== 'reject') ||
    !isValidIsoDate(payload['expires_at'])
  ) {
    throw new ApiError(
      'UNEXPECTED_RESPONSE',
      'The server returned an invalid approval response.',
      502,
    );
  }

  return {
    id: payload['id'],
    status: payload['status'],
    decision: payload['decision'],
    file_deleted:
      typeof payload['file_deleted'] === 'boolean' ? payload['file_deleted'] : undefined,
    deletion_status:
      payload['deletion_status'] === 'deleted' ||
      payload['deletion_status'] === 'already_deleted' ||
      payload['deletion_status'] === 'pending_cleanup'
        ? payload['deletion_status']
        : undefined,
    expires_at: payload['expires_at'],
  };
}
