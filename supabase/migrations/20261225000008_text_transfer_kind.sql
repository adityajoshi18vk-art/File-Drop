-- File Drop: Text transfer kind metadata and immediate text scrubbing on close/expiry.
--
-- Privacy guarantee:
--   Text snippets live only inside PostgreSQL (no Storage object). Whenever a session
--   is marked 'done', 'cancelled', or 'expired', text_body and text_kind are immediately
--   wiped to NULL so text content is never retained after session closure.

ALTER TABLE public.sessions
  ADD COLUMN IF NOT EXISTS text_kind text;

ALTER TABLE public.sessions
  DROP CONSTRAINT IF EXISTS sessions_text_kind_valid;

ALTER TABLE public.sessions
  ADD CONSTRAINT sessions_text_kind_valid
    CHECK (
      text_kind IS NULL
      OR text_kind IN ('plain', 'link', 'code')
    );

-- Ensure text_kind cannot remain populated after storage_deleted_at is set.
ALTER TABLE public.sessions
  DROP CONSTRAINT IF EXISTS sessions_scrubbed_after_storage_delete;

ALTER TABLE public.sessions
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
      )
    );

-- Immediately scrub text_body and text_kind when expiring overdue sessions.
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
      completed_at = now(),
      join_hash = NULL,
      text_body = NULL,
      text_kind = NULL,
      storage_deleted_at = CASE WHEN s.file_path IS NULL THEN now() ELSE s.storage_deleted_at END
  FROM overdue
  WHERE s.id = overdue.id;

  GET DIAGNOSTICS v_expired = ROW_COUNT;
  RETURN v_expired;
END;
$$;

-- Also clear text_kind inside mark_session_storage_deleted.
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
      text_kind = NULL
  WHERE id = p_session_id
    AND status IN ('done', 'expired', 'cancelled');

  GET DIAGNOSTICS v_updated = ROW_COUNT;
  RETURN v_updated = 1;
END;
$$;

REVOKE ALL ON FUNCTION public.expire_overdue_sessions(integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.mark_session_storage_deleted(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.expire_overdue_sessions(integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.mark_session_storage_deleted(uuid) TO service_role;

-- Replace transition_session_state to persist text_kind and immediately scrub
-- text_body/text_kind when closing a session (done/cancelled/expired).
DROP FUNCTION IF EXISTS public.transition_session_state(uuid, text, text, text, text, text, integer, text, text);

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
        completed_at = now(),
        join_hash = NULL,
        text_body = NULL,
        text_kind = NULL,
        storage_deleted_at = CASE WHEN v_session.file_path IS NULL THEN now() ELSE v_session.storage_deleted_at END
    WHERE id = p_session_id;
    RETURN QUERY SELECT false, 'SESSION_EXPIRED'::text, v_session.status, 'expired'::text, v_session.file_path, v_session.expires_at;
    RETURN;
  END IF;

  IF p_target_status = 'cancelled' THEN
    IF p_actor_role = 'sender' AND v_session.status = 'ready' THEN
      RETURN QUERY SELECT false, 'INVALID_TRANSITION'::text, v_session.status, v_session.status, NULL::text, v_session.expires_at;
      RETURN;
    END IF;
    UPDATE public.sessions
    SET status = 'cancelled',
        completed_at = now(),
        join_hash = NULL,
        text_body = NULL,
        text_kind = NULL,
        storage_deleted_at = CASE WHEN v_session.file_path IS NULL THEN now() ELSE v_session.storage_deleted_at END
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
        text_body = NULL,
        text_kind = NULL,
        storage_deleted_at = CASE WHEN v_session.file_path IS NULL THEN now() ELSE v_session.storage_deleted_at END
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
          mime_type = COALESCE(p_mime_type, v_session.mime_type)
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

REVOKE ALL ON FUNCTION public.transition_session_state(uuid, text, text, text, text, text, integer, text, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.transition_session_state(uuid, text, text, text, text, text, integer, text, text, text) TO service_role;
