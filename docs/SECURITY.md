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
- **Deleted signed download URL caching limitation (verified in Phase 7 live test):** When `DELETE /sessions/:id` confirms `file_deleted: true`, the object is deleted from PostgreSQL `storage.objects` (`0` rows remaining). However, deleting a Supabase Storage object does **not** immediately revoke a previously fetched signed download URL from Cloudflare's edge cache. Verified production observations (256 KiB test PDF, 60-second signed URL TTL):
  1. Initial signed URL download: `HTTP 200`, `cf-cache-status: MISS`.
  2. Immediate retry after `Done` (`file_deleted: true`): `HTTP 200`, `cf-cache-status: HIT`, `Age: 1`.
  3. Retry after 60-second signed URL expiry: `HTTP 400`, `cf-cache-status: DYNAMIC`, `Cache-Control: private, no-cache`, body indicates `InvalidJWT` expiration.
  Do **not** claim immediate revocation at the CDN layer upon `Done`. Short 60-second signed URL TTLs limit exposure, and users should never share download links.
- **Atomic code-flow finalization (`20261225000012_fix_code_ready_state_constraint.sql`):** `finalize_code_text_session` and `finalize_code_file_session` atomically establish `status = 'ready'`, payload fields, `code_hash`, and `code_issued_at` in one `UPDATE`, keeping `sessions_state_requirements` strict without allowing an intermediate `ready` state lacking `code_hash`.
- **Scheduler security:** `cleanup` fails closed (`503`) if `CLEANUP_SECRET` is unset or shorter than 32 characters, requires constant-time matching `Authorization: Bearer <CLEANUP_SECRET>` (`401` otherwise), and reads secrets from Supabase Vault inside `pg_cron` (`20261225000006_schedule_cleanup_cron.sql`). Never expose `CLEANUP_SECRET` to frontend code.
- **Deletion honesty:** `DELETE /sessions/:id` returns `file_deleted` and `deletion_status` (`deleted`, `already_deleted`, or `pending_cleanup`). The frontend displays "File deleted from the server" only when confirmed by the server, and shows distinct queued/uncertain states otherwise.
- **Cleanup guarantees & limitations:** Active sessions are never deleted during cleanup. True orphan folders without a DB record wait for a 15-minute grace period before deletion to avoid racing fresh uploads. Worst-case retention after expiry/Done when immediate deletion fails is ~1 minute (the `pg_cron` interval), assuming the Supabase project is active and Vault secrets are configured.
- **Random storage keys:** DB `CHECK` enforces `<session-uuid>/<object-uuid>` for `file_path`; original filenames are never used as storage keys.
- **Post-delete metadata scrub:** `mark_session_storage_deleted` clears `file_path`, `file_name`, `file_size`, `mime_type`, and `text_body` once the Storage object is confirmed deleted.
- **Trusted proxy boundary (client IP):** `supabase/functions/sessions/clientIp.ts` trusts `cf-connecting-ip` (populated/overwritten by Cloudflare at Supabase's managed edge). It ignores user-controlled `X-Forwarded-For` by default (`TRUST_PROXY_XFF=false`) and validates IPv4/IPv6 syntax before hashing. If routing via a custom Cloudflare orange-to-orange domain, configure Supabase IP Address Forwarding and document trusted proxy hops (`TRUSTED_PROXY_HOPS`).
- **Rate limits & global abuse caps:** All 7 session endpoints enforce atomic `rate_limits` checks (hashed IP + pepper, never raw IPs). Defaults (tunable higher for shared college NAT): `POST /sessions` 10/10m, `POST /join` 20/10m (future 6-digit code flow: 10/10m), `GET /sessions/:id` 600/10m per IP + 400/10m per session, `POST /upload-url` 10/10m, `POST /complete` 20/10m, `GET /download-url` 30/10m, `DELETE /sessions/:id` 30/10m. Global caps: `MAX_ACTIVE_SESSIONS` (500 via `count_active_sessions()`), `GLOBAL_DAILY_UPLOAD_CAP` (500/day atomic bucket), `GLOBAL_STORAGE_CAP_BYTES` (500 MiB), and `UPLOADS_ENABLED` kill switch.
- **HTTP security headers & CSP:** Configured in both `vercel.json` and `public/_headers` (plus API response headers in `cors.ts`): strict CSP (`default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self' https://*.supabase.co ...; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'`), HSTS, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY`, restrictive `Permissions-Policy`, and `Cache-Control: no-store` on `/receive*`, `/send*`, `/finished*`. Narrow `https://*.supabase.co` to your exact project origin before production launch.
- **Zero inline scripts/styles/HTML injection:** `ProgressBar` uses a native `<progress>` element styled in CSS (no inline `style` attribute); `QrCode` uses PNG `data:` URLs in `<img>`; zero `dangerouslySetInnerHTML`.
- **Atomic rate limiting:** `check_and_increment_rate_limit` uses a single `INSERT ... ON CONFLICT DO UPDATE` upsert and caps stored counts at `limit + 1`.
- **Upload First, Collect Later (F8 — `20261225000009_code_collection_flow.sql`):**
  - 6-digit codes are generated with rejection-sampled CSPRNG (`generateCollectionCode`) and stored strictly as keyed **`HMAC-SHA-256(CODE_HMAC_KEY, code)`**. Edge Function fails closed (`503`) if `CODE_HMAC_KEY` is missing or under 32 chars.
  - Up to 5 generation retries occur strictly on SQLSTATE `23505` for `sessions_code_hash_uidx`; all 5 colliding returns generic `503` without DB details.
  - Claims (`POST /sessions/claim`) enforce `10/10m/IP` + global cap, return uniform `404 INVALID_OR_EXPIRED_CODE` on any miss/expired/used code, immediately wipe `code_hash = NULL`, and lock the row in `'awaiting_approval'` with a 2-minute `claim_expires_at`.
  - Without explicit sender approval (`POST /sessions/:id/approve`), `receiver_hash` remains `NULL`, `GET /sessions/:id` hides filename/size/text, and `GET /sessions/:id/download-url` is strictly denied (`401`).
  - Rejecting a claim (Option a) immediately cancels the session, wipes code/claim/text, and deletes the Storage object (marking `pending_cleanup` for the cleanup cron if Storage fails). Approval timeouts expire and scrub identically.
  - Existing QR sessions (`flow_type = 'qr'`) retain every strict constraint unchanged (`receiver_hash NOT NULL`, never enters `'awaiting_approval'`).

## Privacy Notice (v1)

- Collect no names, emails, or accounts.
- Delete files when the receiver taps Done or after the 10-minute expiry window.
- Files are **not end-to-end encrypted in v1**: the service operator could technically read stored files. Warn users not to upload ID documents or sensitive files.
