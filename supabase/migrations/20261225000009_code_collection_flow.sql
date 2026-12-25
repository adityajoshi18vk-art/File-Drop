-- File Drop: Upload First, Collect Later (6-digit code + explicit phone approval).
--
-- Leaves existing migrations 001-008 intact and keeps all QR-flow invariants strict.
-- All new functions are SECURITY DEFINER with fixed search_path and service_role-only EXECUTE.

-- ---------------------------------------------------------------------------
-- 1. Schema additions on public.sessions
-- ---------------------------------------------------------------------------
ALTER TABLE public.sessions
  ADD COLUMN IF NOT EXISTS flow_type text NOT NULL DEFAULT 'qr',
  ADD COLUMN IF NOT EXISTS claim_receiver_hash text,
  ADD COLUMN IF NOT EXISTS claim_expires_at timestamptz,
  ADD COLUMN IF NOT EXISTS code_issued_at timestamptz,
  ADD COLUMN IF NOT EXISTS claim_attempts smallint NOT NULL DEFAULT 0;

-- Code-first sessions have no receiver PC until the phone explicitly approves a claim.
ALTER TABLE public.sessions
  ALTER COLUMN receiver_hash DROP NOT NULL;

-- Replace constraints cleanly to enforce strict separation between 'qr' and 'code' flows.
ALTER TABLE public.sessions
  DROP CONSTRAINT IF EXISTS sessions_flow_type_valid,
  DROP CONSTRAINT IF EXISTS sessions_claim_receiver_hash_hex,
  DROP CONSTRAINT IF EXISTS sessions_claim_attempts_range,
  DROP CONSTRAINT IF EXISTS sessions_status_valid,
  DROP CONSTRAINT IF EXISTS sessions_expiry_bounds,
  DROP CONSTRAINT IF EXISTS sessions_state_requirements,
  DROP CONSTRAINT IF EXISTS sessions_scrubbed_after_storage_delete;

ALTER TABLE public.sessions
  ADD CONSTRAINT sessions_flow_type_valid
    CHECK (flow_type IN ('qr', 'code')),
  ADD CONSTRAINT sessions_claim_receiver_hash_hex
    CHECK (claim_receiver_hash IS NULL OR claim_receiver_hash ~ '^[0-9a-f]{64}$'),
  ADD CONSTRAINT sessions_claim_attempts_range
    CHECK (claim_attempts BETWEEN 0 AND 1),
  ADD CONSTRAINT sessions_status_valid
    CHECK (
      status IN (
        'waiting',
        'joined',
        'uploading',
        'ready',
        'awaiting_approval',
        'done',
        'expired',
        'cancelled'
      )
    ),
  -- QR sessions remain strictly capped at 15 minutes from creation.
  -- Code sessions allow up to 25 minutes from creation so a code issued after an upload
  -- still receives a full 10-minute collection window.
  ADD CONSTRAINT sessions_expiry_bounds
    CHECK (
      expires_at > created_at
      AND (
        (flow_type = 'qr' AND expires_at <= created_at + interval '15 minutes')
        OR (flow_type = 'code' AND expires_at <= created_at + interval '25 minutes')
      )
    ),
  ADD CONSTRAINT sessions_state_requirements
    CHECK (
      CASE status
        WHEN 'waiting' THEN
          flow_type = 'qr'
          AND receiver_hash IS NOT NULL
          AND sender_hash IS NULL
          AND code_hash IS NULL
          AND claim_receiver_hash IS NULL
          AND claim_expires_at IS NULL
          AND upload_started_at IS NULL
          AND completed_at IS NULL
          AND file_path IS NULL
          AND text_body IS NULL
          AND storage_deleted_at IS NULL
        WHEN 'joined' THEN
          sender_hash IS NOT NULL
          AND (
            (flow_type = 'qr' AND receiver_hash IS NOT NULL)
            OR (flow_type = 'code' AND receiver_hash IS NULL)
          )
          AND code_hash IS NULL
          AND claim_receiver_hash IS NULL
          AND claim_expires_at IS NULL
          AND upload_started_at IS NULL
          AND completed_at IS NULL
          AND file_path IS NULL
          AND text_body IS NULL
          AND storage_deleted_at IS NULL
        WHEN 'uploading' THEN
          sender_hash IS NOT NULL
          AND (
            (flow_type = 'qr' AND receiver_hash IS NOT NULL)
            OR (flow_type = 'code' AND receiver_hash IS NULL)
          )
          AND code_hash IS NULL
          AND claim_receiver_hash IS NULL
          AND claim_expires_at IS NULL
          AND upload_started_at IS NOT NULL
          AND completed_at IS NULL
          AND file_path IS NOT NULL
          AND text_body IS NULL
          AND storage_deleted_at IS NULL
        WHEN 'ready' THEN
          sender_hash IS NOT NULL
          AND completed_at IS NULL
          AND storage_deleted_at IS NULL
          AND claim_receiver_hash IS NULL
          AND claim_expires_at IS NULL
          AND (file_path IS NOT NULL OR text_body IS NOT NULL)
          AND (
            (flow_type = 'qr' AND receiver_hash IS NOT NULL AND code_hash IS NULL)
            OR (
              flow_type = 'code'
              AND (
                (code_hash IS NOT NULL AND receiver_hash IS NULL AND code_issued_at IS NOT NULL)
                OR (code_hash IS NULL AND receiver_hash IS NOT NULL)
              )
            )
          )
        WHEN 'awaiting_approval' THEN
          flow_type = 'code'
          AND sender_hash IS NOT NULL
          AND receiver_hash IS NULL
          AND code_hash IS NULL
          AND claim_receiver_hash IS NOT NULL
          AND claim_expires_at IS NOT NULL
          AND claim_attempts = 1
          AND completed_at IS NULL
          AND storage_deleted_at IS NULL
          AND (file_path IS NOT NULL OR text_body IS NOT NULL)
        WHEN 'done' THEN
          completed_at IS NOT NULL
        WHEN 'expired' THEN
          completed_at IS NOT NULL
        WHEN 'cancelled' THEN
          completed_at IS NOT NULL
        ELSE false
      END
    ),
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
      )
    );

-- Fast lookups for code claim and approval timeout sweeps.
CREATE INDEX IF NOT EXISTS sessions_code_claimable_idx
  ON public.sessions (code_hash)
  WHERE flow_type = 'code' AND status = 'ready' AND code_hash IS NOT NULL;

CREATE INDEX IF NOT EXISTS sessions_approval_timeout_idx
  ON public.sessions (claim_expires_at)
  WHERE flow_type = 'code' AND status = 'awaiting_approval';

-- ---------------------------------------------------------------------------
-- 2. Atomic RPC: issue 6-digit collection code (HMAC hash) after upload
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.set_session_collection_code(
  p_session_id uuid,
  p_sender_hash text,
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
BEGIN
  IF p_session_id IS NULL OR p_sender_hash IS NULL OR p_code_hash IS NULL OR p_expires_at IS NULL THEN
    RETURN QUERY SELECT false, 'INVALID_REQUEST'::text, NULL::timestamptz;
    RETURN;
  END IF;

  SELECT * INTO v_session FROM public.sessions AS s WHERE s.id = p_session_id FOR UPDATE;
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
    RETURN QUERY SELECT false, 'SESSION_CLOSED'::text, v_session.expires_at;
    RETURN;
  END IF;

  IF v_session.expires_at <= now() THEN
    UPDATE public.sessions
    SET status = 'expired',
        completed_at = now(),
        code_hash = NULL,
        claim_receiver_hash = NULL,
        claim_expires_at = NULL,
        text_body = NULL,
        text_kind = NULL,
        storage_deleted_at = CASE WHEN v_session.file_path IS NULL THEN now() ELSE v_session.storage_deleted_at END
    WHERE id = p_session_id;
    RETURN QUERY SELECT false, 'SESSION_EXPIRED'::text, v_session.expires_at;
    RETURN;
  END IF;

  IF v_session.status <> 'ready' OR v_session.code_hash IS NOT NULL OR v_session.receiver_hash IS NOT NULL THEN
    RETURN QUERY SELECT false, 'INVALID_TRANSITION'::text, v_session.expires_at;
    RETURN;
  END IF;

  -- Unique index sessions_code_hash_uidx intentionally raises SQLSTATE 23505 on collision
  -- so the Edge Function can retry strictly on genuine unique conflicts.
  UPDATE public.sessions
  SET code_hash = p_code_hash,
      code_issued_at = now(),
      expires_at = LEAST(p_expires_at, v_session.created_at + interval '25 minutes')
  WHERE id = p_session_id;

  RETURN QUERY SELECT true, NULL::text, LEAST(p_expires_at, v_session.created_at + interval '25 minutes');
END;
$$;

-- ---------------------------------------------------------------------------
-- 3. Atomic RPC: claim a 6-digit code (moves ready -> awaiting_approval)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.claim_code_session(
  p_code_hash text,
  p_claim_receiver_hash text,
  p_approval_window_seconds integer DEFAULT 120
)
RETURNS TABLE (
  ok boolean,
  error_code text,
  id uuid,
  match_number smallint,
  claim_expires_at timestamptz,
  expires_at timestamptz
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_session public.sessions%ROWTYPE;
  v_claim_expires timestamptz;
BEGIN
  IF p_code_hash IS NULL OR p_claim_receiver_hash IS NULL THEN
    RETURN QUERY SELECT false, 'INVALID_OR_EXPIRED_CODE'::text, NULL::uuid, NULL::smallint, NULL::timestamptz, NULL::timestamptz;
    RETURN;
  END IF;

  SELECT *
  INTO v_session
  FROM public.sessions AS s
  WHERE s.flow_type = 'code'
    AND s.status = 'ready'
    AND s.code_hash = p_code_hash
    AND s.receiver_hash IS NULL
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN QUERY SELECT false, 'INVALID_OR_EXPIRED_CODE'::text, NULL::uuid, NULL::smallint, NULL::timestamptz, NULL::timestamptz;
    RETURN;
  END IF;

  IF v_session.expires_at <= now() THEN
    UPDATE public.sessions
    SET status = 'expired',
        completed_at = now(),
        code_hash = NULL,
        claim_receiver_hash = NULL,
        claim_expires_at = NULL,
        text_body = NULL,
        text_kind = NULL,
        storage_deleted_at = CASE WHEN v_session.file_path IS NULL THEN now() ELSE v_session.storage_deleted_at END
    WHERE id = v_session.id;

    RETURN QUERY SELECT false, 'INVALID_OR_EXPIRED_CODE'::text, NULL::uuid, NULL::smallint, NULL::timestamptz, NULL::timestamptz;
    RETURN;
  END IF;

  v_claim_expires := LEAST(
    now() + make_interval(secs => GREATEST(30, LEAST(p_approval_window_seconds, 120))),
    v_session.expires_at
  );

  -- Immediately wipe code_hash so a second claim can never match this code.
  UPDATE public.sessions
  SET status = 'awaiting_approval',
      code_hash = NULL,
      claim_receiver_hash = p_claim_receiver_hash,
      claim_expires_at = v_claim_expires,
      claim_attempts = 1
  WHERE id = v_session.id;

  RETURN QUERY SELECT true, NULL::text, v_session.id, v_session.match_number, v_claim_expires, v_session.expires_at;
END;
$$;

-- ---------------------------------------------------------------------------
-- 4. Atomic RPC: phone approves or rejects a pending claim
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.decide_code_claim(
  p_session_id uuid,
  p_sender_hash text,
  p_decision text
)
RETURNS TABLE (
  ok boolean,
  error_code text,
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
BEGIN
  IF p_decision NOT IN ('approve', 'reject') OR p_session_id IS NULL OR p_sender_hash IS NULL THEN
    RETURN QUERY SELECT false, 'INVALID_REQUEST'::text, NULL::text, NULL::text, NULL::timestamptz;
    RETURN;
  END IF;

  SELECT * INTO v_session FROM public.sessions AS s WHERE s.id = p_session_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT false, 'SESSION_NOT_FOUND'::text, NULL::text, NULL::text, NULL::timestamptz;
    RETURN;
  END IF;

  IF v_session.flow_type <> 'code'
     OR v_session.sender_hash IS NULL
     OR NOT public.constant_time_equal(v_session.sender_hash, p_sender_hash) THEN
    RETURN QUERY SELECT false, 'FORBIDDEN'::text, v_session.status, NULL::text, v_session.expires_at;
    RETURN;
  END IF;

  IF v_session.status IN ('done', 'expired', 'cancelled') THEN
    RETURN QUERY SELECT false, 'INVALID_TRANSITION'::text, v_session.status, NULL::text, v_session.expires_at;
    RETURN;
  END IF;

  IF v_session.status <> 'awaiting_approval' THEN
    RETURN QUERY SELECT false, 'INVALID_TRANSITION'::text, v_session.status, NULL::text, v_session.expires_at;
    RETURN;
  END IF;

  -- Check both overall expiry and 2-minute approval timeout.
  IF v_session.expires_at <= now() OR v_session.claim_expires_at <= now() THEN
    UPDATE public.sessions
    SET status = 'expired',
        completed_at = now(),
        code_hash = NULL,
        claim_receiver_hash = NULL,
        claim_expires_at = NULL,
        text_body = NULL,
        text_kind = NULL,
        storage_deleted_at = CASE WHEN v_session.file_path IS NULL THEN now() ELSE v_session.storage_deleted_at END
    WHERE id = p_session_id;
    RETURN QUERY SELECT false, 'CLAIM_EXPIRED'::text, 'expired'::text, v_session.file_path, v_session.expires_at;
    RETURN;
  END IF;

  IF p_decision = 'approve' THEN
    UPDATE public.sessions
    SET status = 'ready',
        receiver_hash = v_session.claim_receiver_hash,
        claim_receiver_hash = NULL,
        claim_expires_at = NULL
    WHERE id = p_session_id;
    RETURN QUERY SELECT true, NULL::text, 'ready'::text, NULL::text, v_session.expires_at;
    RETURN;
  END IF;

  -- Option (a): Reject immediately cancels the session, wipes code/claim/text, and
  -- returns previous_file_path so the Edge Function deletes the Storage object now.
  UPDATE public.sessions
  SET status = 'cancelled',
      completed_at = now(),
      code_hash = NULL,
      claim_receiver_hash = NULL,
      claim_expires_at = NULL,
      text_body = NULL,
      text_kind = NULL,
      storage_deleted_at = CASE WHEN v_session.file_path IS NULL THEN now() ELSE v_session.storage_deleted_at END
  WHERE id = p_session_id;
  RETURN QUERY SELECT true, NULL::text, 'cancelled'::text, v_session.file_path, v_session.expires_at;
END;
$$;

-- ---------------------------------------------------------------------------
-- 5. Update expiry, cleanup scrub, and transition RPCs for code-flow safety
-- ---------------------------------------------------------------------------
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
    WHERE (
      status IN ('waiting', 'joined', 'uploading', 'ready', 'awaiting_approval')
      AND expires_at <= now()
    ) OR (
      status = 'awaiting_approval'
      AND claim_expires_at <= now()
    )
    ORDER BY expires_at ASC
    LIMIT GREATEST(1, LEAST(p_batch_limit, 1000))
    FOR UPDATE SKIP LOCKED
  )
  UPDATE public.sessions AS s
  SET status = 'expired',
      completed_at = now(),
      join_hash = NULL,
      code_hash = NULL,
      claim_receiver_hash = NULL,
      claim_expires_at = NULL,
      text_body = NULL,
      text_kind = NULL,
      storage_deleted_at = CASE WHEN s.file_path IS NULL THEN now() ELSE s.storage_deleted_at END
  FROM overdue
  WHERE s.id = overdue.id;

  GET DIAGNOSTICS v_expired = ROW_COUNT;
  RETURN v_expired;
END;
$$;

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
      claim_expires_at = NULL
  WHERE id = p_session_id
    AND status IN ('done', 'expired', 'cancelled');

  GET DIAGNOSTICS v_updated = ROW_COUNT;
  RETURN v_updated = 1;
END;
$$;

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
        storage_deleted_at = CASE WHEN v_session.file_path IS NULL THEN now() ELSE v_session.storage_deleted_at END
    WHERE id = p_session_id;
    RETURN QUERY SELECT false, 'SESSION_EXPIRED'::text, v_session.status, 'expired'::text, v_session.file_path, v_session.expires_at;
    RETURN;
  END IF;

  IF p_target_status = 'cancelled' THEN
    -- In QR flow, sender cannot cancel after ready. In code flow, sender owns the session
    -- until approved/downloaded (and can cancel anytime before 'done').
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
        code_hash = NULL,
        claim_receiver_hash = NULL,
        claim_expires_at = NULL,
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

REVOKE ALL ON FUNCTION public.set_session_collection_code(uuid, text, text, timestamptz) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.claim_code_session(text, text, integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.decide_code_claim(uuid, text, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.expire_overdue_sessions(integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.mark_session_storage_deleted(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.transition_session_state(uuid, text, text, text, text, text, integer, text, text, text) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.set_session_collection_code(uuid, text, text, timestamptz) TO service_role;
GRANT EXECUTE ON FUNCTION public.claim_code_session(text, text, integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.decide_code_claim(uuid, text, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.expire_overdue_sessions(integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.mark_session_storage_deleted(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.transition_session_state(uuid, text, text, text, text, text, integer, text, text, text) TO service_role;
