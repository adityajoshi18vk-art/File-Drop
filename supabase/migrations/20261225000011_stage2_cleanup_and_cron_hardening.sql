-- File Drop: Stage 2 hardening — guard pg_cron cleanup HTTP call when Vault secrets are missing.
--
-- Fixes:
--   F-10: Prevents silent failed HTTP POST calls every minute if pg_cron/pg_net/vault are
--         enabled before 'file_drop_cleanup_url' and 'file_drop_cleanup_secret' are seeded.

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
      DO $inner$
      DECLARE
        v_url text;
        v_secret text;
      BEGIN
        SELECT decrypted_secret INTO v_url
        FROM vault.decrypted_secrets
        WHERE name = 'file_drop_cleanup_url'
        LIMIT 1;

        SELECT decrypted_secret INTO v_secret
        FROM vault.decrypted_secrets
        WHERE name = 'file_drop_cleanup_secret'
        LIMIT 1;

        IF v_url IS NOT NULL AND length(trim(v_url)) > 0
           AND v_secret IS NOT NULL AND length(trim(v_secret)) >= 32 THEN
          PERFORM net.http_post(
            url := v_url,
            headers := jsonb_build_object(
              'Content-Type', 'application/json',
              'Authorization', 'Bearer ' || v_secret
            ),
            body := '{}'::jsonb
          );
        END IF;
      END;
      $inner$;
      $job$
    );
  END IF;
END;
$$;
