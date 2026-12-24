export type SessionStatus =
  'waiting' | 'joined' | 'uploading' | 'ready' | 'done' | 'expired' | 'cancelled';

export type SessionRole = 'receiver' | 'sender';

export interface SessionRecord {
  readonly id: string;
  readonly receiver_hash: string;
  readonly join_hash: string | null;
  readonly sender_hash: string | null;
  readonly match_number: number;
  readonly status: SessionStatus;
  readonly file_path: string | null;
  readonly file_name: string | null;
  readonly file_size: number | null;
  readonly mime_type: string | null;
  readonly text_body: string | null;
  readonly created_at: string;
  readonly expires_at: string;
}

export interface CreateSessionInput {
  readonly id: string;
  readonly receiver_hash: string;
  readonly join_hash: string;
  readonly match_number: number;
  readonly expires_at: string;
}

export interface JoinSessionResult {
  readonly ok: boolean;
  readonly error_code:
    | null
    | 'INVALID_REQUEST'
    | 'SESSION_NOT_FOUND'
    | 'SESSION_EXPIRED'
    | 'SESSION_CANCELLED'
    | 'SESSION_CLOSED'
    | 'INVALID_JOIN_TOKEN'
    | 'SESSION_ALREADY_JOINED';
  readonly match_number: number | null;
  readonly expires_at: string | null;
}

export interface TransitionPayload {
  readonly file_path?: string | null;
  readonly file_name?: string | null;
  readonly file_size?: number | null;
  readonly mime_type?: string | null;
  readonly text_body?: string | null;
}

export interface TransitionResult {
  readonly ok: boolean;
  readonly error_code:
    | null
    | 'FORBIDDEN'
    | 'SESSION_NOT_FOUND'
    | 'SESSION_EXPIRED'
    | 'SESSION_CANCELLED'
    | 'SESSION_CLOSED'
    | 'INVALID_TRANSITION';
  readonly previous_status: SessionStatus | null;
  readonly new_status: SessionStatus | null;
  readonly previous_file_path: string | null;
  readonly expires_at: string | null;
}

export interface RateLimitResult {
  readonly allowed: boolean;
  readonly current_count: number;
  readonly limit_max: number;
  readonly retry_after_seconds: number;
}

export interface StorageObjectMetadata {
  readonly path: string;
  readonly size: number;
  readonly mimeType: string | null;
}

export interface SignedUploadResult {
  readonly uploadUrl: string;
  readonly expiresInSeconds: number;
}

export interface StorageAdapter {
  createSignedUploadUrl(path: string, contentType: string): Promise<SignedUploadResult>;
  createSignedDownloadUrl(
    path: string,
    expiresInSeconds: number,
    downloadFilename: string,
  ): Promise<string>;
  getObjectMetadata(path: string): Promise<StorageObjectMetadata | null>;
  downloadObjectBytes(path: string): Promise<Uint8Array | null>;
  removeObjects(paths: readonly string[]): Promise<void>;
  listSessionObjects(sessionId: string): Promise<readonly string[]>;
}

export interface SessionRepository {
  createSession(input: CreateSessionInput): Promise<SessionRecord>;
  getSessionById(sessionId: string): Promise<SessionRecord | null>;
  joinSession(sessionId: string, joinHash: string, senderHash: string): Promise<JoinSessionResult>;
  transitionSession(
    sessionId: string,
    actorRole: SessionRole,
    actorHash: string,
    targetStatus: 'cancelled' | 'done' | 'uploading' | 'ready',
    payload?: TransitionPayload,
  ): Promise<TransitionResult>;
  expireSessionIfOverdue(sessionId: string): Promise<SessionRecord | null>;
  markStorageDeleted(sessionId: string): Promise<boolean>;
  getActiveStorageBytes(): Promise<number>;
  checkRateLimit(bucketKey: string, limit: number, windowSeconds: number): Promise<RateLimitResult>;
}
