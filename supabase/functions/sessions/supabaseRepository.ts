import { createClient, type SupabaseClient } from 'npm:@supabase/supabase-js@2';
import {
  CodeHashConflictError,
  type ClaimCodeResult,
  type CreateCodeSessionInput,
  type CreateSessionInput,
  type DecideClaimResult,
  type FinalizeCodeSessionResult,
  type JoinSessionResult,
  type RateLimitResult,
  type ReserveUploadSlotResult,
  type SessionRecord,
  type SessionRepository,
  type SessionRole,
  type SetCodeResult,
  type SignedUploadResult,
  type StorageAdapter,
  type StorageObjectMetadata,
  type TransitionPayload,
  type TransitionResult,
} from './types.ts';

/**
 * Resolves the server-only Supabase key, preferring the modern JSON dictionary
 * `SUPABASE_SECRET_KEYS` (`{"default":"sb_secret_..."}`) and falling back to the
 * legacy `SUPABASE_SERVICE_ROLE_KEY` during the deprecation transition window.
 */
export function resolveServerApiKey(envGet: (name: string) => string | undefined): string {
  const secretKeysRaw = envGet('SUPABASE_SECRET_KEYS');
  if (secretKeysRaw) {
    const parsed = JSON.parse(secretKeysRaw) as Record<string, unknown>;
    const defaultKey = parsed['default'];
    if (typeof defaultKey === 'string' && defaultKey.length > 0) {
      return defaultKey;
    }
  }

  const legacyKey = envGet('SUPABASE_SERVICE_ROLE_KEY');
  if (legacyKey && legacyKey.length > 0) {
    return legacyKey;
  }

  throw new Error('Missing server Supabase secret key configuration.');
}

function createAdminClient(supabaseUrl: string, serverKey: string): SupabaseClient {
  return createClient(supabaseUrl, serverKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
  });
}

const SESSION_SELECT_COLUMNS =
  'id, flow_type, receiver_hash, join_hash, sender_hash, code_hash, claim_receiver_hash, claim_expires_at, code_issued_at, match_number, status, file_path, file_name, file_size, mime_type, text_body, text_kind, upload_url_count, reserved_bytes, issued_upload_paths, created_at, expires_at';

export function createSupabaseRepository(
  supabaseUrl: string,
  serverKey: string,
): SessionRepository {
  const client = createAdminClient(supabaseUrl, serverKey);

  return {
    async createSession(input: CreateSessionInput): Promise<SessionRecord> {
      const { data, error } = await client
        .from('sessions')
        .insert({
          id: input.id,
          flow_type: 'qr',
          receiver_hash: input.receiver_hash,
          join_hash: input.join_hash,
          match_number: input.match_number,
          status: 'waiting',
          expires_at: input.expires_at,
        })
        .select(SESSION_SELECT_COLUMNS)
        .single();

      if (error || !data) {
        throw new Error('Database insert failed.');
      }

      return data as SessionRecord;
    },

    async createCodeSession(input: CreateCodeSessionInput): Promise<SessionRecord> {
      const { data, error } = await client
        .from('sessions')
        .insert({
          id: input.id,
          flow_type: 'code',
          receiver_hash: null,
          sender_hash: input.sender_hash,
          match_number: input.match_number,
          status: 'joined',
          expires_at: input.expires_at,
        })
        .select(SESSION_SELECT_COLUMNS)
        .single();

      if (error || !data) {
        throw new Error('Database code session insert failed.');
      }

      return data as SessionRecord;
    },

    async getSessionById(sessionId: string): Promise<SessionRecord | null> {
      const { data, error } = await client
        .from('sessions')
        .select(SESSION_SELECT_COLUMNS)
        .eq('id', sessionId)
        .maybeSingle();

      if (error) {
        throw new Error('Database query failed.');
      }

      return (data as SessionRecord | null) ?? null;
    },

    async joinSession(
      sessionId: string,
      joinHash: string,
      senderHash: string,
    ): Promise<JoinSessionResult> {
      const { data, error } = await client.rpc('join_session', {
        p_session_id: sessionId,
        p_join_hash: joinHash,
        p_sender_hash: senderHash,
      });

      if (error || !Array.isArray(data) || data.length === 0) {
        throw new Error('Database join RPC failed.');
      }

      return data[0] as JoinSessionResult;
    },

    async setCollectionCode(
      sessionId: string,
      senderHash: string,
      codeHash: string,
      expiresAt: string,
    ): Promise<SetCodeResult> {
      const { data, error } = await client.rpc('set_session_collection_code', {
        p_session_id: sessionId,
        p_sender_hash: senderHash,
        p_code_hash: codeHash,
        p_expires_at: expiresAt,
      });

      if (error) {
        // Retry strictly on genuine unique constraint conflict for sessions_code_hash_uidx.
        const errCode = (error as { code?: string }).code;
        const errMessage = `${error.message ?? ''} ${(error as { details?: string }).details ?? ''}`;
        if (errCode === '23505' && errMessage.includes('sessions_code_hash_uidx')) {
          throw new CodeHashConflictError();
        }
        throw new Error('Database set collection code RPC failed.');
      }

      if (!Array.isArray(data) || data.length === 0) {
        throw new Error('Database set collection code RPC returned empty.');
      }

      return data[0] as SetCodeResult;
    },

    async finalizeCodeTextSession(
      sessionId: string,
      senderHash: string,
      textBody: string,
      textKind: 'plain' | 'link' | 'code',
      codeHash: string,
      expiresAt: string,
    ): Promise<FinalizeCodeSessionResult> {
      const { data, error } = await client.rpc('finalize_code_text_session', {
        p_session_id: sessionId,
        p_sender_hash: senderHash,
        p_text_body: textBody,
        p_text_kind: textKind,
        p_code_hash: codeHash,
        p_expires_at: expiresAt,
      });

      if (error) {
        const errCode = (error as { code?: string }).code;
        const errMessage = `${error.message ?? ''} ${(error as { details?: string }).details ?? ''}`;
        if (errCode === '23505' && errMessage.includes('sessions_code_hash_uidx')) {
          throw new CodeHashConflictError();
        }
        throw new Error('Database finalize code text RPC failed.');
      }

      if (!Array.isArray(data) || data.length === 0) {
        throw new Error('Database finalize code text RPC returned empty.');
      }

      return data[0] as FinalizeCodeSessionResult;
    },

    async finalizeCodeFileSession(
      sessionId: string,
      senderHash: string,
      fileSize: number,
      mimeType: string,
      codeHash: string,
      expiresAt: string,
    ): Promise<FinalizeCodeSessionResult> {
      const { data, error } = await client.rpc('finalize_code_file_session', {
        p_session_id: sessionId,
        p_sender_hash: senderHash,
        p_file_size: fileSize,
        p_mime_type: mimeType,
        p_code_hash: codeHash,
        p_expires_at: expiresAt,
      });

      if (error) {
        const errCode = (error as { code?: string }).code;
        const errMessage = `${error.message ?? ''} ${(error as { details?: string }).details ?? ''}`;
        if (errCode === '23505' && errMessage.includes('sessions_code_hash_uidx')) {
          throw new CodeHashConflictError();
        }
        throw new Error('Database finalize code file RPC failed.');
      }

      if (!Array.isArray(data) || data.length === 0) {
        throw new Error('Database finalize code file RPC returned empty.');
      }

      return data[0] as FinalizeCodeSessionResult;
    },

    async claimCodeSession(
      codeHash: string,
      claimReceiverHash: string,
      approvalWindowSeconds: number,
    ): Promise<ClaimCodeResult> {
      const { data, error } = await client.rpc('claim_code_session', {
        p_code_hash: codeHash,
        p_claim_receiver_hash: claimReceiverHash,
        p_approval_window_seconds: approvalWindowSeconds,
      });

      if (error || !Array.isArray(data) || data.length === 0) {
        throw new Error('Database claim code RPC failed.');
      }

      return data[0] as ClaimCodeResult;
    },

    async decideCodeClaim(
      sessionId: string,
      senderHash: string,
      decision: 'approve' | 'reject',
    ): Promise<DecideClaimResult> {
      const { data, error } = await client.rpc('decide_code_claim', {
        p_session_id: sessionId,
        p_sender_hash: senderHash,
        p_decision: decision,
      });

      if (error || !Array.isArray(data) || data.length === 0) {
        throw new Error('Database decide claim RPC failed.');
      }

      return data[0] as DecideClaimResult;
    },

    async transitionSession(
      sessionId: string,
      actorRole: SessionRole,
      actorHash: string,
      targetStatus: 'cancelled' | 'done' | 'uploading' | 'ready',
      payload?: TransitionPayload,
    ): Promise<TransitionResult> {
      const { data, error } = await client.rpc('transition_session_state', {
        p_session_id: sessionId,
        p_actor_role: actorRole,
        p_actor_hash: actorHash,
        p_target_status: targetStatus,
        p_file_path: payload?.file_path ?? null,
        p_file_name: payload?.file_name ?? null,
        p_file_size: payload?.file_size ?? null,
        p_mime_type: payload?.mime_type ?? null,
        p_text_body: payload?.text_body ?? null,
        p_text_kind: payload?.text_kind ?? null,
      });

      if (error || !Array.isArray(data) || data.length === 0) {
        throw new Error('Database transition RPC failed.');
      }

      return data[0] as TransitionResult;
    },

    async reserveUploadSlot(
      sessionId: string,
      senderHash: string,
      filePath: string,
      fileName: string,
      fileSize: number,
      mimeType: string,
      globalStorageCapBytes: number,
      maxUploadUrls: number,
    ): Promise<ReserveUploadSlotResult> {
      const { data, error } = await client.rpc('reserve_upload_slot', {
        p_session_id: sessionId,
        p_sender_hash: senderHash,
        p_file_path: filePath,
        p_file_name: fileName,
        p_file_size: fileSize,
        p_mime_type: mimeType,
        p_global_storage_cap_bytes: globalStorageCapBytes,
        p_max_upload_urls: maxUploadUrls,
      });

      if (error || !Array.isArray(data) || data.length === 0) {
        throw new Error('Database reserve upload slot RPC failed.');
      }

      return data[0] as ReserveUploadSlotResult;
    },

    async releaseUploadReservation(
      sessionId: string,
      senderHash: string,
      failedPath: string,
    ): Promise<boolean> {
      const { data, error } = await client.rpc('release_upload_reservation', {
        p_session_id: sessionId,
        p_sender_hash: senderHash,
        p_failed_path: failedPath,
      });
      if (error) {
        throw new Error('Database release upload reservation RPC failed.');
      }
      return Boolean(data);
    },

    async expireSessionIfOverdue(sessionId: string): Promise<SessionRecord | null> {
      const { data, error } = await client
        .from('sessions')
        .update({
          status: 'expired',
          completed_at: new Date().toISOString(),
          join_hash: null,
          code_hash: null,
          claim_receiver_hash: null,
          claim_expires_at: null,
          text_body: null,
          text_kind: null,
        })
        .eq('id', sessionId)
        .in('status', ['waiting', 'joined', 'uploading', 'ready', 'awaiting_approval'])
        .or(
          `expires_at.lte.${new Date().toISOString()},claim_expires_at.lte.${new Date().toISOString()}`,
        )
        .select(SESSION_SELECT_COLUMNS)
        .maybeSingle();

      if (error) {
        throw new Error('Database expiry update failed.');
      }

      return (data as SessionRecord | null) ?? null;
    },

    async markStorageDeleted(sessionId: string): Promise<boolean> {
      const { data, error } = await client.rpc('mark_session_storage_deleted', {
        p_session_id: sessionId,
      });
      if (error) {
        throw new Error('Database mark deleted RPC failed.');
      }
      return Boolean(data);
    },

    async getActiveStorageBytes(): Promise<number> {
      const { data, error } = await client.rpc('get_active_storage_bytes');
      if (error) {
        throw new Error('Database storage cap check failed.');
      }
      return typeof data === 'number' ? data : Number(data ?? 0);
    },

    async countActiveSessions(): Promise<number> {
      const { data, error } = await client.rpc('count_active_sessions');
      if (error) {
        throw new Error('Database active session count failed.');
      }
      return typeof data === 'number' ? data : Number(data ?? 0);
    },

    async checkRateLimit(
      bucketKey: string,
      limit: number,
      windowSeconds: number,
    ): Promise<RateLimitResult> {
      const { data, error } = await client.rpc('check_and_increment_rate_limit', {
        p_bucket_key: bucketKey,
        p_limit: limit,
        p_window_seconds: windowSeconds,
      });
      if (error || !Array.isArray(data) || data.length === 0) {
        throw new Error('Database rate limit RPC failed.');
      }
      return data[0] as RateLimitResult;
    },
  };
}

export function createSupabaseStorageAdapter(
  supabaseUrl: string,
  serverKey: string,
  bucketName: string,
): StorageAdapter {
  const client = createAdminClient(supabaseUrl, serverKey);

  return {
    async createSignedUploadUrl(path: string, _contentType: string): Promise<SignedUploadResult> {
      const { data, error } = await client.storage
        .from(bucketName)
        .createSignedUploadUrl(path, { upsert: false });

      if (error || !data?.signedUrl) {
        throw new Error('Could not create signed upload URL.');
      }

      // Supabase signed upload URLs are short-lived (~2 hours in Storage defaults);
      // late uploads arriving after session expiry/cancel are actively purged.
      return { uploadUrl: data.signedUrl, expiresInSeconds: 120 };
    },

    async createSignedDownloadUrl(
      path: string,
      expiresInSeconds: number,
      downloadFilename: string,
    ): Promise<string> {
      const { data, error } = await client.storage
        .from(bucketName)
        .createSignedUrl(path, expiresInSeconds, { download: downloadFilename });

      if (error || !data?.signedUrl) {
        throw new Error('Could not create signed download URL.');
      }

      return data.signedUrl;
    },

    async getObjectMetadata(path: string): Promise<StorageObjectMetadata | null> {
      const slashIdx = path.lastIndexOf('/');
      const folder = slashIdx >= 0 ? path.slice(0, slashIdx) : '';
      const name = slashIdx >= 0 ? path.slice(slashIdx + 1) : path;

      const { data, error } = await client.storage.from(bucketName).list(folder, {
        search: name,
        limit: 10,
      });

      if (error || !data) {
        throw new Error('Could not inspect storage object.');
      }

      const match = data.find((item) => item.name === name);
      if (!match) {
        return null;
      }

      const meta = match.metadata as Record<string, unknown> | null;
      const rawSize = meta?.['size'];
      const rawMime = meta?.['mimetype'];

      return {
        path,
        size: typeof rawSize === 'number' ? rawSize : Number(rawSize ?? 0),
        mimeType: typeof rawMime === 'string' ? rawMime : null,
      };
    },

    async downloadObjectBytes(path: string): Promise<Uint8Array | null> {
      const { data, error } = await client.storage.from(bucketName).download(path);
      if (error || !data) {
        return null;
      }
      const buffer = await data.arrayBuffer();
      return new Uint8Array(buffer);
    },

    async removeObjects(paths: readonly string[]): Promise<void> {
      if (paths.length === 0) return;
      const { error } = await client.storage.from(bucketName).remove([...paths]);
      if (error) {
        throw new Error('Could not delete storage objects.');
      }
    },

    async listSessionObjects(sessionId: string): Promise<readonly string[]> {
      const pageSize = 100;
      const maxPages = 50;
      const paths: string[] = [];

      for (let page = 0; page < maxPages; page += 1) {
        const offset = page * pageSize;
        const { data, error } = await client.storage.from(bucketName).list(sessionId, {
          limit: pageSize,
          offset,
        });
        if (error || !data) {
          throw new Error('Could not list session storage objects.');
        }
        for (const item of data) {
          if (item.name.length > 0) {
            paths.push(`${sessionId}/${item.name}`);
          }
        }
        if (data.length < pageSize) {
          break;
        }
      }

      return paths;
    },
  };
}
