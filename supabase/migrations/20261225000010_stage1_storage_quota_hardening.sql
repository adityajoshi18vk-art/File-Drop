-- File Drop: Stage 1 security hardening — atomic storage quota reservation,
-- per-session upload URL cap, issued path tracking, and awaiting_approval count.
--
-- Fixes:
--   F-01: Storage quota bypass (unbound signed upload URLs, race-prone cap check,
--         and untracked object keys on upload retries).
--   F-08: Include 'awaiting_approval' in count_active_sessions().
--
-- All functions are SECURITY DEFINER with fixed search_path and service_role-only EXECUTE.

-- ---------------------------------------------------------------------------
-- 1. Schema additions on public.sessions
-- ---------------------------------------------------------------------------
ALTER TABLE public.sessions
  ADD COLUMN IF NOT EXISTS upload_url_count smallint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS reserved_bytes bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS issued_upload_paths text[] NOT NULL DEFAULT '{}'::text[];

ALTER TABLE public.sessions
  DROP CONSTRAINT IF EXISTS sessions_upload_url_count_range,
  DROP CONSTRAINT IF EXISTS sessions_reserved_bytes_non_negative,
  DROP CONSTRAINT IF EXISTS sessions_issued_upload_paths_cap,
  DROP CONSTRAINT IF EXISTS sessions_scrubbed_after_storage_delete;

ALTER TABLE public.sessions
  ADD CONSTRAINT sessions_upload_url_count_range
    CHECK (upload_url_count BETWEEN 0 AND 3),
  ADD CONSTRAINT sessions_reserved_bytes_non_negative
    CHECK (reserved_bytes >= 0),
  ADD CONSTRAINT sessions_issued_upload_paths_cap
    CHECK (cardinality(issued_upload_paths) <= 3),
  ADD CONSTRAINT sessions_scrubbed_after_storage_delete
    CHECK (
      storage_deleted_at IS NULL
      OR (
        file_path IS NULL
        AND file_name IS NULL
        AND file_size IS NULL
        AND mime_type IS NULL
        AND text_body IS NULL
        AND text_kind IS NULL
        AND code_hash IS NULL
        AND claim_receiver_hash IS NULL
        AND claim_expires_at IS NULL
        AND reserved_bytes = 0
        AND cardinality(issued_upload_paths) = 0
      )
    );

-- ---------------------------------------------------------------------------
-- 2. Atomic active storage usage helper (includes worst-case reserved bytes)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.get_active_storage_bytes()
RETURNS bigint
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT COALESCE(SUM(GREATEST(COALESCE(file_size, 0)::bigint, reserved_bytes)), 0)::bigint
  FROM public.sessions
  WHERE (file_path IS NOT NULL OR reserved_bytes > 0)
    AND storage_deleted_at IS NULL;
$$;

-- ---------------------------------------------------------------------------
-- 3. Atomic RPC: reserve a signed upload URL slot under a global cap lock
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.reserve_upload_slot(
  p_session_id uuid,
  p_sender_hash text,
  p_file_path text,
  p_file_name text,
  p_file_size integer,
  p_mime_type text,
  p_global_storage_cap_bytes bigint,
  p_max_upload_urls integer DEFAULT 3
)
RETURNS TABLE (
  ok boolean,
  error_code text,
  previous_file_path text,
  issued_upload_paths text[],
  expires_at timestamptz,
  upload_url_count smallint,
  reserved_bytes bigint
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_session public.sessions%ROWTYPE;
  v_max_urls integer := GREATEST(1, LEAST(COALESCE(p_max_upload_urls, 3), 3));
  v_reserve_per_url constant bigint := 26214400; -- Worst-case 25 MiB bucket limit per issued URL
  v_current_total bigint := 0;
  v_new_reserved bigint := 0;
  v_new_paths text[];
BEGIN
  IF p_session_id IS NULL OR p_sender_hash IS NULL OR p_file_path IS NULL THEN
    RETURN QUERY SELECT false, 'INVALID_REQUEST'::text, NULL::text, '{}'::text[], NULL::timestamptz, 0::smallint, 0::bigint;
    RETURN;
  END IF;

  -- Serialize global storage quota reservations across concurrent requests.
  PERFORM pg_advisory_xact_lock(hashtext('file_drop_storage_cap'));

  SELECT *
  INTO v_session
  FROM public.sessions AS s
  WHERE s.id = p_session_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN QUERY SELECT false, 'SESSION_NOT_FOUND'::text, NULL::text, '{}'::text[], NULL::timestamptz, 0::smallint, 0::bigint;
    RETURN;
  END IF;

  IF v_session.sender_hash IS NULL
     OR NOT public.constant_time_equal(v_session.sender_hash, p_sender_hash) THEN
    RETURN QUERY SELECT false, 'FORBIDDEN'::text, NULL::text, '{}'::text[], v_session.expires_at, v_session.upload_url_count, v_session.reserved_bytes;
    RETURN;
  END IF;

  IF v_session.status IN ('done', 'expired', 'cancelled') THEN
    RETURN QUERY SELECT
      false,
      CASE v_session.status
        WHEN 'expired' THEN 'SESSION_EXPIRED'
        WHEN 'cancelled' THEN 'SESSION_CANCELLED'
        ELSE 'SESSION_CLOSED'
      END::text,
      NULL::text,
      v_session.issued_upload_paths,
      v_session.expires_at,
      v_session.upload_url_count,
      v_session.reserved_bytes;
    RETURN;
  END IF;

  IF v_session.expires_at <= now() THEN
    UPDATE public.sessions
    SET status = 'expired',
        completed_at = now(),
        join_hash = NULL,
        code_hash = NULL,
        claim_receiver_hash = NULL,
        claim_expires_at = NULL,
        text_body = NULL,
        text_kind = NULL,
        storage_deleted_at = CASE
          WHEN v_session.file_path IS NULL AND cardinality(v_session.issued_upload_paths) = 0 THEN now()
          ELSE v_session.storage_deleted_at
        END,
        reserved_bytes = CASE
          WHEN v_session.file_path IS NULL AND cardinality(v_session.issued_upload_paths) = 0 THEN 0
          ELSE v_session.reserved_bytes
        END
    WHERE id = p_session_id;

    RETURN QUERY SELECT
      false,
      'SESSION_EXPIRED'::text,
      v_session.file_path,
      v_session.issued_upload_paths,
      v_session.expires_at,
      v_session.upload_url_count,
      v_session.reserved_bytes;
    RETURN;
  END IF;

  IF v_session.status NOT IN ('joined', 'uploading') THEN
    RETURN QUERY SELECT
      false,
      'INVALID_TRANSITION'::text,
      NULL::text,
      v_session.issued_upload_paths,
      v_session.expires_at,
      v_session.upload_url_count,
      v_session.reserved_bytes;
    RETURN;
  END IF;

  IF v_session.upload_url_count >= v_max_urls THEN
    RETURN QUERY SELECT
      false,
      'UPLOAD_RETRY_LIMIT_REACHED'::text,
      v_session.file_path,
      v_session.issued_upload_paths,
      v_session.expires_at,
      v_session.upload_url_count,
      v_session.reserved_bytes;
    RETURN;
  END IF;

  SELECT COALESCE(SUM(GREATEST(COALESCE(s.file_size, 0)::bigint, s.reserved_bytes)), 0)::bigint
  INTO v_current_total
  FROM public.sessions AS s
  WHERE (s.file_path IS NOT NULL OR s.reserved_bytes > 0)
    AND s.storage_deleted_at IS NULL;

  -- Reserve worst-case 25 MiB for every unverified signed upload URL issued.
  v_new_reserved := v_session.reserved_bytes + v_reserve_per_url;
  IF (v_current_total + v_reserve_per_url) > GREATEST(0, p_global_storage_cap_bytes) THEN
    RETURN QUERY SELECT
      false,
      'STORAGE_CAP_REACHED'::text,
      v_session.file_path,
      v_session.issued_upload_paths,
      v_session.expires_at,
      v_session.upload_url_count,
      v_session.reserved_bytes;
    RETURN;
  END IF;

  v_new_paths := array_append(v_session.issued_upload_paths, p_file_path);

  UPDATE public.sessions
  SET status = 'uploading',
      upload_started_at = COALESCE(v_session.upload_started_at, now()),
      file_path = p_file_path,
      file_name = p_file_name,
      file_size = p_file_size,
      mime_type = p_mime_type,
      text_body = NULL,
      text_kind = NULL,
      upload_url_count = v_session.upload_url_count + 1,
      reserved_bytes = v_new_reserved,
      issued_upload_paths = v_new_paths
  WHERE id = p_session_id;

  RETURN QUERY SELECT
    true,
    NULL::text,
    v_session.file_path,
    v_new_paths,
    v_session.expires_at,
    (v_session.upload_url_count + 1)::smallint,
    v_new_reserved;
END;
$$;

-- ---------------------------------------------------------------------------
-- 4. Safe reservation release when signed URL creation fails before returning
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.release_upload_reservation(
  p_session_id uuid,
  p_sender_hash text,
  p_failed_path text
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_session public.sessions%ROWTYPE;
  v_reserve_per_url constant bigint := 26214400;
  v_remaining_paths text[];
  v_updated integer := 0;
BEGIN
  IF p_session_id IS NULL OR p_sender_hash IS NULL OR p_failed_path IS NULL THEN
    RETURN false;
  END IF;

  SELECT *
  INTO v_session
  FROM public.sessions AS s
  WHERE s.id = p_session_id
  FOR UPDATE;

  IF NOT FOUND
     OR v_session.sender_hash IS NULL
     OR NOT public.constant_time_equal(v_session.sender_hash, p_sender_hash) THEN
    RETURN false;
  END IF;

  IF NOT (p_failed_path = ANY(v_session.issued_upload_paths)) THEN
    RETURN false;
  END IF;

  v_remaining_paths := array_remove(v_session.issued_upload_paths, p_failed_path);

  UPDATE public.sessions
  SET reserved_bytes = GREATEST(0, v_session.reserved_bytes - v_reserve_per_url),
      issued_upload_paths = v_remaining_paths,
      upload_url_count = GREATEST(0, v_session.upload_url_count - 1)::smallint
  WHERE id = p_session_id;

  GET DIAGNOSTICS v_updated = ROW_COUNT;
  RETURN v_updated = 1;
END;
$$;

-- ---------------------------------------------------------------------------
-- 5. Update transition_session_state to release reserved_bytes on uploading -> ready
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.transition_session_state(
  p_session_id uuid,
  p_actor_role text,
  p_actor_hash text,
  p_target_status text,
  p_file_path text DEFAULT NULL,
  p_file_name text DEFAULT NULL,
  p_file_size integer DEFAULT NULL,
  p_mime_type text DEFAULT NULL,
  p_text_body text DEFAULT NULL,
  p_text_kind text DEFAULT NULL
)
RETURNS TABLE (
  ok boolean,
  error_code text,
  previous_status text,
  new_status text,
  previous_file_path text,
  expires_at timestamptz
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_session public.sessions%ROWTYPE;
  v_authorized boolean := false;
BEGIN
  IF p_actor_role NOT IN ('receiver', 'sender') OR p_actor_hash IS NULL THEN
    RETURN QUERY SELECT false, 'FORBIDDEN'::text, NULL::text, NULL::text, NULL::text, NULL::timestamptz;
    RETURN;
  END IF;

  SELECT * INTO v_session FROM public.sessions AS s WHERE s.id = p_session_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT false, 'SESSION_NOT_FOUND'::text, NULL::text, NULL::text, NULL::text, NULL::timestamptz;
    RETURN;
  END IF;

  IF p_actor_role = 'receiver' THEN
    v_authorized := v_session.receiver_hash IS NOT NULL
      AND public.constant_time_equal(v_session.receiver_hash, p_actor_hash);
  ELSE
    v_authorized := v_session.sender_hash IS NOT NULL
      AND public.constant_time_equal(v_session.sender_hash, p_actor_hash);
  END IF;

  IF NOT v_authorized THEN
    RETURN QUERY SELECT false, 'FORBIDDEN'::text, v_session.status, v_session.status, NULL::text, v_session.expires_at;
    RETURN;
  END IF;

  IF v_session.status IN ('done', 'expired', 'cancelled') THEN
    RETURN QUERY SELECT
      false,
      CASE v_session.status
        WHEN 'expired' THEN 'SESSION_EXPIRED'
        WHEN 'cancelled' THEN 'SESSION_CANCELLED'
        ELSE 'SESSION_CLOSED'
      END::text,
      v_session.status,
      v_session.status,
      NULL::text,
      v_session.expires_at;
    RETURN;
  END IF;

  IF v_session.expires_at <= now()
     OR (v_session.status = 'awaiting_approval' AND v_session.claim_expires_at <= now()) THEN
    UPDATE public.sessions
    SET status = 'expired',
        completed_at = now(),
        join_hash = NULL,
        code_hash = NULL,
        claim_receiver_hash = NULL,
        claim_expires_at = NULL,
        text_body = NULL,
        text_kind = NULL,
        storage_deleted_at = CASE
          WHEN v_session.file_path IS NULL AND cardinality(v_session.issued_upload_paths) = 0 THEN now()
          ELSE v_session.storage_deleted_at
        END,
        reserved_bytes = CASE
          WHEN v_session.file_path IS NULL AND cardinality(v_session.issued_upload_paths) = 0 THEN 0
          ELSE v_session.reserved_bytes
        END
    WHERE id = p_session_id;
    RETURN QUERY SELECT false, 'SESSION_EXPIRED'::text, v_session.status, 'expired'::text, v_session.file_path, v_session.expires_at;
    RETURN;
  END IF;

  IF p_target_status = 'cancelled' THEN
    IF p_actor_role = 'sender' AND v_session.flow_type = 'qr' AND v_session.status = 'ready' THEN
      RETURN QUERY SELECT false, 'INVALID_TRANSITION'::text, v_session.status, v_session.status, NULL::text, v_session.expires_at;
      RETURN;
    END IF;
    UPDATE public.sessions
    SET status = 'cancelled',
        completed_at = now(),
        join_hash = NULL,
        code_hash = NULL,
        claim_receiver_hash = NULL,
        claim_expires_at = NULL,
        text_body = NULL,
        text_kind = NULL,
        storage_deleted_at = CASE
          WHEN v_session.file_path IS NULL AND cardinality(v_session.issued_upload_paths) = 0 THEN now()
          ELSE v_session.storage_deleted_at
        END,
        reserved_bytes = CASE
          WHEN v_session.file_path IS NULL AND cardinality(v_session.issued_upload_paths) = 0 THEN 0
          ELSE v_session.reserved_bytes
        END
    WHERE id = p_session_id;
    RETURN QUERY SELECT true, NULL::text, v_session.status, 'cancelled'::text, v_session.file_path, v_session.expires_at;
    RETURN;
  END IF;

  IF p_target_status = 'done' THEN
    IF p_actor_role <> 'receiver' OR v_session.status <> 'ready' THEN
      RETURN QUERY SELECT false, 'INVALID_TRANSITION'::text, v_session.status, v_session.status, NULL::text, v_session.expires_at;
      RETURN;
    END IF;
    UPDATE public.sessions
    SET status = 'done',
        completed_at = now(),
        join_hash = NULL,
        code_hash = NULL,
        claim_receiver_hash = NULL,
        claim_expires_at = NULL,
        text_body = NULL,
        text_kind = NULL,
        storage_deleted_at = CASE
          WHEN v_session.file_path IS NULL AND cardinality(v_session.issued_upload_paths) = 0 THEN now()
          ELSE v_session.storage_deleted_at
        END,
        reserved_bytes = CASE
          WHEN v_session.file_path IS NULL AND cardinality(v_session.issued_upload_paths) = 0 THEN 0
          ELSE v_session.reserved_bytes
        END
    WHERE id = p_session_id;
    RETURN QUERY SELECT true, NULL::text, v_session.status, 'done'::text, v_session.file_path, v_session.expires_at;
    RETURN;
  END IF;

  IF p_target_status = 'uploading' THEN
    IF p_actor_role <> 'sender' OR v_session.status NOT IN ('joined', 'uploading') THEN
      RETURN QUERY SELECT false, 'INVALID_TRANSITION'::text, v_session.status, v_session.status, NULL::text, v_session.expires_at;
      RETURN;
    END IF;
    UPDATE public.sessions
    SET status = 'uploading',
        upload_started_at = COALESCE(v_session.upload_started_at, now()),
        file_path = p_file_path,
        file_name = p_file_name,
        file_size = p_file_size,
        mime_type = p_mime_type,
        text_body = NULL,
        text_kind = NULL
    WHERE id = p_session_id;
    RETURN QUERY SELECT true, NULL::text, v_session.status, 'uploading'::text, v_session.file_path, v_session.expires_at;
    RETURN;
  END IF;

  IF p_target_status = 'ready' THEN
    IF p_actor_role <> 'sender' THEN
      RETURN QUERY SELECT false, 'INVALID_TRANSITION'::text, v_session.status, v_session.status, NULL::text, v_session.expires_at;
      RETURN;
    END IF;
    IF v_session.status = 'uploading' AND p_text_body IS NULL THEN
      UPDATE public.sessions
      SET status = 'ready',
          file_size = COALESCE(p_file_size, v_session.file_size),
          mime_type = COALESCE(p_mime_type, v_session.mime_type),
          reserved_bytes = 0
      WHERE id = p_session_id;
      RETURN QUERY SELECT true, NULL::text, v_session.status, 'ready'::text, v_session.file_path, v_session.expires_at;
      RETURN;
    END IF;
    IF v_session.status = 'joined' AND p_text_body IS NOT NULL THEN
      UPDATE public.sessions
      SET status = 'ready',
          text_body = p_text_body,
          text_kind = COALESCE(p_text_kind, 'plain'),
          file_path = NULL,
          file_name = NULL,
          file_size = NULL,
          mime_type = NULL,
          reserved_bytes = 0
      WHERE id = p_session_id;
      RETURN QUERY SELECT true, NULL::text, v_session.status, 'ready'::text, NULL::text, v_session.expires_at;
      RETURN;
    END IF;
    RETURN QUERY SELECT false, 'INVALID_TRANSITION'::text, v_session.status, v_session.status, NULL::text, v_session.expires_at;
    RETURN;
  END IF;

  RETURN QUERY SELECT false, 'INVALID_TRANSITION'::text, v_session.status, v_session.status, NULL::text, v_session.expires_at;
END;
$$;

-- ---------------------------------------------------------------------------
-- 6. Cleanup & scrubbing updates for reserved_bytes and issued_upload_paths
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.mark_session_storage_deleted(p_session_id uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_updated integer := 0;
BEGIN
  UPDATE public.sessions
  SET storage_deleted_at = now(),
      cleanup_claimed_at = NULL,
      file_path = NULL,
      file_name = NULL,
      file_size = NULL,
      mime_type = NULL,
      text_body = NULL,
      text_kind = NULL,
      code_hash = NULL,
      claim_receiver_hash = NULL,
      claim_expires_at = NULL,
      reserved_bytes = 0,
      issued_upload_paths = '{}'::text[]
  WHERE id = p_session_id
    AND status IN ('done', 'expired', 'cancelled');

  GET DIAGNOSTICS v_updated = ROW_COUNT;
  RETURN v_updated = 1;
END;
$$;

CREATE OR REPLACE FUNCTION public.claim_sessions_for_cleanup(
  p_batch_limit integer DEFAULT 100,
  p_lease_seconds integer DEFAULT 120
)
RETURNS TABLE (
  id uuid,
  file_path text,
  status text
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  RETURN QUERY
  WITH claimable AS (
    SELECT s.id
    FROM public.sessions AS s
    WHERE s.status IN ('done', 'expired', 'cancelled')
      AND (s.file_path IS NOT NULL OR cardinality(s.issued_upload_paths) > 0)
      AND s.storage_deleted_at IS NULL
      AND (
        s.cleanup_claimed_at IS NULL
        OR s.cleanup_claimed_at <= now() - make_interval(secs => GREATEST(30, p_lease_seconds))
      )
    ORDER BY s.completed_at ASC
    LIMIT GREATEST(1, LEAST(p_batch_limit, 500))
    FOR UPDATE SKIP LOCKED
  )
  UPDATE public.sessions AS target
  SET cleanup_claimed_at = now()
  FROM claimable
  WHERE target.id = claimable.id
  RETURNING target.id, target.file_path, target.status;
END;
$$;

CREATE OR REPLACE FUNCTION public.get_session_issued_upload_paths(p_session_id uuid)
RETURNS text[]
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT COALESCE(issued_upload_paths, '{}'::text[])
  FROM public.sessions
  WHERE id = p_session_id;
$$;

-- ---------------------------------------------------------------------------
-- 7. F-08: Include 'awaiting_approval' in count_active_sessions()
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.count_active_sessions()
RETURNS integer
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT count(*)::integer
  FROM public.sessions
  WHERE (
    status IN ('waiting', 'joined', 'uploading', 'ready')
    AND expires_at > now()
  ) OR (
    status = 'awaiting_approval'
    AND expires_at > now()
    AND claim_expires_at > now()
  );
$$;

-- Lock down all new/updated RPCs strictly to service_role.
REVOKE ALL ON FUNCTION public.get_active_storage_bytes() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.reserve_upload_slot(uuid, text, text, text, integer, text, bigint, integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.release_upload_reservation(uuid, text, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.transition_session_state(uuid, text, text, text, text, text, integer, text, text, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.mark_session_storage_deleted(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.claim_sessions_for_cleanup(integer, integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.get_session_issued_upload_paths(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.count_active_sessions() FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.get_active_storage_bytes() TO service_role;
GRANT EXECUTE ON FUNCTION public.reserve_upload_slot(uuid, text, text, text, integer, text, bigint, integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.release_upload_reservation(uuid, text, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.transition_session_state(uuid, text, text, text, text, text, integer, text, text, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.mark_session_storage_deleted(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.claim_sessions_for_cleanup(integer, integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.get_session_issued_upload_paths(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.count_active_sessions() TO service_role;
