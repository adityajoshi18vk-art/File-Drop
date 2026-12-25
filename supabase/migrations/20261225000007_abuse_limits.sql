-- File Drop: Global abuse protection helper RPC.
-- Counts currently active (unexpired, non-terminal) sessions for enforcing
-- MAX_ACTIVE_SESSIONS atomically without fetching row contents.

CREATE OR REPLACE FUNCTION public.count_active_sessions()
RETURNS integer
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT count(*)::integer
  FROM public.sessions
  WHERE status IN ('waiting', 'joined', 'uploading', 'ready')
    AND expires_at > now();
$$;

REVOKE ALL ON FUNCTION public.count_active_sessions() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.count_active_sessions() TO service_role;
