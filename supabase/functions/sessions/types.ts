export type SessionFlowType = 'qr' | 'code';

export type SessionStatus =
  | 'waiting'
  | 'joined'
  | 'uploading'
  | 'ready'
  | 'awaiting_approval'
  | 'done'
  | 'expired'
  | 'cancelled';

export type SessionRole = 'receiver' | 'sender';

/**
 * Thrown strictly when PostgreSQL reports SQLSTATE 23505 on sessions_code_hash_uidx.
 * Callers must NOT retry on other database errors.
 */
export class CodeHashConflictError extends Error {
  constructor() {
    super('Collection code hash collision.');
    this.name = 'CodeHashConflictError';
  }
}

export interface SessionRecord {
  readonly id: string;
  readonly flow_type?: SessionFlowType;
  readonly receiver_hash: string | null;
  readonly join_hash: string | null;
  readonly sender_hash: string | null;
  readonly code_hash?: string | null;
  readonly claim_receiver_hash?: string | null;
  readonly claim_expires_at?: string | null;
  readonly code_issued_at?: string | null;
  readonly match_number: number;
  readonly status: SessionStatus;
  readonly file_path: string | null;
  readonly file_name: string | null;
  readonly file_size: number | null;
  readonly mime_type: string | null;
  readonly text_body: string | null;
  readonly text_kind?: 'plain' | 'link' | 'code' | null;
  readonly upload_url_count?: number;
  readonly reserved_bytes?: number;
  readonly issued_upload_paths?: readonly string[];
  readonly created_at: string;
  readonly expires_at: string;
}

export interface ReserveUploadSlotResult {
  readonly ok: boolean;
  readonly error_code:
    | null
    | 'INVALID_REQUEST'
    | 'SESSION_NOT_FOUND'
    | 'FORBIDDEN'
    | 'SESSION_EXPIRED'
    | 'SESSION_CANCELLED'
    | 'SESSION_CLOSED'
    | 'INVALID_TRANSITION'
    | 'UPLOAD_RETRY_LIMIT_REACHED'
    | 'STORAGE_CAP_REACHED';
  readonly previous_file_path: string | null;
  readonly issued_upload_paths: readonly string[];
  readonly expires_at: string | null;
  readonly upload_url_count: number;
  readonly reserved_bytes: number;
}

export interface CreateSessionInput {
  readonly id: string;
  readonly receiver_hash: string;
  readonly join_hash: string;
  readonly match_number: number;
  readonly expires_at: string;
}

export interface CreateCodeSessionInput {
  readonly id: string;
  readonly sender_hash: string;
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

export interface SetCodeResult {
  readonly ok: boolean;
  readonly error_code:
    | null
    | 'INVALID_REQUEST'
    | 'SESSION_NOT_FOUND'
    | 'FORBIDDEN'
    | 'SESSION_CLOSED'
    | 'SESSION_EXPIRED'
    | 'INVALID_TRANSITION';
  readonly expires_at: string | null;
}

export interface FinalizeCodeSessionResult {
  readonly ok: boolean;
  readonly error_code:
    | null
    | 'INVALID_REQUEST'
    | 'SESSION_NOT_FOUND'
    | 'FORBIDDEN'
    | 'SESSION_EXPIRED'
    | 'SESSION_CANCELLED'
    | 'SESSION_CLOSED'
    | 'INVALID_TRANSITION';
  readonly expires_at: string | null;
  readonly previous_file_path?: string | null;
}

export interface ClaimCodeResult {
  readonly ok: boolean;
  readonly error_code: null | 'INVALID_OR_EXPIRED_CODE';
  readonly id: string | null;
  readonly match_number: number | null;
  readonly claim_expires_at: string | null;
  readonly expires_at: string | null;
}

export interface DecideClaimResult {
  readonly ok: boolean;
  readonly error_code:
    | null
    | 'INVALID_REQUEST'
    | 'SESSION_NOT_FOUND'
    | 'FORBIDDEN'
    | 'INVALID_TRANSITION'
    | 'CLAIM_EXPIRED';
  readonly new_status: SessionStatus | null;
  readonly previous_file_path: string | null;
  readonly expires_at: string | null;
}

export interface TransitionPayload {
  readonly file_path?: string | null;
  readonly file_name?: string | null;
  readonly file_size?: number | null;
  readonly mime_type?: string | null;
  readonly text_body?: string | null;
  readonly text_kind?: 'plain' | 'link' | 'code' | null;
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
  createCodeSession?(input: CreateCodeSessionInput): Promise<SessionRecord>;
  getSessionById(sessionId: string): Promise<SessionRecord | null>;
  joinSession(sessionId: string, joinHash: string, senderHash: string): Promise<JoinSessionResult>;
  setCollectionCode?(
    sessionId: string,
    senderHash: string,
    codeHash: string,
    expiresAt: string,
  ): Promise<SetCodeResult>;
  finalizeCodeTextSession?(
    sessionId: string,
    senderHash: string,
    textBody: string,
    textKind: 'plain' | 'link' | 'code',
    codeHash: string,
    expiresAt: string,
  ): Promise<FinalizeCodeSessionResult>;
  finalizeCodeFileSession?(
    sessionId: string,
    senderHash: string,
    fileSize: number,
    mimeType: string,
    codeHash: string,
    expiresAt: string,
  ): Promise<FinalizeCodeSessionResult>;
  claimCodeSession?(
    codeHash: string,
    claimReceiverHash: string,
    approvalWindowSeconds: number,
  ): Promise<ClaimCodeResult>;
  decideCodeClaim?(
    sessionId: string,
    senderHash: string,
    decision: 'approve' | 'reject',
  ): Promise<DecideClaimResult>;
  transitionSession(
    sessionId: string,
    actorRole: SessionRole,
    actorHash: string,
    targetStatus: 'cancelled' | 'done' | 'uploading' | 'ready',
    payload?: TransitionPayload,
  ): Promise<TransitionResult>;
  reserveUploadSlot?(
    sessionId: string,
    senderHash: string,
    filePath: string,
    fileName: string,
    fileSize: number,
    mimeType: string,
    globalStorageCapBytes: number,
    maxUploadUrls: number,
  ): Promise<ReserveUploadSlotResult>;
  releaseUploadReservation?(
    sessionId: string,
    senderHash: string,
    failedPath: string,
  ): Promise<boolean>;
  expireSessionIfOverdue(sessionId: string): Promise<SessionRecord | null>;
  markStorageDeleted(sessionId: string): Promise<boolean>;
  getActiveStorageBytes(): Promise<number>;
  countActiveSessions(): Promise<number>;
  checkRateLimit(bucketKey: string, limit: number, windowSeconds: number): Promise<RateLimitResult>;
}
