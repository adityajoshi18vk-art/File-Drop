-- File Drop: Fix ambiguous column reference "id" inside claim_code_session().
--
-- Root cause (discovered during Phase 7 live PostgreSQL verification):
--   claim_code_session() declares RETURNS TABLE (..., id uuid, ...), which introduces
--   a PL/pgSQL variable named "id". Unqualified `WHERE id = v_session.id` inside both
--   UPDATE public.sessions statements raised SQLSTATE 42702 (ambiguous column reference).
--
-- Fix:
--   Qualify the UPDATE target table alias (`AS s ... WHERE s.id = v_session.id`)
--   without weakening any security checks, state invariants, or grants.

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
    UPDATE public.sessions AS s
    SET status = 'expired',
        completed_at = now(),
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
    WHERE s.id = v_session.id;

    RETURN QUERY SELECT false, 'INVALID_OR_EXPIRED_CODE'::text, NULL::uuid, NULL::smallint, NULL::timestamptz, NULL::timestamptz;
    RETURN;
  END IF;

  v_claim_expires := LEAST(
    now() + make_interval(secs => GREATEST(30, LEAST(p_approval_window_seconds, 120))),
    v_session.expires_at
  );

  -- Immediately wipe code_hash so a second claim can never match this code.
  UPDATE public.sessions AS s
  SET status = 'awaiting_approval',
      code_hash = NULL,
      claim_receiver_hash = p_claim_receiver_hash,
      claim_expires_at = v_claim_expires,
      claim_attempts = 1
  WHERE s.id = v_session.id;

  RETURN QUERY SELECT true, NULL::text, v_session.id, v_session.match_number, v_claim_expires, v_session.expires_at;
END;
$$;

REVOKE ALL ON FUNCTION public.claim_code_session(text, text, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_code_session(text, text, integer) TO service_role;
