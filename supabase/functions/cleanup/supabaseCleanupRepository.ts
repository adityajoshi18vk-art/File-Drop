import { createClient } from 'npm:@supabase/supabase-js@2';
import type {
  ClaimedSession,
  CleanupRepository,
  CleanupStorageAdapter,
  SessionLifecycleState,
  SessionStorageObjectEntry,
  StorageEntry,
} from './types.ts';

const TOP_LEVEL_PAGE_SIZE = 1000;
const TOP_LEVEL_MAX_PAGES = 20; // Up to 20,000 top-level entries per sweep
const SESSION_OBJECTS_PAGE_SIZE = 100;
const SESSION_OBJECTS_MAX_PAGES = 50; // Up to 5,000 objects per session prefix

export function createSupabaseCleanupClients(
  supabaseUrl: string,
  serverKey: string,
  bucketName: string,
): { repository: CleanupRepository; storage: CleanupStorageAdapter } {
  const client = createClient(supabaseUrl, serverKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
  });

  const repository: CleanupRepository = {
    async expireOverdueSessions(batchLimit: number): Promise<number> {
      const { data, error } = await client.rpc('expire_overdue_sessions', {
        p_batch_limit: batchLimit,
      });
      if (error) throw new Error('Failed to expire overdue sessions.');
      return typeof data === 'number' ? data : Number(data ?? 0);
    },

    async claimSessionsForCleanup(
      batchLimit: number,
      leaseSeconds: number,
    ): Promise<readonly ClaimedSession[]> {
      const { data, error } = await client.rpc('claim_sessions_for_cleanup', {
        p_batch_limit: batchLimit,
        p_lease_seconds: leaseSeconds,
      });
      if (error || !Array.isArray(data)) {
        throw new Error('Failed to claim sessions for cleanup.');
      }
      return data as ClaimedSession[];
    },

    async markSessionStorageDeleted(sessionId: string): Promise<boolean> {
      const { data, error } = await client.rpc('mark_session_storage_deleted', {
        p_session_id: sessionId,
      });
      if (error) throw new Error('Failed to mark storage deleted.');
      return Boolean(data);
    },

    async getSessionLifecycleStates(
      ids: readonly string[],
    ): Promise<readonly SessionLifecycleState[]> {
      if (ids.length === 0) return [];
      const { data, error } = await client.rpc('get_session_lifecycle_states', {
        p_ids: [...ids],
      });
      if (error || !Array.isArray(data)) {
        throw new Error('Failed to query session lifecycle states.');
      }
      return data as SessionLifecycleState[];
    },

    async getSessionIssuedUploadPaths(sessionId: string): Promise<readonly string[]> {
      const { data, error } = await client.rpc('get_session_issued_upload_paths', {
        p_session_id: sessionId,
      });
      if (error) throw new Error('Failed to query issued upload paths.');
      return Array.isArray(data) ? (data as string[]) : [];
    },

    async purgeExpiredRateLimits(batchLimit: number): Promise<number> {
      const { data, error } = await client.rpc('purge_expired_rate_limits', {
        p_batch_limit: batchLimit,
      });
      if (error) throw new Error('Failed to purge expired rate limits.');
      return typeof data === 'number' ? data : Number(data ?? 0);
    },
  };

  async function listSessionObjectEntriesInternal(
    sessionId: string,
  ): Promise<readonly SessionStorageObjectEntry[]> {
    const entries: SessionStorageObjectEntry[] = [];
    for (let page = 0; page < SESSION_OBJECTS_MAX_PAGES; page += 1) {
      const offset = page * SESSION_OBJECTS_PAGE_SIZE;
      const { data, error } = await client.storage.from(bucketName).list(sessionId, {
        limit: SESSION_OBJECTS_PAGE_SIZE,
        offset,
      });
      if (error || !data) {
        throw new Error('Failed to list session storage objects.');
      }
      for (const item of data) {
        if (item.name.length > 0) {
          entries.push({
            path: `${sessionId}/${item.name}`,
            createdAt: item.created_at ?? null,
          });
        }
      }
      if (data.length < SESSION_OBJECTS_PAGE_SIZE) {
        break;
      }
    }
    return entries;
  }

  const storage: CleanupStorageAdapter = {
    async listTopLevelEntries(): Promise<readonly StorageEntry[]> {
      const entries: StorageEntry[] = [];
      for (let page = 0; page < TOP_LEVEL_MAX_PAGES; page += 1) {
        const offset = page * TOP_LEVEL_PAGE_SIZE;
        const { data, error } = await client.storage.from(bucketName).list('', {
          limit: TOP_LEVEL_PAGE_SIZE,
          offset,
        });
        if (error || !data) {
          throw new Error('Failed to list top-level storage entries.');
        }
        for (const item of data) {
          if (item.name.length > 0) {
            entries.push({
              name: item.name,
              isFolder: item.id === null,
              createdAt: item.created_at ?? null,
            });
          }
        }
        if (data.length < TOP_LEVEL_PAGE_SIZE) {
          break;
        }
      }
      return entries;
    },

    async listSessionObjectEntries(
      sessionId: string,
    ): Promise<readonly SessionStorageObjectEntry[]> {
      return listSessionObjectEntriesInternal(sessionId);
    },

    async listSessionObjects(sessionId: string): Promise<readonly string[]> {
      const entries = await listSessionObjectEntriesInternal(sessionId);
      return entries.map((entry) => entry.path);
    },

    async removeObjects(paths: readonly string[]): Promise<void> {
      if (paths.length === 0) return;
      const { error } = await client.storage.from(bucketName).remove([...paths]);
      if (error) {
        throw new Error('Failed to delete storage objects.');
      }
    },
  };

  return { repository, storage };
}
