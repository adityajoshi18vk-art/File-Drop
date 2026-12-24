-- File Drop: Lifecycle reconciliation RPC and every-minute pg_cron schedule template.
--
-- Security:
-- - get_session_lifecycle_states exposes only (id, status, expires_at) to service_role
--   so storage reconciliation never reads filenames or secret hashes unnecessarily.
-- - The cron schedule reads the function base URL and CLEANUP_SECRET from Supabase Vault
--   ('file_drop_cleanup_url' and 'file_drop_cleanup_secret'). No secrets are stored in Git.

CREATE OR REPLACE FUNCTION public.get_session_lifecycle_states(p_ids uuid[])
RETURNS TABLE (
  id uuid,
  status text,
  expires_at timestamptz
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT s.id, s.status, s.expires_at
  FROM public.sessions AS s
  WHERE s.id = ANY(p_ids);
$$;

REVOKE ALL ON FUNCTION public.get_session_lifecycle_states(uuid[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_session_lifecycle_states(uuid[]) TO service_role;

-- Also clear join_hash on overdue expiry sweeps for defense in depth.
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
      join_hash = NULL
  FROM overdue
  WHERE s.id = overdue.id;

  GET DIAGNOSTICS v_expired = ROW_COUNT;
  RETURN v_expired;
END;
$$;

REVOKE ALL ON FUNCTION public.expire_overdue_sessions(integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.expire_overdue_sessions(integer) TO service_role;

-- Schedule the cleanup Edge Function every minute when pg_cron and pg_net are installed.
-- Before enabling in a deployed project, store these two Vault secrets in the Supabase dashboard:
--   select vault.create_secret('https://<project-ref>.supabase.co/functions/v1/cleanup', 'file_drop_cleanup_url');
--   select vault.create_secret('<random-32+-byte-secret>', 'file_drop_cleanup_secret');
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron')
     AND EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_net')
     AND EXISTS (
       SELECT 1 FROM information_schema.tables
       WHERE table_schema = 'vault' AND table_name = 'decrypted_secrets'
     ) THEN
    PERFORM cron.unschedule(jobid)
    FROM cron.job
    WHERE jobname = 'file-drop-cleanup-every-minute';

    PERFORM cron.schedule(
      'file-drop-cleanup-every-minute',
      '* * * * *',
      $job$
      SELECT net.http_post(
        url := (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'file_drop_cleanup_url' LIMIT 1),
        headers := jsonb_build_object(
          'Content-Type', 'application/json',
          'Authorization', 'Bearer ' || (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'file_drop_cleanup_secret' LIMIT 1)
        ),
        body := '{}'::jsonb
      );
      $job$
    );
  END IF;
END;
$$;
