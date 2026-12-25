export interface ClaimedSession {
  readonly id: string;
  readonly file_path: string | null;
  readonly status: 'done' | 'expired' | 'cancelled';
}

export interface SessionLifecycleState {
  readonly id: string;
  readonly status:
    | 'waiting'
    | 'joined'
    | 'uploading'
    | 'ready'
    | 'awaiting_approval'
    | 'done'
    | 'expired'
    | 'cancelled';
  readonly expires_at: string;
}

export interface StorageEntry {
  readonly name: string;
  readonly isFolder: boolean;
  readonly createdAt: string | null;
}

export interface SessionStorageObjectEntry {
  readonly path: string;
  readonly createdAt: string | null;
}

export interface CleanupRepository {
  expireOverdueSessions(batchLimit: number): Promise<number>;
  claimSessionsForCleanup(
    batchLimit: number,
    leaseSeconds: number,
  ): Promise<readonly ClaimedSession[]>;
  markSessionStorageDeleted(sessionId: string): Promise<boolean>;
  getSessionLifecycleStates(ids: readonly string[]): Promise<readonly SessionLifecycleState[]>;
  getSessionIssuedUploadPaths?(sessionId: string): Promise<readonly string[]>;
  purgeExpiredRateLimits(batchLimit: number): Promise<number>;
}

export interface CleanupStorageAdapter {
  listTopLevelEntries(): Promise<readonly StorageEntry[]>;
  listSessionObjects(sessionId: string): Promise<readonly string[]>;
  listSessionObjectEntries?(sessionId: string): Promise<readonly SessionStorageObjectEntry[]>;
  removeObjects(paths: readonly string[]): Promise<void>;
}

export interface CleanupSummary {
  readonly ok: boolean;
  readonly expired_sessions: number;
  readonly claimed_sessions: number;
  readonly deleted_sessions: number;
  readonly late_objects_deleted: number;
  readonly orphan_objects_deleted: number;
  readonly rate_limits_purged: number;
  readonly failed_items: number;
}
