# Testing Guide

## Test Layers

- **Unit & component tests (`tests/unit/`)** — Vitest + React Testing Library
- **Database security & pgTAP tests (`supabase/tests/`)** — constraints, RLS, anon denial, private storage bucket rules, atomic join, state transitions, cleanup lease, rate limiting (`supabase test db`)
- **Supabase HTTP integration tests (`tests/integration/supabase-rls-storage.test.ts`)** — anon REST/Storage denial and concurrent `join_session` calls against a running local Supabase stack (skipped cleanly if `SUPABASE_URL` / `SUPABASE_ANON_KEY` are unset)
- **End-to-end tests (`tests/e2e/`)** — Playwright (desktop Chromium and mobile Pixel 7 viewport)

## Commands

```bash
npm run test            # Run Vitest unit & integration tests once
npm run test:watch      # Run Vitest in watch mode
npm run test:coverage   # Run Vitest with V8 coverage report
npm run test:e2e        # Run Playwright E2E tests
supabase test db        # Run pgTAP SQL security & concurrency tests
```

## Planned v1 Security & Functional Matrix

1. 1 MB PDF from phone on mobile data arrives and opens on PC.
2. Exactly 25 MB accepted; slightly over 25 MB rejected server-side.
3. Disallowed type (e.g., `.exe`) rejected server-side.
4. Second phone scanning a used QR code is refused.
5. Waiting 11 minutes expires session and deletes file.
6. Network drop during upload shows clear error and retry option.
7. Download link reused after 60 seconds is refused.
8. Sender secret attempting to request a download URL is refused.
9. Repeated wrong 6-digit codes are rate-limited.
10. Filenames with spaces and non-English characters display and save properly.
