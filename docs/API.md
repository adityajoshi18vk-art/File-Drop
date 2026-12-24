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

- `supabase/config.toml` sets `[functions.sessions] verify_jwt = false` because File Drop is a public, no-login utility whose endpoints authenticate callers with opaque per-session bearer secrets (`receiver_secret`, `sender_secret`, `join_token`) rather than Supabase user JWTs.
- Disabling gateway JWT verification does **not** make session data public. Every protected endpoint independently verifies the session UUID, SHA-256 secret hash (constant-time), caller role, expiry, and state.
- CORS allows only exact origins listed in `ALLOWED_ORIGINS` (production domain + localhost development origins). Disallowed `Origin` headers receive `403 ORIGIN_NOT_ALLOWED`. Requests without an `Origin` header are still authenticated strictly by Bearer secret because CORS is not an auth boundary.
- `supabase/functions/sessions/supabaseRepository.ts` prefers the modern `SUPABASE_SECRET_KEYS` JSON dictionary (`default`) and falls back to legacy `SUPABASE_SERVICE_ROLE_KEY`.

## Implemented Session Endpoints

| Method & Path             | Caller                          | Responsibility                                                                                                                                                                               |
| ------------------------- | ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /sessions`          | PC (public)                     | Generate UUID, 256-bit `receiver_secret`, 256-bit `join_token`, unbiased 2-digit `match_number`; store SHA-256 hashes only; return credentials + `expires_at` (`201`).                       |
| `POST /sessions/:id/join` | Phone (`Bearer <join_token>`)   | Atomically verify `join_hash`, expiry, and `waiting` state; set `joined`, generate & hash 256-bit `sender_secret`, wipe `join_hash = NULL`; return `sender_secret` + `match_number` (`200`). |
| `GET /sessions/:id`       | PC or Phone (`Bearer <secret>`) | Return role-specific status without secrets, hashes, or `file_path` (`200`). Auto-expires overdue sessions.                                                                                  |
| `DELETE /sessions/:id`    | PC or Phone (`Bearer <secret>`) | Idempotent cancel (or receiver `done` when `ready`). Rejects sender cancelling a `ready` session (`409 INVALID_TRANSITION`).                                                                 |

## Pending Endpoints (Next Phase)

- `POST /sessions/:id/upload-url`
- `POST /sessions/:id/complete`
- `GET /sessions/:id/download-url` (PC only; rejects `sender_secret`)

## Future Endpoints (F8 — Code Flow)

- Create a code-based upload session (must use keyed HMAC-SHA-256 for `code_hash`, not plain SHA-256)
- Claim a 6-digit code (rate-limited, single claim)
- Approve or reject a pending claim from the sender's phone
