import { constantTimeEqualHashed } from '../sessions/crypto.ts';
import type {
  CleanupRepository,
  CleanupStorageAdapter,
  CleanupSummary,
  SessionStorageObjectEntry,
} from './types.ts';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MIN_CLEANUP_SECRET_LENGTH = 32;
const DEFAULT_ORPHAN_GRACE_MS = 15 * 60 * 1000; // 15 minutes (above max 10m session TTL)
const DEFAULT_BATCH_LIMIT = 100;
const DEFAULT_LEASE_SECONDS = 120;

export interface CleanupHandlerConfig {
  readonly repository: CleanupRepository;
  readonly storage: CleanupStorageAdapter;
  readonly cleanupSecret: string | undefined;
  readonly orphanGraceMs?: number;
  readonly batchLimit?: number;
  readonly leaseSeconds?: number;
  readonly now?: () => Date;
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

function extractBearer(request: Request): string | null {
  const header = request.headers.get('authorization');
  if (!header) return null;
  const parts = header.trim().split(/\s+/);
  if (parts.length !== 2 || parts[0]?.toLowerCase() !== 'bearer') {
    return null;
  }
  return parts[1]?.trim() || null;
}

function isClosedStatus(status: string): boolean {
  return status === 'done' || status === 'expired' || status === 'cancelled';
}

function isPastGraceWindow(createdAt: string | null, nowMs: number, graceMs: number): boolean {
  if (!createdAt) {
    // Unknown timestamp: fail safe by preserving until a concrete object timestamp is known
    // or until handled via a closed DB session record.
    return false;
  }
  const createdMs = Date.parse(createdAt);
  if (!Number.isFinite(createdMs)) {
    return false;
  }
  return nowMs - createdMs >= graceMs;
}

export function createCleanupHandler(config: CleanupHandlerConfig) {
  const nowFn = config.now ?? (() => new Date());
  const orphanGraceMs = config.orphanGraceMs ?? DEFAULT_ORPHAN_GRACE_MS;
  const batchLimit = config.batchLimit ?? DEFAULT_BATCH_LIMIT;
  const leaseSeconds = config.leaseSeconds ?? DEFAULT_LEASE_SECONDS;

  return async function handleCleanup(request: Request): Promise<Response> {
    if (request.method !== 'POST') {
      return jsonResponse(405, {
        error: 'METHOD_NOT_ALLOWED',
        message: 'Cleanup accepts POST requests only.',
      });
    }

    // Fail closed if the dedicated scheduler secret is unset or weak.
    const expectedSecret = config.cleanupSecret?.trim() ?? '';
    if (expectedSecret.length < MIN_CLEANUP_SECRET_LENGTH) {
      return jsonResponse(503, {
        error: 'CLEANUP_NOT_CONFIGURED',
        message: 'Cleanup scheduler authentication is not configured.',
      });
    }

    const provided = extractBearer(request);
    if (!provided || !(await constantTimeEqualHashed(provided, expectedSecret))) {
      return jsonResponse(401, {
        error: 'UNAUTHORIZED',
        message: 'Valid scheduler credentials are required.',
      });
    }

    const now = nowFn();
    const nowMs = now.getTime();
    let expiredSessions = 0;
    let claimedSessions = 0;
    let deletedSessions = 0;
    let lateObjectsDeleted = 0;
    let orphanObjectsDeleted = 0;
    let rateLimitsPurged = 0;
    let failedItems = 0;

    // 1. Mark overdue active sessions as expired (atomic SKIP LOCKED).
    try {
      expiredSessions = await config.repository.expireOverdueSessions(batchLimit * 2);
    } catch {
      failedItems += 1;
    }

    // 2. Claim closed sessions with undeleted files/issued paths and remove all objects under their prefix.
    const attemptedClaimedIds = new Set<string>();
    try {
      const claimed = await config.repository.claimSessionsForCleanup(batchLimit, leaseSeconds);
      claimedSessions = claimed.length;

      for (const session of claimed) {
        attemptedClaimedIds.add(session.id);
        try {
          const targets = new Set<string>();
          if (session.file_path && session.file_path.startsWith(`${session.id}/`)) {
            targets.add(session.file_path);
          }

          if (typeof config.repository.getSessionIssuedUploadPaths === 'function') {
            const issued = await config.repository.getSessionIssuedUploadPaths(session.id);
            for (const path of issued) {
              if (path && path.startsWith(`${session.id}/`)) {
                targets.add(path);
              }
            }
          }

          const listed = await config.storage.listSessionObjects(session.id);
          for (const path of listed) {
            if (path.startsWith(`${session.id}/`)) {
              targets.add(path);
            }
          }

          if (targets.size > 0) {
            await config.storage.removeObjects(Array.from(targets));
          }

          await config.repository.markSessionStorageDeleted(session.id);
          deletedSessions += 1;
        } catch {
          // Leave storage_deleted_at NULL so the next scheduled run retries after lease expiry.
          failedItems += 1;
        }
      }
    } catch {
      failedItems += 1;
    }

    // 3. Reconcile Storage prefixes to catch late uploads after close/expiry/cancel and orphans.
    //    Active sessions (waiting/joined/uploading/ready/awaiting_approval and unexpired) are NEVER touched.
    try {
      const topEntries = await config.storage.listTopLevelEntries();
      const candidateIds: string[] = [];
      const strayEntries: Array<{ name: string; createdAt: string | null }> = [];

      for (const entry of topEntries) {
        if (entry.isFolder && UUID_RE.test(entry.name)) {
          if (!attemptedClaimedIds.has(entry.name)) {
            candidateIds.push(entry.name);
          }
        } else {
          strayEntries.push({ name: entry.name, createdAt: entry.createdAt });
        }
      }

      // Remove stray top-level files outside valid session UUID folders once past grace window.
      for (const stray of strayEntries) {
        if (isPastGraceWindow(stray.createdAt, nowMs, orphanGraceMs)) {
          try {
            await config.storage.removeObjects([stray.name]);
            orphanObjectsDeleted += 1;
          } catch {
            failedItems += 1;
          }
        }
      }

      if (candidateIds.length > 0) {
        const states = await config.repository.getSessionLifecycleStates(candidateIds);
        const stateById = new Map(states.map((row) => [row.id, row]));

        for (const folderId of candidateIds) {
          const state = stateById.get(folderId);

          if (state) {
            const isOverdue = new Date(state.expires_at).getTime() <= nowMs;
            const isActive = !isClosedStatus(state.status) && !isOverdue;
            if (isActive) {
              continue; // Never touch files belonging to active sessions.
            }

            try {
              const objects = await config.storage.listSessionObjects(folderId);
              if (objects.length > 0) {
                await config.storage.removeObjects(objects);
                lateObjectsDeleted += objects.length;
              }
            } catch {
              failedItems += 1;
            }
            continue;
          }

          // True orphan: folder UUID has no DB session record.
          // Because Supabase virtual folders report created_at = null, inspect each child
          // object's real created_at timestamp against the grace window.
          try {
            const folderEntry = topEntries.find((entry) => entry.name === folderId);
            const objectEntries: readonly SessionStorageObjectEntry[] =
              typeof config.storage.listSessionObjectEntries === 'function'
                ? await config.storage.listSessionObjectEntries(folderId)
                : (await config.storage.listSessionObjects(folderId)).map((path) => ({
                    path,
                    createdAt: folderEntry?.createdAt ?? null,
                  }));

            const agedPaths = objectEntries
              .filter((obj) =>
                isPastGraceWindow(
                  obj.createdAt ?? folderEntry?.createdAt ?? null,
                  nowMs,
                  orphanGraceMs,
                ),
              )
              .map((obj) => obj.path);

            if (agedPaths.length > 0) {
              await config.storage.removeObjects(agedPaths);
              orphanObjectsDeleted += agedPaths.length;
            }
          } catch {
            failedItems += 1;
          }
        }
      }
    } catch {
      failedItems += 1;
    }

    // 4. Purge expired rate-limit windows.
    try {
      rateLimitsPurged = await config.repository.purgeExpiredRateLimits(1000);
    } catch {
      failedItems += 1;
    }

    const summary: CleanupSummary = {
      ok: failedItems === 0,
      expired_sessions: expiredSessions,
      claimed_sessions: claimedSessions,
      deleted_sessions: deletedSessions,
      late_objects_deleted: lateObjectsDeleted,
      orphan_objects_deleted: orphanObjectsDeleted,
      rate_limits_purged: rateLimitsPurged,
      failed_items: failedItems,
    };

    // Never return filenames, secrets, session IDs, or object keys.
    return jsonResponse(failedItems === 0 ? 200 : 207, summary);
  };
}
