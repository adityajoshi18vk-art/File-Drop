-- File Drop: Fix 6-digit code collection flow ready transition atomically.
--
-- Root cause (discovered during Phase 7 live production testing):
--   Migration 20261225000009_code_collection_flow.sql strictly requires that a
--   flow_type = 'code' row in status = 'ready' has either:
--     (code_hash IS NOT NULL AND receiver_hash IS NULL AND code_issued_at IS NOT NULL)
--     OR (code_hash IS NULL AND receiver_hash IS NOT NULL).
--   Previously, the Edge Function transitioned to 'ready' first and called
--   set_session_collection_code() in a second RPC, causing PostgreSQL to reject
--   the intermediate 'ready' row with SQLSTATE 23514 (sessions_state_requirements).
--
-- Fix (WITHOUT weakening sessions_state_requirements):
--   Add two atomic, transactional SECURITY DEFINER RPCs that establish status = 'ready',
--   payload metadata, code_hash, code_issued_at, and expires_at in a single UPDATE:
--     1. public.finalize_code_text_session(...)
--     2. public.finalize_code_file_session(...)
--   On a sessions_code_hash_uidx unique conflict (SQLSTATE 23505), PostgreSQL rolls
--   back the statement cleanly so the session stays in 'joined' or 'uploading' with
--   zero partial state, allowing the Edge Function to retry with a new CSPRNG code.
--
-- Also preserves strict HMAC protection, constant-time sender verification,
-- expiry bounds (25 minutes max from creation), and service_role-only EXECUTE.

-- ---------------------------------------------------------------------------
-- 1. Atomic RPC: finalize code-flow text session (joined -> ready + code_hash)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.finalize_code_text_session(
  p_session_id uuid,
  p_sender_hash text,
  p_text_body text,
  p_text_kind text,
  p_code_hash text,
  p_expires_at timestamptz
)
RETURNS TABLE (
  ok boolean,
  error_code text,
  expires_at timestamptz
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_session public.sessions%ROWTYPE;
  v_final_expires timestamptz;
BEGIN
  IF p_session_id IS NULL
     OR p_sender_hash IS NULL
     OR p_text_body IS NULL
     OR p_code_hash IS NULL
     OR p_expires_at IS NULL THEN
    RETURN QUERY SELECT false, 'INVALID_REQUEST'::text, NULL::timestamptz;
    RETURN;
  END IF;

  SELECT * INTO v_session
  FROM public.sessions AS s
  WHERE s.id = p_session_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN QUERY SELECT false, 'SESSION_NOT_FOUND'::text, NULL::timestamptz;
    RETURN;
  END IF;

  IF v_session.flow_type <> 'code'
     OR v_session.sender_hash IS NULL
     OR NOT public.constant_time_equal(v_session.sender_hash, p_sender_hash) THEN
    RETURN QUERY SELECT false, 'FORBIDDEN'::text, v_session.expires_at;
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
      v_session.expires_at;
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
    RETURN QUERY SELECT false, 'SESSION_EXPIRED'::text, v_session.expires_at;
    RETURN;
  END IF;

  IF v_session.status <> 'joined'
     OR v_session.code_hash IS NOT NULL
     OR v_session.receiver_hash IS NOT NULL THEN
    RETURN QUERY SELECT false, 'INVALID_TRANSITION'::text, v_session.expires_at;
    RETURN;
  END IF;

  v_final_expires := LEAST(p_expires_at, v_session.created_at + interval '25 minutes');

  -- Single atomic UPDATE: satisfies sessions_state_requirements without weakening it.
  -- Raises SQLSTATE 23505 on sessions_code_hash_uidx collision so caller can retry cleanly.
  UPDATE public.sessions
  SET status = 'ready',
      text_body = p_text_body,
      text_kind = COALESCE(p_text_kind, 'plain'),
      file_path = NULL,
      file_name = NULL,
      file_size = NULL,
      mime_type = NULL,
      reserved_bytes = 0,
      code_hash = p_code_hash,
      code_issued_at = now(),
      expires_at = v_final_expires
  WHERE id = p_session_id;

  RETURN QUERY SELECT true, NULL::text, v_final_expires;
END;
$$;

-- ---------------------------------------------------------------------------
-- 2. Atomic RPC: finalize code-flow file session (uploading -> ready + code_hash)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.finalize_code_file_session(
  p_session_id uuid,
  p_sender_hash text,
  p_file_size integer,
  p_mime_type text,
  p_code_hash text,
  p_expires_at timestamptz
)
RETURNS TABLE (
  ok boolean,
  error_code text,
  previous_file_path text,
  expires_at timestamptz
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_session public.sessions%ROWTYPE;
  v_final_expires timestamptz;
BEGIN
  IF p_session_id IS NULL
     OR p_sender_hash IS NULL
     OR p_code_hash IS NULL
     OR p_expires_at IS NULL THEN
    RETURN QUERY SELECT false, 'INVALID_REQUEST'::text, NULL::text, NULL::timestamptz;
    RETURN;
  END IF;

  SELECT * INTO v_session
  FROM public.sessions AS s
  WHERE s.id = p_session_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN QUERY SELECT false, 'SESSION_NOT_FOUND'::text, NULL::text, NULL::timestamptz;
    RETURN;
  END IF;

  IF v_session.flow_type <> 'code'
     OR v_session.sender_hash IS NULL
     OR NOT public.constant_time_equal(v_session.sender_hash, p_sender_hash) THEN
    RETURN QUERY SELECT false, 'FORBIDDEN'::text, NULL::text, v_session.expires_at;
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
      v_session.file_path,
      v_session.expires_at;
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
    RETURN QUERY SELECT false, 'SESSION_EXPIRED'::text, v_session.file_path, v_session.expires_at;
    RETURN;
  END IF;

  IF v_session.status <> 'uploading'
     OR v_session.file_path IS NULL
     OR v_session.code_hash IS NOT NULL
     OR v_session.receiver_hash IS NOT NULL THEN
    RETURN QUERY SELECT false, 'INVALID_TRANSITION'::text, v_session.file_path, v_session.expires_at;
    RETURN;
  END IF;

  v_final_expires := LEAST(p_expires_at, v_session.created_at + interval '25 minutes');

  -- Single atomic UPDATE: satisfies sessions_state_requirements without weakening it.
  -- Raises SQLSTATE 23505 on sessions_code_hash_uidx collision so caller can retry cleanly.
  UPDATE public.sessions
  SET status = 'ready',
      file_size = COALESCE(p_file_size, v_session.file_size),
      mime_type = COALESCE(p_mime_type, v_session.mime_type),
      reserved_bytes = 0,
      code_hash = p_code_hash,
      code_issued_at = now(),
      expires_at = v_final_expires
  WHERE id = p_session_id;

  RETURN QUERY SELECT true, NULL::text, v_session.file_path, v_final_expires;
END;
$$;

-- Restrict execution strictly to service_role.
REVOKE ALL ON FUNCTION public.finalize_code_text_session(uuid, text, text, text, text, timestamptz) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.finalize_code_file_session(uuid, text, integer, text, text, timestamptz) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.finalize_code_text_session(uuid, text, text, text, text, timestamptz) TO service_role;
GRANT EXECUTE ON FUNCTION public.finalize_code_file_session(uuid, text, integer, text, text, timestamptz) TO service_role;
