import { createClient } from 'npm:@supabase/supabase-js@2';
import type {
  ClaimedSession,
  CleanupRepository,
  CleanupStorageAdapter,
  SessionLifecycleState,
  StorageEntry,
} from './types.ts';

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

    async purgeExpiredRateLimits(batchLimit: number): Promise<number> {
      const { data, error } = await client.rpc('purge_expired_rate_limits', {
        p_batch_limit: batchLimit,
      });
      if (error) throw new Error('Failed to purge expired rate limits.');
      return typeof data === 'number' ? data : Number(data ?? 0);
    },
  };

  const storage: CleanupStorageAdapter = {
    async listTopLevelEntries(): Promise<readonly StorageEntry[]> {
      const { data, error } = await client.storage.from(bucketName).list('', { limit: 1000 });
      if (error || !data) {
        throw new Error('Failed to list top-level storage entries.');
      }
      return data
        .filter((item) => item.name.length > 0)
        .map((item) => ({
          name: item.name,
          isFolder: item.id === null,
          createdAt: item.created_at ?? null,
        }));
    },

    async listSessionObjects(sessionId: string): Promise<readonly string[]> {
      const { data, error } = await client.storage.from(bucketName).list(sessionId, { limit: 100 });
      if (error || !data) {
        throw new Error('Failed to list session storage objects.');
      }
      return data.filter((item) => item.name.length > 0).map((item) => `${sessionId}/${item.name}`);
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
