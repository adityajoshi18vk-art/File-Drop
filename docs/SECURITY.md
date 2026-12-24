# Security & Privacy

> Security controls are documented here as requirements and implemented decisions. Do not claim a control is verified until automated tests pass against a running PostgreSQL/Supabase instance.

## Non-Negotiable Rules

1. Never trust client-side validation; validate every security-sensitive operation server-side.
2. Never expose Supabase service-role credentials to the browser.
3. Never commit secrets, tokens, or credentials.
4. Never log authorization headers, secrets, file contents, or original filenames.
5. Use parameterized database queries and atomic operations for race-sensitive state changes.
6. All uploaded files stay in a private Storage bucket; never expose public file URLs.
7. Never render user-submitted HTML.
8. Secrets (`receiver_secret`, `sender_secret`, `join_token`) are at least 128 bits of CSPRNG entropy and stored only as hashes (`^[0-9a-f]{64}$` enforced in Postgres). Low-entropy future 6-digit codes (`code_hash`) must use keyed HMAC-SHA-256 plus rate limiting and phone approval.
9. Place `join_token` in the URL `#` fragment so it is excluded from HTTP request logs, and strip it from the address bar immediately after reading.

## Database & Storage Security Decisions

- **Defense in depth on tables:** Both `sessions` and `rate_limits` have `ENABLE ROW LEVEL SECURITY`, `FORCE ROW LEVEL SECURITY`, zero `anon`/`authenticated` policies, and `REVOKE ALL` from `PUBLIC`, `anon`, and `authenticated`.
- **Constant-time hash comparison:** `constant_time_equal` compares digest strings byte-by-byte inside PostgreSQL.
- **Function execution locked down:** All custom functions run with `SET search_path = public, pg_temp` and grant `EXECUTE` strictly to `service_role`.
- **Storage MIME allowlist:** `file-drop-private` enforces `public = false`, `file_size_limit = 26214400`, excludes `application/octet-stream`, `text/html`, and `image/svg+xml`, and disables ZIP uploads by default (`20261225000005_disable_zip_by_default.sql`; gated behind `ALLOW_ZIP_UPLOADS=true`).
- **Signature inspection limitations:** `fileValidation.ts` checks PDF/PNG/JPEG headers, ZIP + OOXML entry markers (`word/`, `ppt/`, `xl/`, `[Content_Types].xml`) for DOCX/PPTX/XLSX, strict UTF-8 / no NUL bytes for TXT/C/CPP/H, and rejects executable headers (`MZ`, ELF, Mach-O, `#!`). Header checks do **not** perform full OOXML parsing, macro scanning, PDF JavaScript inspection, or antivirus scanning — users must still open only expected files.
- **Late upload defense:** Signed upload URLs can outlive session expiry or cancellation. Every `DELETE`, expired/cancelled `/complete`, and the scheduled cleanup Edge Function (`supabase/functions/cleanup`) reconciles Storage prefixes against DB lifecycle states so late uploads are removed even if `/complete` is never called.
- **Scheduler security:** `cleanup` fails closed (`503`) if `CLEANUP_SECRET` is unset or shorter than 32 characters, requires constant-time matching `Authorization: Bearer <CLEANUP_SECRET>` (`401` otherwise), and reads secrets from Supabase Vault inside `pg_cron` (`20261225000006_schedule_cleanup_cron.sql`). Never expose `CLEANUP_SECRET` to frontend code.
- **Deletion honesty:** `DELETE /sessions/:id` returns `file_deleted` and `deletion_status` (`deleted`, `already_deleted`, or `pending_cleanup`). The frontend displays "File deleted from the server" only when confirmed by the server, and shows distinct queued/uncertain states otherwise.
- **Cleanup guarantees & limitations:** Active sessions are never deleted during cleanup. True orphan folders without a DB record wait for a 15-minute grace period before deletion to avoid racing fresh uploads. Worst-case retention after expiry/Done when immediate deletion fails is ~1 minute (the `pg_cron` interval), assuming the Supabase project is active and Vault secrets are configured.
- **Random storage keys:** DB `CHECK` enforces `<session-uuid>/<object-uuid>` for `file_path`; original filenames are never used as storage keys.
- **Post-delete metadata scrub:** `mark_session_storage_deleted` clears `file_path`, `file_name`, `file_size`, `mime_type`, and `text_body` once the Storage object is confirmed deleted.
- **Atomic rate limiting:** `check_and_increment_rate_limit` uses a single `INSERT ... ON CONFLICT DO UPDATE` upsert and caps stored counts at `limit + 1`.

## Privacy Notice (v1)

- Collect no names, emails, or accounts.
- Delete files when the receiver taps Done or after the 10-minute expiry window.
- Files are **not end-to-end encrypted in v1**: the service operator could technically read stored files. Warn users not to upload ID documents or sensitive files.
