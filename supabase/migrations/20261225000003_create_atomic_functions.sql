-- File Drop: Atomic database functions for race-safe state transitions,
-- rate limiting, expiry, and cleanup leasing.
--
-- All functions are SECURITY DEFINER with fixed search_path and are executable
-- ONLY by service_role (never PUBLIC, anon, or authenticated).

-- Constant-time equality helper for comparing hex-encoded secret digests.
CREATE OR REPLACE FUNCTION public.constant_time_equal(p_left text, p_right text)
RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
SET search_path = public, pg_temp
AS $$
DECLARE
  v_left bytea;
  v_right bytea;
  v_diff integer := 0;
  v_len integer;
  v_idx integer;
BEGIN
  IF p_left IS NULL OR p_right IS NULL THEN
    RETURN false;
  END IF;

  v_left := convert_to(p_left, 'UTF8');
  v_right := convert_to(p_right, 'UTF8');

  IF octet_length(v_left) <> octet_length(v_right) THEN
    RETURN false;
  END IF;

  v_len := octet_length(v_left);
  FOR v_idx IN 0..(v_len - 1) LOOP
    v_diff := v_diff | (get_byte(v_left, v_idx) # get_byte(v_right, v_idx));
  END LOOP;

  RETURN v_diff = 0;
END;
$$;

-- Atomically joins a waiting session with a QR join token hash.
-- Uses FOR UPDATE row locking so concurrent join attempts serialize cleanly
-- and only the first valid caller succeeds.
CREATE OR REPLACE FUNCTION public.join_session(
  p_session_id uuid,
  p_join_hash text,
  p_sender_hash text
)
RETURNS TABLE (
  ok boolean,
  error_code text,
  match_number smallint,
  expires_at timestamptz
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_session public.sessions%ROWTYPE;
BEGIN
  IF p_session_id IS NULL OR p_join_hash IS NULL OR p_sender_hash IS NULL THEN
    RETURN QUERY SELECT false, 'INVALID_REQUEST'::text, NULL::smallint, NULL::timestamptz;
    RETURN;
  END IF;

  SELECT *
  INTO v_session
  FROM public.sessions AS s
  WHERE s.id = p_session_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN QUERY SELECT false, 'SESSION_NOT_FOUND'::text, NULL::smallint, NULL::timestamptz;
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
      NULL::smallint,
      v_session.expires_at;
    RETURN;
  END IF;

  IF v_session.expires_at <= now() THEN
    UPDATE public.sessions
    SET status = 'expired',
        completed_at = now()
    WHERE id = p_session_id;

    RETURN QUERY SELECT false, 'SESSION_EXPIRED'::text, NULL::smallint, v_session.expires_at;
    RETURN;
  END IF;

  IF v_session.join_hash IS NULL OR NOT public.constant_time_equal(v_session.join_hash, p_join_hash) THEN
    RETURN QUERY SELECT false, 'INVALID_JOIN_TOKEN'::text, NULL::smallint, NULL::timestamptz;
    RETURN;
  END IF;

  IF v_session.status <> 'waiting' THEN
    RETURN QUERY SELECT false, 'SESSION_ALREADY_JOINED'::text, NULL::smallint, v_session.expires_at;
    RETURN;
  END IF;

  UPDATE public.sessions
  SET status = 'joined',
      sender_hash = p_sender_hash
  WHERE id = p_session_id;

  RETURN QUERY SELECT true, NULL::text, v_session.match_number, v_session.expires_at;
END;
$$;

-- Performs an authorized, atomic session state transition.
-- Prevents invalid transitions, unauthorized role actions, and concurrent state races.
CREATE OR REPLACE FUNCTION public.transition_session_state(
  p_session_id uuid,
  p_actor_role text,
  p_actor_hash text,
  p_target_status text,
  p_file_path text DEFAULT NULL,
  p_file_name text DEFAULT NULL,
  p_file_size integer DEFAULT NULL,
  p_mime_type text DEFAULT NULL,
  p_text_body text DEFAULT NULL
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

  SELECT *
  INTO v_session
  FROM public.sessions AS s
  WHERE s.id = p_session_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN QUERY SELECT false, 'SESSION_NOT_FOUND'::text, NULL::text, NULL::text, NULL::text, NULL::timestamptz;
    RETURN;
  END IF;

  IF p_actor_role = 'receiver' THEN
    v_authorized := public.constant_time_equal(v_session.receiver_hash, p_actor_hash);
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

  IF v_session.expires_at <= now() THEN
    UPDATE public.sessions
    SET status = 'expired',
        completed_at = now()
    WHERE id = p_session_id;

    RETURN QUERY SELECT
      false,
      'SESSION_EXPIRED'::text,
      v_session.status,
      'expired'::text,
      v_session.file_path,
      v_session.expires_at;
    RETURN;
  END IF;

  -- Cancel transition allowed from non-terminal states for receiver (any) or sender (before ready).
  IF p_target_status = 'cancelled' THEN
    IF p_actor_role = 'sender' AND v_session.status = 'ready' THEN
      RETURN QUERY SELECT false, 'INVALID_TRANSITION'::text, v_session.status, v_session.status, NULL::text, v_session.expires_at;
      RETURN;
    END IF;

    UPDATE public.sessions
    SET status = 'cancelled',
        completed_at = now()
    WHERE id = p_session_id;

    RETURN QUERY SELECT true, NULL::text, v_session.status, 'cancelled'::text, v_session.file_path, v_session.expires_at;
    RETURN;
  END IF;

  -- Receiver marks ready session as done.
  IF p_target_status = 'done' THEN
    IF p_actor_role <> 'receiver' OR v_session.status <> 'ready' THEN
      RETURN QUERY SELECT false, 'INVALID_TRANSITION'::text, v_session.status, v_session.status, NULL::text, v_session.expires_at;
      RETURN;
    END IF;

    UPDATE public.sessions
    SET status = 'done',
        completed_at = now()
    WHERE id = p_session_id;

    RETURN QUERY SELECT true, NULL::text, v_session.status, 'done'::text, v_session.file_path, v_session.expires_at;
    RETURN;
  END IF;

  -- Sender starts or retries an upload (joined -> uploading, or uploading -> uploading).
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
        text_body = NULL
    WHERE id = p_session_id;

    RETURN QUERY SELECT true, NULL::text, v_session.status, 'uploading'::text, v_session.file_path, v_session.expires_at;
    RETURN;
  END IF;

  -- Sender finishes file upload (uploading -> ready) or submits text snippet (joined -> ready).
  IF p_target_status = 'ready' THEN
    IF p_actor_role <> 'sender' THEN
      RETURN QUERY SELECT false, 'INVALID_TRANSITION'::text, v_session.status, v_session.status, NULL::text, v_session.expires_at;
      RETURN;
    END IF;

    IF v_session.status = 'uploading' AND p_text_body IS NULL THEN
      UPDATE public.sessions
      SET status = 'ready',
          file_size = COALESCE(p_file_size, v_session.file_size),
          mime_type = COALESCE(p_mime_type, v_session.mime_type)
      WHERE id = p_session_id;

      RETURN QUERY SELECT true, NULL::text, v_session.status, 'ready'::text, v_session.file_path, v_session.expires_at;
      RETURN;
    END IF;

    IF v_session.status = 'joined' AND p_text_body IS NOT NULL THEN
      UPDATE public.sessions
      SET status = 'ready',
          text_body = p_text_body,
          file_path = NULL,
          file_name = NULL,
          file_size = NULL,
          mime_type = NULL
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

-- Atomic fixed-window rate limiter using a single INSERT ... ON CONFLICT upsert.
-- Avoids non-atomic read-then-write race conditions and caps counter growth at limit + 1.
CREATE OR REPLACE FUNCTION public.check_and_increment_rate_limit(
  p_bucket_key text,
  p_limit integer,
  p_window_seconds integer
)
RETURNS TABLE (
  allowed boolean,
  current_count integer,
  limit_max integer,
  retry_after_seconds integer
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_now timestamptz := now();
  v_window_start timestamptz;
  v_expires_at timestamptz;
  v_count integer;
BEGIN
  IF p_bucket_key IS NULL OR char_length(p_bucket_key) = 0 OR p_limit <= 0 OR p_window_seconds <= 0 THEN
    RAISE EXCEPTION 'Invalid rate limit arguments';
  END IF;

  v_window_start := to_timestamp(
    floor(extract(epoch FROM v_now) / p_window_seconds) * p_window_seconds
  );
  v_expires_at := v_window_start + make_interval(secs => p_window_seconds);

  INSERT INTO public.rate_limits (bucket_key, window_start, request_count, expires_at)
  VALUES (p_bucket_key, v_window_start, 1, v_expires_at)
  ON CONFLICT (bucket_key, window_start)
  DO UPDATE SET request_count = LEAST(public.rate_limits.request_count + 1, p_limit + 1)
  RETURNING request_count INTO v_count;

  RETURN QUERY SELECT
    (v_count <= p_limit),
    v_count,
    p_limit,
    GREATEST(1, ceil(extract(epoch FROM (v_expires_at - v_now)))::integer);
END;
$$;

-- Deletes expired rate-limit windows in bounded batches.
CREATE OR REPLACE FUNCTION public.purge_expired_rate_limits(p_batch_limit integer DEFAULT 1000)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_deleted integer := 0;
BEGIN
  WITH doomed AS (
    SELECT ctid
    FROM public.rate_limits
    WHERE expires_at <= now()
    LIMIT GREATEST(1, LEAST(p_batch_limit, 10000))
  )
  DELETE FROM public.rate_limits AS rl
  USING doomed
  WHERE rl.ctid = doomed.ctid;

  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  RETURN v_deleted;
END;
$$;

-- Expires overdue active sessions atomically using SKIP LOCKED.
CREATE OR REPLACE FUNCTION public.expire_overdue_sessions(p_batch_limit integer DEFAULT 200)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_expired integer := 0;
BEGIN
  WITH overdue AS (
    SELECT id
    FROM public.sessions
    WHERE status IN ('waiting', 'joined', 'uploading', 'ready')
      AND expires_at <= now()
    ORDER BY expires_at ASC
    LIMIT GREATEST(1, LEAST(p_batch_limit, 1000))
    FOR UPDATE SKIP LOCKED
  )
  UPDATE public.sessions AS s
  SET status = 'expired',
      completed_at = now()
  FROM overdue
  WHERE s.id = overdue.id;

  GET DIAGNOSTICS v_expired = ROW_COUNT;
  RETURN v_expired;
END;
$$;

-- Safely claims closed sessions that still have Storage objects awaiting deletion.
-- FOR UPDATE SKIP LOCKED + lease timestamp guarantees concurrent cleanup workers
-- do not double-process the same session.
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
      AND s.file_path IS NOT NULL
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

-- Marks a closed session's Storage object as deleted and scrubs file metadata/snippet.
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
      text_body = NULL
  WHERE id = p_session_id
    AND status IN ('done', 'expired', 'cancelled');

  GET DIAGNOSTICS v_updated = ROW_COUNT;
  RETURN v_updated = 1;
END;
$$;

-- Returns total bytes currently tracked across active or not-yet-deleted Storage objects.
CREATE OR REPLACE FUNCTION public.get_active_storage_bytes()
RETURNS bigint
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT COALESCE(SUM(file_size), 0)::bigint
  FROM public.sessions
  WHERE file_path IS NOT NULL
    AND storage_deleted_at IS NULL;
$$;

-- Restrict function execution strictly to service_role.
REVOKE ALL ON FUNCTION public.set_sessions_updated_at() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.constant_time_equal(text, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.join_session(uuid, text, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.transition_session_state(uuid, text, text, text, text, text, integer, text, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.check_and_increment_rate_limit(text, integer, integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.purge_expired_rate_limits(integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.expire_overdue_sessions(integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.claim_sessions_for_cleanup(integer, integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.mark_session_storage_deleted(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.get_active_storage_bytes() FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.set_sessions_updated_at() TO service_role;
GRANT EXECUTE ON FUNCTION public.constant_time_equal(text, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.join_session(uuid, text, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.transition_session_state(uuid, text, text, text, text, text, integer, text, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.check_and_increment_rate_limit(text, integer, integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.purge_expired_rate_limits(integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.expire_overdue_sessions(integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.claim_sessions_for_cleanup(integer, integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.mark_session_storage_deleted(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.get_active_storage_bytes() TO service_role;
