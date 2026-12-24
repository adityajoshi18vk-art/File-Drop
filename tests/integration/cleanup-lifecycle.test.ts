import { describe, expect, it } from 'vitest';
import { createCleanupHandler } from '../../supabase/functions/cleanup/cleanupHandler.ts';
import type {
  ClaimedSession,
  CleanupRepository,
  CleanupStorageAdapter,
  CleanupSummary,
  SessionLifecycleState,
  StorageEntry,
} from '../../supabase/functions/cleanup/types.ts';

const VALID_SECRET = 'scheduler-secret-value-at-least-32-chars-long-xyz';
const ACTIVE_ID = '11111111-1111-4111-8111-111111111111';
const EXPIRED_ID = '22222222-2222-4222-8222-222222222222';
const DONE_ID = '33333333-3333-4333-8333-333333333333';
const ORPHAN_ID = '44444444-4444-4444-8444-444444444444';
const FRESH_ORPHAN_ID = '55555555-5555-4555-8555-555555555555';

interface MockDbRow {
  id: string;
  status: SessionLifecycleState['status'];
  expires_at: string;
  file_path: string | null;
  storage_deleted_at: string | null;
  cleanup_claimed_at: string | null;
}

function createCleanupHarness(options?: {
  failDeleteForPath?: string;
  cleanupSecret?: string | undefined;
}) {
  const now = new Date('2026-12-25T10:30:00.000Z');
  const db = new Map<string, MockDbRow>();
  const storageObjects = new Map<string, { createdAt: string }>();
  let expiredRateLimits = 3;

  const repository: CleanupRepository = {
    async expireOverdueSessions(): Promise<number> {
      let count = 0;
      for (const row of db.values()) {
        if (
          ['waiting', 'joined', 'uploading', 'ready'].includes(row.status) &&
          Date.parse(row.expires_at) <= now.getTime()
        ) {
          row.status = 'expired';
          count += 1;
        }
      }
      return count;
    },

    async claimSessionsForCleanup(
      _batchLimit: number,
      leaseSeconds: number,
    ): Promise<readonly ClaimedSession[]> {
      const claimed: ClaimedSession[] = [];
      for (const row of db.values()) {
        const isClosed =
          row.status === 'done' || row.status === 'expired' || row.status === 'cancelled';
        const leaseExpired =
          row.cleanup_claimed_at === null ||
          now.getTime() - Date.parse(row.cleanup_claimed_at) >= leaseSeconds * 1000;
        if (isClosed && row.file_path && !row.storage_deleted_at && leaseExpired) {
          row.cleanup_claimed_at = now.toISOString();
          claimed.push({
            id: row.id,
            file_path: row.file_path,
            status: row.status as 'done' | 'expired' | 'cancelled',
          });
        }
      }
      return claimed;
    },

    async markSessionStorageDeleted(sessionId: string): Promise<boolean> {
      const row = db.get(sessionId);
      if (!row) return false;
      row.storage_deleted_at = now.toISOString();
      row.cleanup_claimed_at = null;
      row.file_path = null;
      return true;
    },

    async getSessionLifecycleStates(
      ids: readonly string[],
    ): Promise<readonly SessionLifecycleState[]> {
      return ids
        .map((id) => db.get(id))
        .filter((row): row is MockDbRow => row !== undefined)
        .map((row) => ({ id: row.id, status: row.status, expires_at: row.expires_at }));
    },

    async purgeExpiredRateLimits(): Promise<number> {
      const count = expiredRateLimits;
      expiredRateLimits = 0;
      return count;
    },
  };

  const storage: CleanupStorageAdapter = {
    async listTopLevelEntries(): Promise<readonly StorageEntry[]> {
      const folders = new Map<string, string>();
      const stray: StorageEntry[] = [];
      for (const [key, meta] of storageObjects.entries()) {
        const slashIdx = key.indexOf('/');
        if (slashIdx < 0) {
          stray.push({ name: key, isFolder: false, createdAt: meta.createdAt });
        } else {
          const folder = key.slice(0, slashIdx);
          if (!folders.has(folder)) {
            folders.set(folder, meta.createdAt);
          }
        }
      }
      return [
        ...Array.from(folders.entries()).map(([name, createdAt]) => ({
          name,
          isFolder: true,
          createdAt,
        })),
        ...stray,
      ];
    },

    async listSessionObjects(sessionId: string): Promise<readonly string[]> {
      return Array.from(storageObjects.keys()).filter((key) => key.startsWith(`${sessionId}/`));
    },

    async removeObjects(paths: readonly string[]): Promise<void> {
      for (const path of paths) {
        if (options?.failDeleteForPath && path === options.failDeleteForPath) {
          throw new Error('Simulated storage failure');
        }
        storageObjects.delete(path);
      }
    },
  };

  const handler = createCleanupHandler({
    repository,
    storage,
    cleanupSecret: options && 'cleanupSecret' in options ? options.cleanupSecret : VALID_SECRET,
    now: () => now,
  });

  const invoke = (secret = VALID_SECRET, method = 'POST') =>
    handler(
      new Request('https://api.example/functions/v1/cleanup', {
        method,
        headers: secret ? { Authorization: `Bearer ${secret}` } : {},
      }),
    );

  return { now, db, storageObjects, invoke };
}

describe('cleanup Edge Function security & lifecycle', () => {
  it('enforces scheduler authentication and fails closed when secret is missing or weak', async () => {
    const missingConfig = createCleanupHarness({ cleanupSecret: undefined });
    expect((await missingConfig.invoke()).status).toBe(503);

    const weakConfig = createCleanupHarness({ cleanupSecret: 'too-short' });
    expect((await weakConfig.invoke('too-short')).status).toBe(503);

    const normal = createCleanupHarness();
    expect((await normal.invoke('', 'GET')).status).toBe(405);
    expect((await normal.invoke('')).status).toBe(401);
    expect((await normal.invoke('wrong-secret-value-at-least-32-chars-long-111')).status).toBe(401);
  });

  it('expires overdue sessions, deletes files, preserves active sessions, handles late uploads and orphans, and purges rate limits', async () => {
    const h = createCleanupHarness();

    // Active session (MUST NOT be deleted)
    h.db.set(ACTIVE_ID, {
      id: ACTIVE_ID,
      status: 'uploading',
      expires_at: new Date(h.now.getTime() + 5 * 60_000).toISOString(),
      file_path: `${ACTIVE_ID}/obj-active`,
      storage_deleted_at: null,
      cleanup_claimed_at: null,
    });
    h.storageObjects.set(`${ACTIVE_ID}/obj-active`, { createdAt: h.now.toISOString() });

    // Overdue session (MUST be expired & deleted)
    h.db.set(EXPIRED_ID, {
      id: EXPIRED_ID,
      status: 'ready',
      expires_at: new Date(h.now.getTime() - 60_000).toISOString(),
      file_path: `${EXPIRED_ID}/obj-expired`,
      storage_deleted_at: null,
      cleanup_claimed_at: null,
    });
    h.storageObjects.set(`${EXPIRED_ID}/obj-expired`, {
      createdAt: new Date(h.now.getTime() - 12 * 60_000).toISOString(),
    });

    // Already-done session with a LATE upload arriving after storage_deleted_at was set
    h.db.set(DONE_ID, {
      id: DONE_ID,
      status: 'done',
      expires_at: new Date(h.now.getTime() - 2 * 60_000).toISOString(),
      file_path: null,
      storage_deleted_at: new Date(h.now.getTime() - 90_000).toISOString(),
      cleanup_claimed_at: null,
    });
    h.storageObjects.set(`${DONE_ID}/late-upload-obj`, { createdAt: h.now.toISOString() });

    // Old true orphan (MUST be deleted)
    h.storageObjects.set(`${ORPHAN_ID}/stray-old`, {
      createdAt: new Date(h.now.getTime() - 20 * 60_000).toISOString(),
    });

    // Fresh orphan inside grace period (MUST be skipped to avoid racing active create/upload)
    h.storageObjects.set(`${FRESH_ORPHAN_ID}/brand-new`, {
      createdAt: new Date(h.now.getTime() - 60_000).toISOString(),
    });

    const res = await h.invoke();
    expect(res.status).toBe(200);
    const summary = (await res.json()) as CleanupSummary;
    expect(summary).toEqual({
      ok: true,
      expired_sessions: 1,
      claimed_sessions: 1,
      deleted_sessions: 1,
      late_objects_deleted: 1,
      orphan_objects_deleted: 1,
      rate_limits_purged: 3,
      failed_items: 0,
    });

    // Active & fresh-grace objects preserved; expired, late, and old orphan deleted
    expect(h.storageObjects.has(`${ACTIVE_ID}/obj-active`)).toBe(true);
    expect(h.storageObjects.has(`${FRESH_ORPHAN_ID}/brand-new`)).toBe(true);
    expect(h.storageObjects.has(`${EXPIRED_ID}/obj-expired`)).toBe(false);
    expect(h.storageObjects.has(`${DONE_ID}/late-upload-obj`)).toBe(false);
    expect(h.storageObjects.has(`${ORPHAN_ID}/stray-old`)).toBe(false);
    expect(h.db.get(EXPIRED_ID)?.status).toBe('expired');
    expect(h.db.get(EXPIRED_ID)?.file_path).toBeNull();

    // Repeated execution is safe and idempotent
    const secondRes = await h.invoke();
    expect(secondRes.status).toBe(200);
    const secondSummary = (await secondRes.json()) as CleanupSummary;
    expect(secondSummary.deleted_sessions).toBe(0);
    expect(secondSummary.late_objects_deleted).toBe(0);
    expect(secondSummary.orphan_objects_deleted).toBe(0);
    expect(secondSummary.rate_limits_purged).toBe(0);
  });

  it('handles partial failures without losing track of undeleted sessions', async () => {
    const failingPath = `${EXPIRED_ID}/fail-once`;
    const h = createCleanupHarness({ failDeleteForPath: failingPath });

    h.db.set(EXPIRED_ID, {
      id: EXPIRED_ID,
      status: 'expired',
      expires_at: new Date(h.now.getTime() - 60_000).toISOString(),
      file_path: failingPath,
      storage_deleted_at: null,
      cleanup_claimed_at: null,
    });
    h.storageObjects.set(failingPath, {
      createdAt: new Date(h.now.getTime() - 12 * 60_000).toISOString(),
    });

    h.db.set(DONE_ID, {
      id: DONE_ID,
      status: 'done',
      expires_at: new Date(h.now.getTime() - 60_000).toISOString(),
      file_path: `${DONE_ID}/ok-obj`,
      storage_deleted_at: null,
      cleanup_claimed_at: null,
    });
    h.storageObjects.set(`${DONE_ID}/ok-obj`, {
      createdAt: new Date(h.now.getTime() - 5 * 60_000).toISOString(),
    });

    const res = await h.invoke();
    expect(res.status).toBe(207);
    const summary = (await res.json()) as CleanupSummary;
    expect(summary.ok).toBe(false);
    expect(summary.deleted_sessions).toBe(1);
    expect(summary.failed_items).toBe(1);

    // Failed session remains unmarked so next cleanup retries after lease expiry
    expect(h.db.get(EXPIRED_ID)?.storage_deleted_at).toBeNull();
    // Healthy session still completed cleanly
    expect(h.storageObjects.has(`${DONE_ID}/ok-obj`)).toBe(false);
    expect(h.db.get(DONE_ID)?.storage_deleted_at).not.toBeNull();
  });

  it('prevents concurrent cleanup executions from double-claiming the same session', async () => {
    const h = createCleanupHarness();
    h.db.set(EXPIRED_ID, {
      id: EXPIRED_ID,
      status: 'expired',
      expires_at: new Date(h.now.getTime() - 60_000).toISOString(),
      file_path: `${EXPIRED_ID}/single-claim`,
      storage_deleted_at: null,
      cleanup_claimed_at: null,
    });
    h.storageObjects.set(`${EXPIRED_ID}/single-claim`, {
      createdAt: new Date(h.now.getTime() - 12 * 60_000).toISOString(),
    });

    const [r1, r2] = await Promise.all([h.invoke(), h.invoke()]);
    const [s1, s2] = (await Promise.all([r1.json(), r2.json()])) as [
      CleanupSummary,
      CleanupSummary,
    ];
    expect(s1.claimed_sessions + s2.claimed_sessions).toBe(1);
    expect(h.storageObjects.size).toBe(0);
  });
});
