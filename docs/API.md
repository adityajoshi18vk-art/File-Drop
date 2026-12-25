# API Specification

All session secrets travel in the `Authorization: Bearer <secret>` header.

## Error Format

```json
{
  "error": "FILE_TOO_LARGE",
  "message": "Choose a file under 25 MB."
}
```

## Gateway Authentication & CORS

- `supabase/config.toml` sets `verify_jwt = false` on both `sessions` and `cleanup` because callers use opaque per-session bearer secrets (or `CLEANUP_SECRET` for the scheduler) rather than Supabase user JWTs.
- Every protected endpoint independently verifies session UUID, SHA-256 secret hash (constant-time), role, expiry, state, and atomic rate limits.
- CORS allows only exact origins in `ALLOWED_ORIGINS` (production domain + localhost dev origins). Disallowed `Origin` headers receive `403 ORIGIN_NOT_ALLOWED`.

## Implemented Session Endpoints

| Method & Path                    | Caller                               | Responsibility                                                                                                                          |
| -------------------------------- | ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /sessions`                 | PC (public)                          | Rate-limited (`10/10m/IP`) + active-session cap; generates UUID, 256-bit secrets, unbiased match number; stores SHA-256 hashes (`201`). |
| `POST /sessions/:id/join`        | Phone (`Bearer <join_token>`)        | Rate-limited; atomically verifies `join_hash`, sets `joined`, issues 256-bit `sender_secret`, wipes `join_hash = NULL` (`200`).         |
| `POST /sessions/:id/upload-url`  | Phone (`Bearer <sender_secret>`)     | Rate-limited + daily cap + storage cap + kill switch; validates metadata, generates random object key, returns signed upload URL.       |
| `POST /sessions/:id/complete`    | Phone (`Bearer <sender_secret>`)     | Rate-limited; verifies stored size, MIME, magic bytes / UTF-8; deletes rejected or late objects; atomically sets `ready`.               |
| `POST /sessions/:id/text`        | Phone (`Bearer <sender_secret>`)     | Rate-limited; validates `plain`/`link`/`code` (max 20,000 Unicode chars, HTTP/HTTPS only for links); atomically sets `ready`.           |
| `GET /sessions/:id`              | PC or Phone (`Bearer <secret>`)      | Rate-limited (per-IP & per-session); returns role-specific status without secrets/hashes/`file_path`. Text returned to receiver only.   |
| `GET /sessions/:id/download-url` | PC only (`Bearer <receiver_secret>`) | Rate-limited; rejects sender (`403`); returns 60s signed attachment URL with sanitized Unicode-safe filename.                           |
| `DELETE /sessions/:id`           | PC or Phone (`Bearer <secret>`)      | Idempotent cancel or receiver `done`; purges Storage objects, scrubs metadata/text, returns explicit `file_deleted`/`deletion_status`.  |

## Scheduler Endpoint

| Method & Path   | Caller                                      | Responsibility                                                                                                               |
| --------------- | ------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `POST /cleanup` | Trusted scheduler (`Bearer CLEANUP_SECRET`) | Fails closed (`503`) if unconfigured; expires overdue sessions, purges closed/late/orphan Storage objects & old rate limits. |

## Code-First Flow Endpoints (F8 — Upload First, Collect Later)

| Method & Path                | Caller                           | Responsibility                                                                                                                               |
| ---------------------------- | -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /sessions/code`        | Phone (public)                   | Rate-limited + active-session cap; creates `flow_type = 'code'` session in `joined` state with `sender_secret` and `receiver_hash = NULL`.   |
| `POST /sessions/claim`       | PC (public)                      | Rate-limited (`10/10m/IP` + global cap); HMAC-hashes 6-digit code, moves `ready → awaiting_approval`, wipes `code_hash`, uniform `404` miss. |
| `POST /sessions/:id/approve` | Phone (`Bearer <sender_secret>`) | Atomic `approve` (promotes `claim_receiver_hash → receiver_hash`) or `reject` (cancels, wipes code/claim/text, deletes Storage object).      |
