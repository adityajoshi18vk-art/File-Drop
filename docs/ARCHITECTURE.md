# Architecture

## Overview

File Drop uses a thin React SPA frontend and Supabase Edge Functions as the sole API boundary. Browsers never access PostgreSQL directly or receive service-role credentials.

```text
Lab PC (Receiver)                         Phone (Sender)
  │ create session, poll (2s),              │ join (token in #), upload,
  │ download URL, done/cancel               │ confirm match, complete/cancel
  ▼                                         ▼
Supabase Edge Functions (Deno / TypeScript)  [next phase]
  ├── Supabase PostgreSQL (sessions, rate_limits — FORCE RLS, deny-all anon)
  └── Supabase Storage (file-drop-private, random UUID keys, signed URLs)
        ▲
        └── Scheduled cleanup job (every 1 minute)
```

## Database Migrations

- `supabase/migrations/20261225000001_create_sessions_and_rate_limits.sql` — `sessions`, `rate_limits`, constraints, indexes, `updated_at` trigger, `ENABLE` + `FORCE` RLS, and `service_role`-only grants.
- `supabase/migrations/20261225000002_create_private_storage_bucket.sql` — private `file-drop-private` bucket (`public = false`, 25 MiB cap, approved MIME allowlist excluding `application/octet-stream`, `text/html`, and `image/svg+xml`).
- `supabase/migrations/20261225000003_create_atomic_functions.sql` — atomic `SECURITY DEFINER` PostgreSQL functions locked down to `service_role`.

### Additional Columns on `sessions`

Beyond the core columns from `docs/PROJECT.md`, five tracking columns support secure upload handling and race-free cleanup:

| Column               | Purpose                                                                                    |
| -------------------- | ------------------------------------------------------------------------------------------ |
| `updated_at`         | Trigger-maintained timestamp of the last row update                                        |
| `upload_started_at`  | Marks entry into `uploading` for stalled-upload visibility                                 |
| `completed_at`       | Marks entry into a terminal state (`done`, `expired`, `cancelled`)                         |
| `storage_deleted_at` | Confirms the Storage object was deleted; DB constraint requires metadata scrubbed when set |
| `cleanup_claimed_at` | Lease timestamp used with `FOR UPDATE SKIP LOCKED` to avoid duplicate cleanup work         |

## State Machine

`waiting → joined → uploading → ready → done`

Text snippets (F7) may transition `joined → ready` with `text_body` set and file columns null. Controlled upload retries may transition `uploading → uploading` before completion. Any non-final state may transition to `expired` or `cancelled`. `done`, `expired`, and `cancelled` are final.

All race-sensitive state transitions run inside atomic `FOR UPDATE` / `SKIP LOCKED` PostgreSQL functions.
