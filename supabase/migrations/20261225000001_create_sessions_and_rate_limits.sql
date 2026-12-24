-- File Drop: Core database schema for sessions and rate limiting.
--
-- Columns matching docs/PROJECT.md:
--   id, receiver_hash, join_hash, sender_hash, match_number, code_hash, status,
--   file_path, file_name, file_size, mime_type, text_body, created_at, expires_at
--
-- Additional columns required for secure upload tracking and reliable cleanup
-- (documented in docs/ARCHITECTURE.md and docs/SECURITY.md):
--   updated_at         - Last modification timestamp (trigger-maintained).
--   upload_started_at  - When status entered 'uploading' (stalled-upload tracking).
--   completed_at       - When status entered a terminal state (done/expired/cancelled).
--   storage_deleted_at - Confirmed deletion timestamp for Storage object cleanup.
--   cleanup_claimed_at - Lease timestamp preventing overlapping cleanup workers.

CREATE TABLE public.sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  receiver_hash text NOT NULL,
  join_hash text,
  sender_hash text,
  match_number smallint NOT NULL,
  code_hash text,
  status text NOT NULL DEFAULT 'waiting',
  file_path text,
  file_name text,
  file_size integer,
  mime_type text,
  text_body text,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL DEFAULT (now() + interval '10 minutes'),
  updated_at timestamptz NOT NULL DEFAULT now(),
  upload_started_at timestamptz,
  completed_at timestamptz,
  storage_deleted_at timestamptz,
  cleanup_claimed_at timestamptz,

  -- Hashes must be 64-character lowercase hex digests (SHA-256 / HMAC-SHA-256),
  -- preventing accidental storage of raw bearer tokens or short numeric codes.
  CONSTRAINT sessions_receiver_hash_hex
    CHECK (receiver_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT sessions_join_hash_hex
    CHECK (join_hash IS NULL OR join_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT sessions_sender_hash_hex
    CHECK (sender_hash IS NULL OR sender_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT sessions_code_hash_hex
    CHECK (code_hash IS NULL OR code_hash ~ '^[0-9a-f]{64}$'),

  -- Every session must be joinable by QR token or (future F8) 6-digit code.
  CONSTRAINT sessions_has_join_mechanism
    CHECK (join_hash IS NOT NULL OR code_hash IS NOT NULL),

  -- Valid state machine statuses.
  CONSTRAINT sessions_status_valid
    CHECK (
      status IN ('waiting', 'joined', 'uploading', 'ready', 'done', 'expired', 'cancelled')
    ),

  -- Two-digit visual match check (00–99).
  CONSTRAINT sessions_match_number_range
    CHECK (match_number BETWEEN 0 AND 99),

  -- Expiry window must be after creation and bounded to prevent accidental runaway TTLs.
  CONSTRAINT sessions_expiry_bounds
    CHECK (
      expires_at > created_at
      AND expires_at <= created_at + interval '15 minutes'
    ),

  -- File size capped at 25 MiB (26,214,400 bytes).
  CONSTRAINT sessions_file_size_bounds
    CHECK (file_size IS NULL OR (file_size > 0 AND file_size <= 26214400)),

  -- Text snippet bounded for F7.
  CONSTRAINT sessions_text_body_bounds
    CHECK (
      text_body IS NULL
      OR (char_length(btrim(text_body)) > 0 AND char_length(text_body) <= 20000)
    ),

  -- Storage keys must be random UUID paths (<session-uuid>/<object-uuid>), never original names.
  CONSTRAINT sessions_file_path_format
    CHECK (
      file_path IS NULL
      OR file_path ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    ),

  -- Basic safety constraints on display filenames (no path separators or control characters).
  CONSTRAINT sessions_file_name_safe
    CHECK (
      file_name IS NULL
      OR (
        char_length(btrim(file_name)) > 0
        AND char_length(file_name) <= 255
        AND file_name !~ '[/\\]'
        AND file_name !~ '[[:cntrl:]]'
        AND file_name NOT IN ('.', '..')
      )
    ),

  -- Approved MIME allowlist (excludes application/octet-stream, text/html, image/svg+xml).
  CONSTRAINT sessions_mime_type_allowed
    CHECK (
      mime_type IS NULL
      OR mime_type IN (
        'application/pdf',
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        'application/vnd.openxmlformats-officedocument.presentationml.presentation',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'image/png',
        'image/jpeg',
        'text/plain',
        'text/x-c',
        'text/x-csrc',
        'text/x-c++',
        'text/x-c++src',
        'text/x-chdr',
        'text/x-c++hdr',
        'application/zip',
        'application/x-zip-compressed'
      )
    ),

  -- File metadata fields must either all be present or all be absent.
  CONSTRAINT sessions_file_metadata_all_or_none
    CHECK (
      (
        file_path IS NULL
        AND file_name IS NULL
        AND file_size IS NULL
        AND mime_type IS NULL
      )
      OR (
        file_path IS NOT NULL
        AND file_name IS NOT NULL
        AND file_size IS NOT NULL
        AND mime_type IS NOT NULL
      )
    ),

  -- A session carries either a file or a text snippet, never both.
  CONSTRAINT sessions_single_payload_type
    CHECK (NOT (file_path IS NOT NULL AND text_body IS NOT NULL)),

  -- Required fields for each session state.
  CONSTRAINT sessions_state_requirements
    CHECK (
      CASE status
        WHEN 'waiting' THEN
          sender_hash IS NULL
          AND upload_started_at IS NULL
          AND completed_at IS NULL
          AND file_path IS NULL
          AND text_body IS NULL
          AND storage_deleted_at IS NULL
        WHEN 'joined' THEN
          sender_hash IS NOT NULL
          AND upload_started_at IS NULL
          AND completed_at IS NULL
          AND file_path IS NULL
          AND text_body IS NULL
          AND storage_deleted_at IS NULL
        WHEN 'uploading' THEN
          sender_hash IS NOT NULL
          AND upload_started_at IS NOT NULL
          AND completed_at IS NULL
          AND file_path IS NOT NULL
          AND text_body IS NULL
          AND storage_deleted_at IS NULL
        WHEN 'ready' THEN
          sender_hash IS NOT NULL
          AND completed_at IS NULL
          AND (file_path IS NOT NULL OR text_body IS NOT NULL)
          AND storage_deleted_at IS NULL
        WHEN 'done' THEN
          completed_at IS NOT NULL
        WHEN 'expired' THEN
          completed_at IS NOT NULL
        WHEN 'cancelled' THEN
          completed_at IS NOT NULL
        ELSE false
      END
    ),

  -- Once Storage object deletion is confirmed, file metadata and snippet must be scrubbed.
  CONSTRAINT sessions_scrubbed_after_storage_delete
    CHECK (
      storage_deleted_at IS NULL
      OR (
        file_path IS NULL
        AND file_name IS NULL
        AND file_size IS NULL
        AND mime_type IS NULL
        AND text_body IS NULL
      )
    )
);

-- Uniqueness guarantees for credential hashes.
CREATE UNIQUE INDEX sessions_receiver_hash_uidx
  ON public.sessions (receiver_hash);

CREATE UNIQUE INDEX sessions_join_hash_uidx
  ON public.sessions (join_hash)
  WHERE join_hash IS NOT NULL;

CREATE UNIQUE INDEX sessions_code_hash_uidx
  ON public.sessions (code_hash)
  WHERE code_hash IS NOT NULL;

-- Fast lookup for expiry sweeps.
CREATE INDEX sessions_active_expires_at_idx
  ON public.sessions (expires_at)
  WHERE status IN ('waiting', 'joined', 'uploading', 'ready');

-- Fast lookup for cleanup workers claiming closed sessions with undeleted files.
CREATE INDEX sessions_cleanup_pending_idx
  ON public.sessions (cleanup_claimed_at, completed_at)
  WHERE status IN ('done', 'expired', 'cancelled')
    AND file_path IS NOT NULL
    AND storage_deleted_at IS NULL;

-- Trigger to keep updated_at accurate on every row modification.
CREATE OR REPLACE FUNCTION public.set_sessions_updated_at()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_sessions_set_updated_at
  BEFORE UPDATE ON public.sessions
  FOR EACH ROW
  EXECUTE FUNCTION public.set_sessions_updated_at();

-- Dedicated rate-limiting table keyed by hashed bucket identifiers (never raw IPs).
CREATE TABLE public.rate_limits (
  bucket_key text NOT NULL,
  window_start timestamptz NOT NULL,
  request_count integer NOT NULL,
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (bucket_key, window_start),

  CONSTRAINT rate_limits_bucket_key_not_empty
    CHECK (char_length(bucket_key) BETWEEN 1 AND 128),
  CONSTRAINT rate_limits_count_positive
    CHECK (request_count > 0),
  CONSTRAINT rate_limits_expiry_after_window
    CHECK (expires_at > window_start)
);

CREATE INDEX rate_limits_expires_at_idx
  ON public.rate_limits (expires_at);

-- Strict Row-Level Security: deny all direct browser (anon/authenticated) access.
ALTER TABLE public.sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sessions FORCE ROW LEVEL SECURITY;

ALTER TABLE public.rate_limits ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.rate_limits FORCE ROW LEVEL SECURITY;

-- Defense in depth: revoke table privileges from PUBLIC, anon, and authenticated.
REVOKE ALL ON TABLE public.sessions FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.rate_limits FROM PUBLIC, anon, authenticated;

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.sessions TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.rate_limits TO service_role;

-- No CREATE POLICY statements are defined for anon or authenticated on either table.
-- All database access flows through service_role inside backend Edge Functions.
