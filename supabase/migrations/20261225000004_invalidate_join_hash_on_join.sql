-- File Drop: Invalidate join_hash after a successful join or session close.
--
-- Defense in depth: even though status <> 'waiting' already prevents a second
-- join, wiping join_hash ensures the one-time QR join token can never be matched
-- again against the database row.

ALTER TABLE public.sessions
  DROP CONSTRAINT IF EXISTS sessions_has_join_mechanism;

ALTER TABLE public.sessions
  ADD CONSTRAINT sessions_has_join_mechanism
    CHECK (
      join_hash IS NOT NULL
      OR code_hash IS NOT NULL
      OR sender_hash IS NOT NULL
      OR status IN ('done', 'expired', 'cancelled')
    );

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
        completed_at = now(),
        join_hash = NULL
    WHERE id = p_session_id;

    RETURN QUERY SELECT false, 'SESSION_EXPIRED'::text, NULL::smallint, v_session.expires_at;
    RETURN;
  END IF;

  IF v_session.status <> 'waiting' THEN
    RETURN QUERY SELECT false, 'SESSION_ALREADY_JOINED'::text, NULL::smallint, v_session.expires_at;
    RETURN;
  END IF;

  IF v_session.join_hash IS NULL OR NOT public.constant_time_equal(v_session.join_hash, p_join_hash) THEN
    RETURN QUERY SELECT false, 'INVALID_JOIN_TOKEN'::text, NULL::smallint, NULL::timestamptz;
    RETURN;
  END IF;

  UPDATE public.sessions
  SET status = 'joined',
      sender_hash = p_sender_hash,
      join_hash = NULL
  WHERE id = p_session_id;

  RETURN QUERY SELECT true, NULL::text, v_session.match_number, v_session.expires_at;
END;
$$;

REVOKE ALL ON FUNCTION public.join_session(uuid, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.join_session(uuid, text, text) TO service_role;
