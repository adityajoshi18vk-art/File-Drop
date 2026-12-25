# File Drop — Independent Security Audit Report

> **Audit Mode:** Read-only hostile security audit (no application files, migrations, dependencies, or Git state were modified).  
> **Audit Date:** 2026-12-25  
> **Branch / Commit Audited:** `feature/pwa` at `e9c2c10` (including all uncommitted working-tree modifications and untracked PWA/QA files)  
> **Scope:** Complete repository — React SPA frontend, PWA/service worker, Supabase Edge Functions, PostgreSQL migrations `001`–`009`, Storage bucket configuration, hosting headers (`vercel.json`, `public/_headers`), environment/secret hygiene, dependencies, and automated tests.

---

## 1. Executive Summary

File Drop demonstrates strong foundational security design: no-account ephemeral sessions, opaque 256-bit CSPRNG bearer secrets stored as SHA-256 hashes, URL `#` fragment pairing tokens stripped immediately after reading, keyed HMAC-SHA-256 for 6-digit collection codes with mandatory phone approval, forced PostgreSQL RLS with `service_role`-only `SECURITY DEFINER` RPCs and fixed `search_path`, a private Storage bucket excluding executable/HTML/SVG MIME types, React plain-text rendering with zero `dangerouslySetInnerHTML`, strict CSP with no `'unsafe-inline'`, tab-scoped `sessionStorage` with zero `localStorage` usage, and a restrictive static app-shell service worker.

However, this audit identified **no confirmed CRITICAL vulnerabilities** in static/unit-tested code, **3 HIGH**, **5 MEDIUM**, **4 LOW**, and **7 INFORMATIONAL** findings — plus **significant unverified production requirements** because live PostgreSQL, Supabase Storage, pgTAP, Deno Edge Function execution, and non-Chromium browsers could not be tested in this environment.

**Key production blockers** before public launch:
1. Resolve Storage quota bypass / multi-signed-upload-URL issuance and unbound upload sizes (**F-01**).
2. Move rate limiting before DB lookups on session-scoped endpoints and bound JSON/Edge Function memory usage (**F-02**).
3. Fail closed when `IP_HASH_PEPPER` or `ALLOWED_ORIGINS` is unset/invalid, and gate `cf-connecting-ip` trust on deployment topology (**F-03**, **F-06**).
4. Add Storage pagination and fix virtual-folder orphan grace checking and silent list-error swallowing (**F-04**).
5. Narrow `connect-src` CSP from `https://*.supabase.co` and remove localhost origins from production headers (**F-06**).
6. Run the skipped live Supabase security tests (`supabase test db`, `supabase-rls-storage.test.ts`, real Edge Function/Storage tests) and cross-browser tests (**Section 13**).

---

## 2. Overall Security Assessment

| Domain | Rating | Summary |
| --- | --- | --- |
| Authentication & Authorization | **Strong (Unverified Live)** | Role separation, constant-time hash comparisons, cross-session isolation, and atomic transitions are well designed. Needs live pgTAP/Storage verification. |
| QR Pairing Security | **Strong** | 256-bit token in `#` fragment, immediate `history.replaceState` strip, atomic `FOR UPDATE` join, `join_hash = NULL` on join/expire. |
| Six-Digit Collection Flow (F8) | **Strong (Minor State Gaps)** | Rejection-sampled CSPRNG, HMAC-SHA-256 with fail-closed key check, uniform `404`, immediate `code_hash = NULL`, mandatory phone approval, atomic reject/timeout. `awaiting_approval` omitted from `count_active_sessions()`. |
| File Upload & Storage | **Moderate** | Private bucket + random UUID paths + attachment downloads are solid, but signed upload URLs are unbound in size, retries leave prior URLs valid, OOXML validation is substring-based, Unicode RLO chars are allowed, and `complete` checks DB MIME instead of stored MIME. |
| Database & RLS Design | **Strong (Unverified Live)** | `ENABLE` + `FORCE ROW LEVEL SECURITY`, zero `anon`/`authenticated` policies, `REVOKE ALL`, fixed `search_path = public, pg_temp`. Not yet tested against a live PostgreSQL instance in this audit. |
| Rate Limiting & DoS Protection | **Moderate–Weak** | Atomic upsert limiter exists, but DB lookups run *before* rate limiting on session-scoped endpoints, JSON body reads are unbounded, `cf-connecting-ip` is trusted unconditionally, and `IP_HASH_PEPPER` defaults to empty string. |
| Cleanup & Lifecycle | **Moderate** | Good atomic leasing and reconciliation design, but `list('')` and `list(sessionId)` lack pagination, virtual folders have `created_at: null` (breaking orphan grace period), and `storageCleanup.ts` swallows list errors. |
| PWA & Browser Security | **Strong (Minor Hardening)** | SW strictly bypasses API/auth/query/sensitive routes and `no-store`/`private` responses; zero `localStorage` usage; no XSS sinks. CSP wildcard `*.supabase.co` + localhost dev origins and static cache-first HTML need hardening. |
| Secrets & Dependencies | **Good** | `.env` ignored and never committed; zero secrets in Git history or `dist/` bundle; `0` production npm vulnerabilities; `9` dev-only npm advisories (2 critical, 2 high, 5 moderate). |

> **Honest Limitation:** No application should be declared "completely secure." Several critical enforcement boundaries (PostgreSQL RLS, Storage bucket policies, `pg_cron` Vault job, Supabase signed upload/download URL behavior, and Deno runtime behavior) remain **unverified live** in this environment.

---

## 3. Repository and Environment Details

### Git State (Preserved Unchanged)
- **Current branch:** `feature/pwa` (tracking `e9c2c10`)
- **Other branches:** `main` (`e9c2c10`), `security/hardening` (`e9c2c10`)
- **Recent commits:**
  - `e9c2c10` — `feat: add security hardening, text transfers, and code collection flow`
  - `65521e1` — `feat: implement File Drop MVP UI, database, pairing, transfer, and cleanup`
- **Modified tracked files with content diffs (9 files):**
  - `index.html`, `playwright.config.ts`, `public/_headers`, `src/components/layout/AppShell.tsx`, `src/main.tsx`, `src/pages/ReceiveReceivedPage.tsx`, `supabase/functions/sessions/handler.ts`, `tests/unit/screens.test.tsx`, `vercel.json`
  - (Additional tracked files appear modified in `git status` due to CRLF/LF line-ending normalization.)
- **Untracked files (15 files):**
  - `public/icons/icon-192.png`, `public/icons/icon-512.png`, `public/icons/icon-maskable-512.png`, `public/icons/icon.svg`
  - `public/manifest.webmanifest`, `public/offline.css`, `public/offline.html`, `public/sw.js`
  - `src/components/common/OfflineBanner.tsx`, `src/hooks/useNetworkStatus.ts`, `src/lib/registerSw.ts`, `src/utils/swPolicy.ts`
  - `tests/e2e/file-drop.spec.ts`, `tests/integration/qa-regressions.test.tsx`, `tests/unit/pwa.test.tsx`
- **CI/CD workflows:** No `.github/workflows/` directory exists in this repository.

### Audit Tooling Availability
| Tool | Status | Impact |
| --- | --- | --- |
| `node` (`C:\Program Files\nodejs\node.exe`) | Available | Ran Vitest, build checks, and isolated verification scripts. |
| `npm` (`C:\Program Files\nodejs\npm.ps1`) | Available | Ran `npm test`, `npm run typecheck`, `npm run lint`, `npm audit`. |
| `git` (`C:\Program Files\Git\cmd\git.exe`) | Available | Audited branch, status, diff, and history. |
| `docker` CLI | Installed, **daemon stopped** | `docker ps` failed (`npipe:////./pipe/dockerDesktopLinuxEngine` not found). Cannot start local Supabase containers. |
| `supabase` CLI | **Missing** | Cannot run `supabase start` or `supabase test db` (pgTAP). |
| `deno` | **Missing** | Cannot execute Edge Function entrypoints (`index.ts`) under native Deno runtime. |
| `psql` | **Missing** | Cannot inspect or test live PostgreSQL schema/policies directly. |

### Verification Commands Executed
| Command | Result | Notes |
| --- | --- | --- |
| `npm test` | **15 passed, 1 skipped (107 passed, 4 skipped)** | `tests/integration/supabase-rls-storage.test.ts` (4 tests) **skipped** (no live Supabase). |
| `npm run typecheck` | **Passed** | `tsc --noEmit` clean for both `tsconfig.app.json` and `tsconfig.node.json`. |
| `npm run lint` | **Passed** | ESLint exited `0`. |
| `npm audit --omit=dev --json` | **0 vulnerabilities** | 43 production dependencies clean. |
| `npm audit --json` | **9 dev-only advisories** | 2 critical, 2 high, 5 moderate (see Section 12). |

---

## 4. Threat Model

### Assets
1. Uploaded files (up to 25 MiB) stored temporarily in private bucket `file-drop-private`.
2. Transferred text, links, and code snippets (up to 20,000 Unicode chars) stored temporarily in PostgreSQL.
3. Session secrets: `receiver_secret`, `sender_secret`, `join_token` (256-bit opaque bearer tokens), and 6-digit collection codes.
4. Server credentials: `SUPABASE_SERVICE_ROLE_KEY` / `SUPABASE_SECRET_KEYS`, `CODE_HMAC_KEY`, `CLEANUP_SECRET`, `IP_HASH_PEPPER`.
5. Availability and Storage quota/billing budget (shared college NAT environments and public endpoints).

### Trust Boundaries
- **Browser ↔ Edge Functions:** Completely untrusted client input; `verify_jwt = false` at gateway so every Edge Function must authenticate opaque bearer tokens or `CLEANUP_SECRET` itself.
- **Phone ↔ Supabase Storage:** Direct `PUT` via signed upload URL; bucket policies/MIME/size caps are the only guardrail until `/complete` runs.
- **Edge Functions ↔ PostgreSQL (`service_role`):** Privileged boundary; RLS is bypassed by `service_role`, so Edge Function logic and atomic RPCs enforce all authorization.
- **Scheduler (`pg_cron` + `pg_net`) ↔ Cleanup Edge Function:** Authenticated via Vault-stored `CLEANUP_SECRET`.
- **Reverse Proxy / CDN ↔ Edge Functions:** Client IP extraction relies on edge-overwritten headers (`cf-connecting-ip`).

### Threat Actors
- **Unauthenticated internet attacker:** Flooding, brute-forcing 6-digit codes, probing endpoints, bypassing quotas.
- **Opportunistic lab neighbor / shoulder-surfer:** Scanning a displayed QR code, guessing a 6-digit code, inspecting shared PC browser history/storage/cache.
- **Malicious sender:** Uploading disguised executables, polyglots, spoofed Unicode filenames, oversized/unverified files, or malicious links/HTML/scripts.
- **Compromised/rogue sender in a valid session:** Attempting receiver-only actions (`GET /download-url`, marking `done`, reading `text_body`, cross-session access).
- **Offline DB dump attacker:** Attempting to recover 6-digit codes or client IPs from `sessions` and `rate_limits`.

---

## 5. Confirmed Vulnerabilities

Findings below were confirmed directly in the working-tree source code and, where noted, reproduced via isolated Node/Vitest checks without modifying repository files.

### Summary Table (Ordered by Severity)

| ID | Severity | Title | Classification | Primary Location |
| --- | --- | --- | --- | --- |
| **F-01** | **HIGH** | Storage quota bypass via unbound signed upload URLs, race-prone cap check, and multi-URL retention on retries | Confirmed | `supabase/functions/sessions/handler.ts`, `supabaseRepository.ts` |
| **F-02** | **HIGH** | Unauthenticated DB reads before rate limiting, unbounded JSON body reads, and high memory amplification on `/complete` | Confirmed | `supabase/functions/sessions/handler.ts`, `validation.ts`, `fileValidation.ts` |
| **F-03** | **HIGH** | Unconditional trust of `cf-connecting-ip` and fail-open empty `IP_HASH_PEPPER` | Confirmed (Deployment-dependent) | `supabase/functions/sessions/clientIp.ts`, `handler.ts`, `index.ts` |
| **F-04** | **MEDIUM** | Cleanup lacks Storage pagination, orphan grace window is bypassed for virtual folders, and list errors are swallowed | Confirmed | `supabase/functions/cleanup/supabaseCleanupRepository.ts`, `cleanupHandler.ts`, `storageCleanup.ts` |
| **F-05** | **MEDIUM** | Naive OOXML substring check, missing Unicode bidi/RLO filename filtering, and unverified stored MIME check | Confirmed | `supabase/functions/sessions/fileValidation.ts`, `src/lib/validation.ts`, `handler.ts` |
| **F-06** | **MEDIUM** | Wildcard `https://*.supabase.co` + localhost in production CSP, and fail-open `ALLOWED_ORIGINS` fallback | Confirmed | `vercel.json`, `public/_headers`, `supabase/functions/sessions/cors.ts` |
| **F-07** | **MEDIUM** | Unvalidated `download_url` / `upload_url` origins on client and embedded userinfo allowed in `isSafeHttpUrl` | Confirmed | `src/pages/ReceiveReceivedPage.tsx`, `src/services/sessionsApi.ts`, `src/utils/safeLinks.ts`, `textValidation.ts` |
| **F-08** | **MEDIUM** | `awaiting_approval` omitted from `count_active_sessions()` and abandoned claims lock sessions on client reset | Confirmed | `supabase/migrations/20261225000007_abuse_limits.sql`, `20261225000009_code_collection_flow.sql`, `src/pages/CollectCodePage.tsx` |
| **F-09** | **LOW** | Service worker caches `/` and `/index.html` cache-first with static `CACHE_NAME` | Confirmed | `public/sw.js` |
| **F-10** | **LOW** | Early length return in `constantTimeEqual` leaks `CLEANUP_SECRET` length; `pg_cron` job scheduled without Vault check | Confirmed | `supabase/functions/sessions/crypto.ts`, `20261225000006_schedule_cleanup_cron.sql` |
| **F-11** | **LOW** | Preview/debug routes exposed in production, loose `/sessions` route matching, and wrong redirect role on reject failure | Confirmed | `src/app/App.tsx`, `src/components/layout/AppShell.tsx`, `validation.ts`, `src/pages/SendCodePage.tsx` |
| **F-12** | **LOW** | Nine development-only npm dependency advisories (0 runtime advisories) | Confirmed | `package.json` / `package-lock.json` |

---

### F-01 — [HIGH] Storage Quota Bypass via Unbound Signed Upload URLs, Race-Prone Cap Check, and Multi-URL Retention

- **Root cause:**
  1. `createSignedUploadUrl` ignores `_contentType` and issues Supabase signed upload URLs (`upsert: false`) without binding the permitted file size to `meta.fileSize`.
  2. `POST /sessions/:id/upload-url` checks `getActiveStorageBytes()` without holding a lock or atomically reserving bytes; concurrent requests can all pass the cap simultaneously.
  3. `get_active_storage_bytes()` sums DB-declared `sessions.file_size` only, ignoring actual Storage object sizes, unverified uploads, late uploads, and orphans.
  4. On upload retry (`uploading -> uploading`), the handler writes a *new* random object path and calls `removeObjects([previous_file_path])` *before* the sender has used the prior signed URL. The sender retains every previously issued signed upload URL (up to 10 per 10-minute window per session), each allowing a direct upload up to the 25 MiB bucket limit.
- **Affected files & exact locations:**
  - `supabase/functions/sessions/supabaseRepository.ts` lines `290–302` (`createSignedUploadUrl`)
  - `supabase/functions/sessions/handler.ts` lines `1138–1225` (`POST /sessions/:id/upload-url`)
  - `supabase/migrations/20261225000003_create_atomic_functions.sql` lines `466–476` (`get_active_storage_bytes`)
- **Attack scenario:**
  - An authorized sender (or attacker creating sessions via `POST /sessions/code`) calls `POST /sessions/:id/upload-url` declaring `file_size: 1` (passing `GLOBAL_STORAGE_CAP_BYTES`), receives a valid signed upload URL, and repeats 10 times in one window. Because `removeObjects` runs on paths that do not exist yet, all 10 signed upload URLs remain valid (~2 hours per Supabase Storage defaults). Uploading 25 MiB to each URL deposits 250 MiB per session without ever calling `/complete` — far exceeding declared bytes and persisting until expiry + cleanup cron runs.
- **Impact:** Storage exhaustion, bypassing `GLOBAL_STORAGE_CAP_BYTES`, increased Supabase egress/storage cost, and temporary retention of unverified objects. (Does **not** expose other users' files.)
- **Remediation:**
  1. Reuse the existing `file_path` (or limit signed URL issuance per session, e.g., max 3 retries) and track *all* issued object keys for the session (or revoke/deny after a single upload attempt).
  2. Perform an atomic capacity check/reservation inside PostgreSQL (advisory lock or counter table) rather than a racy read-then-update.
  3. Account for actual Storage usage (e.g., cached metric from cleanup reconciliation) in cap enforcement.
  4. Verify whether Supabase Storage supports shorter custom TTLs for signed upload URLs in the deployed version.
- **Regression test:** Add integration test issuing multiple upload URLs in a single session (and concurrently across sessions) verifying strict cap enforcement and tracking/deletion of every issued object path upon close/expiry.

---

### F-02 — [HIGH] Unauthenticated DB Reads Before Rate Limiting, Unbounded JSON Reads, and Memory Amplification on `/complete`

- **Root cause:**
  1. On all 7 session-scoped routes (`GET /sessions/:id`, `POST /text`, `POST /approve`, `POST /upload-url`, `POST /complete`, `GET /download-url`, `DELETE /sessions/:id`), the handler parses the Bearer token, hashes it with SHA-256, and executes `config.repository.getSessionById(sessionId)` **before** checking per-IP rate limits.
  2. `parseOptionalJson()` calls `await request.text()` with no maximum byte size on `POST /sessions`, `POST /sessions/claim`, `POST /sessions/:id/join`, `POST /sessions/:id/upload-url`, and `POST /sessions/:id/approve`. (Only `POST /sessions/:id/text` enforces `MAX_TEXT_BODY_BYTES = 128 KiB`.)
  3. `POST /sessions/:id/complete` downloads up to 25 MiB into memory (`Uint8Array`), then decodes the full buffer as a string (`new TextDecoder('latin1').decode(bytes)` for OOXML or `utf-8` for text/code). Concurrent 25 MiB completions multiply RAM pressure per Edge Function worker.
- **Affected files & exact locations:**
  - `supabase/functions/sessions/handler.ts` lines `609–689` (shared auth & DB fetch prior to route-level rate limiting), lines `318–326`, `431–444`, `506–515`, `1027`, `1115`
  - `supabase/functions/sessions/validation.ts` lines `31–44` (`parseOptionalJson`)
  - `supabase/functions/sessions/fileValidation.ts` lines `241`, `403`
- **Attack scenario:**
  - An unauthenticated attacker sends high-rate requests to `GET /sessions/<random-uuid>` with a dummy 32-character Bearer token. Every request executes a `service_role` PostgreSQL query and returns `404` without hitting any rate limiter, consuming DB connections/CPU. Sending oversized JSON payloads to `POST /sessions` or `POST /sessions/claim` can exhaust Edge Function worker memory before validation runs.
- **Impact:** Denial of service (database query amplification, Edge Function worker OOM crashes), degrading legitimate transfers across all users.
- **Remediation:**
  1. Enforce a per-IP rate limit (e.g., coarse global/IP edge bucket) **before** calling `getSessionById()`.
  2. Enforce a strict maximum body size (e.g., 16 KiB) in `parseOptionalJson()` for metadata/auth endpoints (check both `Content-Length` and actual streamed/read bytes).
  3. For `/complete`, prefer streaming or bounded prefix/header inspection (reading first few KiB for PDF/PNG/JPEG/executables and streaming ZIP central directory parsing rather than allocating full-file strings).
- **Regression test:** Unit/integration tests verifying (a) repeated unauthenticated `GET /sessions/:random-uuid` triggers `429` before `getSessionById` is called past limit, and (b) oversized JSON body (>16 KiB) on `/sessions` and `/sessions/claim` returns `413` before parsing.

---

### F-03 — [HIGH] Unconditional Trust of `cf-connecting-ip` and Fail-Open Empty `IP_HASH_PEPPER`

- **Root cause:**
  1. `resolveClientIp()` unconditionally trusts `cf-connecting-ip` with no configuration flag confirming requests actually pass through Cloudflare/Supabase's managed edge.
  2. `IP_HASH_PEPPER` defaults to `''` without failing closed if unset or weak.
  3. `IPV6_RE` (`/^[0-9a-fA-F:]{2,45}$/`) accepts syntactically invalid strings like `:::::` or `a::b::c` (reproduced in Node).
- **Affected files & exact locations:**
  - `supabase/functions/sessions/clientIp.ts` lines `2`, `33–36`
  - `supabase/functions/sessions/handler.ts` line `255` (`const ipHashPepper = config.ipHashPepper ?? '';`)
  - `supabase/functions/sessions/index.ts` line `50`
- **Reproducibility (verified in Node):**
  - `IPV6_RE.test(":::::")` → `true`
  - `IPV6_RE.test("a::b::c")` → `true`
  - Unsalted empty-pepper hash `SHA-256(":127.0.0.1")` produces a deterministic 64-hex-char digest trivially reversible across all ~4.3 billion IPv4 addresses.
- **Attack scenario:**
  - In any non-Cloudflare deployment (self-hosted Supabase, direct reverse proxy, local testing behind proxy), an attacker varies `cf-connecting-ip` on every request to bypass *all* per-IP rate limits (session creation flooding, join flooding, download flooding, and 6-digit code brute-forcing — constrained only by `global:code_claims = 100/10m`).
  - If `IP_HASH_PEPPER` is forgotten in production, any future leak of `rate_limits` immediately exposes raw client IPv4 addresses.
- **Impact:** Complete bypass of per-IP rate limiting (if deployed outside Cloudflare edge); loss of IP pseudonymization privacy guarantee if `IP_HASH_PEPPER` is unset.
- **Remediation:**
  1. Gate `cf-connecting-ip` behind an explicit env flag (e.g., `TRUST_CF_CONNECTING_IP=true` only when verified behind Supabase/Cloudflare managed edge).
  2. Fail closed (`503` or startup throw) in production when `IP_HASH_PEPPER` is missing or shorter than 32 characters (mirroring `CODE_HMAC_KEY` and `CLEANUP_SECRET`).
  3. Replace loose `IPV6_RE` with a strict parser/validator (e.g., validating IPv4/IPv6 syntax accurately via standard library or strict regex).
- **Regression test:** Verify `createSessionsHandler` fails closed when `IP_HASH_PEPPER` is missing in production mode, ignores spoofed `cf-connecting-ip` when disabled, and rejects malformed IPv6 strings like `:::::`.

---

### F-04 — [MEDIUM] Cleanup Lacks Pagination, Virtual Folder Grace Window Is Bypassed, and List Errors Are Swallowed

- **Root cause:**
  1. `listTopLevelEntries()` calls `.list('', { limit: 1000 })` with no offset pagination, and `listSessionObjects()` calls `.list(sessionId, { limit: 100 })` with no pagination.
  2. `cleanupHandler.ts` checks `folderEntry?.createdAt` to apply the 15-minute orphan grace window. In real Supabase Storage, virtual folders (`item.id === null`) always have `created_at: null`, so `folderCreatedMs` evaluates to `0` and `now.getTime() - 0 >= orphanGraceMs` is **always true** — disabling the grace period. (The unit test mock in `tests/integration/cleanup-lifecycle.test.ts` sets `createdAt` on folders, masking this bug.)
  3. `purgeSessionStorageObjects()` catches and ignores `storage.listSessionObjects()` errors. If listing fails during `DELETE /sessions/:id` while late objects exist under `<sessionId>/`, `handler.ts` still calls `markStorageDeleted(sessionId)` and returns `file_deleted: true, deletion_status: 'deleted'`.
- **Affected files & exact locations:**
  - `supabase/functions/cleanup/supabaseCleanupRepository.ts` lines `76–93`
  - `supabase/functions/cleanup/cleanupHandler.ts` lines `191–195`
  - `supabase/functions/sessions/storageCleanup.ts` lines `24–26`
  - `supabase/functions/sessions/handler.ts` lines `1625–1635`, `1740–1751`
- **Attack scenario / failure mode:**
  - Creating >1,000 top-level folders (or >100 objects inside one session prefix) causes objects past page 1 to evade cleanup indefinitely.
  - A transient Storage `list()` error during `DELETE /sessions/:id` causes the UI to display *"File deleted from the server"* even if a late-uploaded file remains in Storage until the next cleanup run.
- **Impact:** Persistent orphaned/expired files beyond retention promises; false deletion confirmation to users.
- **Remediation:**
  1. Loop pagination with `offset` (or cursor) in both `listTopLevelEntries` and `listSessionObjects` until fewer than `limit` items are returned.
  2. For orphan folders, inspect each child object's actual `created_at` (returned by `list(folderId)`) rather than the virtual folder's `null` timestamp.
  3. Track `listSucceeded` in `purgeSessionStorageObjects` and return `pending_cleanup` (without calling `markStorageDeleted`) if listing fails.
- **Regression test:** Update `cleanup-lifecycle.test.ts` to test `createdAt: null` on virtual folders, >1,000 folders / >100 objects pagination, and `listSessionObjects` failure returning `pending_cleanup`.

---

### F-05 — [MEDIUM] Naive OOXML Substring Check, Missing Unicode Bidi/RLO Filtering, and Unverified Stored MIME Check

- **Root cause:**
  1. For `docx`/`pptx`/`xlsx`, `inspectUploadedBytes()` checks only `PK\x03\x04` at offset 0 and whether `'word/'` (or `'ppt/'`/`'xl/'`) and `'[Content_Types].xml'` appear *anywhere* in the raw file decoded as Latin-1. It does not parse the ZIP central directory or validate OOXML XML structure.
  2. `CONTROL_CHAR_RE` (`[\u0000-\u001F\u007F]`) misses Unicode bidirectional override controls (`U+202A`–`U+202E`, `U+2066`–`U+2069`, `U+200E`, `U+200F`) and C1 controls (`U+0080`–`U+009F`).
  3. `POST /sessions/:id/complete` passes `session.mime_type` (from DB) to `inspectUploadedBytes()` instead of validating the actual `metadata.mimeType` reported by Supabase Storage.
- **Affected files & exact locations:**
  - `supabase/functions/sessions/fileValidation.ts` lines `53`, `345–360`
  - `src/lib/validation.ts` line `45`
  - `supabase/functions/sessions/handler.ts` lines `1353–1361`
- **Reproducibility (verified in Node):**
  - Crafted buffer `[0x50, 0x4b, 0x03, 0x04] + "NOT_A_REAL_DOCX word/ [Content_Types].xml MZ_payload"` passed all three OOXML checks (`startsWith PK0304: true`, `has word/: true`, `has [Content_Types].xml: true`).
  - `CONTROL_CHAR_RE.test("report\u202Efdp.txt")` → `false`; `U+0085` → `false`; `U+200F` → `false`.
- **Attack scenario:**
  - A malicious sender uploads `report\u202Efdp.txt` (renders visually in many UIs/file explorers as `reporttxt.pdf`) or a fake ZIP/polyglot containing arbitrary bytes plus the strings `word/` and `[Content_Types].xml`.
- **Impact:** Misleading filenames (social engineering on lab PCs) and weakened content validation for Office documents.
- **Remediation:**
  1. Strip or reject Unicode bidi override chars (`\u200E`, `\u200F`, `\u202A-\u202E`, `\u2066-\u2069`) and C1 controls (`\u0080-\u009F`) in both server and client filename validators.
  2. Parse the actual ZIP central directory (bounded entry count / no decompression) to confirm genuine OOXML entries (`[Content_Types].xml` and `word/document.xml`, `ppt/presentation.xml`, or `xl/workbook.xml`).
  3. Verify `metadata.mimeType` (when returned by Storage) matches the expected MIME allowlist for the extension inside `/complete`.
- **Important limitation notice:** Even improved signature/ZIP-directory checks **do not prove a file is harmless**. They do **not** detect PDF JavaScript/`/OpenAction`/`/Launch`, Office macros/external template links, zip-bombs, arbitrary polyglots, or malware. Only sandboxed antivirus scanning or format re-encoding can reduce those risks.
- **Regression test:** Add tests rejecting filenames containing `\u202E` and `\u0085`, rejecting non-ZIP/fake-marker `.docx` buffers, and rejecting mismatched `metadata.mimeType`.

---

### F-06 — [MEDIUM] Wildcard `https://*.supabase.co` + Localhost in Production CSP, and Fail-Open `ALLOWED_ORIGINS`

- **Root cause:**
  1. Both `vercel.json` and `public/_headers` configure `connect-src 'self' https://*.supabase.co http://127.0.0.1:54321 http://localhost:54321`.
  2. `parseAllowedOrigins()` silently falls back to `DEFAULT_DEV_ORIGINS` (`http://localhost:5173`, `http://127.0.0.1:5173`, etc.) when `ALLOWED_ORIGINS` is unset or all entries fail URL parsing.
- **Affected files & exact locations:**
  - `vercel.json` line `8`
  - `public/_headers` line `2`
  - `supabase/functions/sessions/cors.ts` lines `1–27`
- **Attack scenario:**
  - If an XSS or dependency compromise ever occurs, `connect-src https://*.supabase.co` allows exfiltrating session secrets directly to any attacker-owned Supabase project. Leaving localhost origins in production headers unnecessarily widens `connect-src`.
  - If `ALLOWED_ORIGINS` has a typo in production, CORS silently allows localhost origins instead of rejecting unexpected origins.
- **Impact:** Weakened defense-in-depth CSP exfiltration protection and unintended CORS exposure in misconfigured deployments.
- **Remediation:**
  1. Replace `https://*.supabase.co` with the exact production project origin (`https://<project-ref>.supabase.co`) and remove localhost origins from production `vercel.json` / `public/_headers`.
  2. Remove automatic localhost fallback in production (fail closed with empty allowlist unless `ENVIRONMENT=development` or explicit dev origins are supplied).
- **Regression test:** Unit test verifying `parseAllowedOrigins('')` fails closed in production mode; deployment smoke test asserting exact CSP header.

---

### F-07 — [MEDIUM] Unvalidated `download_url` / `upload_url` Origins on Client and Embedded Userinfo in `isSafeHttpUrl`

- **Root cause:**
  1. `ReceiveReceivedPage.tsx` assigns `result.download_url` directly to `<a href={result.download_url}>` and calls `.click()` without checking protocol (`https:`) or matching `VITE_SUPABASE_URL` origin. `uploadFileDirect()` similarly sends `PUT` to `signed.upload_url` without origin validation.
  2. `isSafeHttpUrl()` (both client and server) checks only `parsed.protocol === 'http:' || parsed.protocol === 'https:'`, allowing URLs with embedded userinfo (confirmed in Node: `https://classroom.google.com@evil.example/login` returns `true`).
- **Affected files & exact locations:**
  - `src/pages/ReceiveReceivedPage.tsx` lines `124–130`
  - `src/services/sessionsApi.ts` lines `485–555` (`uploadFileDirect`)
  - `src/utils/safeLinks.ts` lines `12–23`
  - `supabase/functions/sessions/textValidation.ts` lines `28–39`
- **Attack scenario:**
  - A malicious sender sends `https://classroom.google.com@evil.example/login` via the Link transfer feature; users skimming the left side of the URL may trust it as Google Classroom.
  - If the API response is ever tampered with (e.g., misconfigured `VITE_API_BASE_URL` or proxy compromise), `ReceiveReceivedPage` could trigger navigation to an arbitrary URL scheme or untrusted host.
- **Impact:** Phishing/visual origin spoofing in link transfers; defense-in-depth gap for signed Storage URLs.
- **Remediation:**
  1. Reject URLs with `parsed.username !== '' || parsed.password !== ''` in `isSafeHttpUrl` (both client and server), and consider warning users or displaying the extracted `hostname` prominently beside clickable links.
  2. Validate `download_url` and `upload_url` against `new URL(runtime.config.supabaseUrl).origin` and require `https:` (outside localhost dev) before using them.
- **Regression test:** Verify `isSafeHttpUrl` rejects userinfo URLs (`https://a@b.example`) and `ReceiveReceivedPage` rejects non-HTTPS/unexpected-origin `download_url`.

---

### F-08 — [MEDIUM] `awaiting_approval` Omitted from `count_active_sessions()` and Abandoned Client Claim Locks Session

- **Root cause:**
  1. Migration `009` added status `'awaiting_approval'`, but `count_active_sessions()` (migration `007`) was not updated and counts only `('waiting', 'joined', 'uploading', 'ready')`.
  2. In `CollectCodePage.tsx`, clicking *"Enter a different code"* while in `awaiting_approval` clears local `sessionStorage` only and never notifies the server, leaving the session locked in `awaiting_approval` until the 2-minute claim timeout expires (and keeping the phone stuck on *"Approve this computer?"*).
  3. Note on `009_code_collection_flow.sql` line `552`: In `code` flow, the sender can call `DELETE /sessions/:id` to cancel even *after* approving a claim (`status = 'ready'`, `receiver_hash IS NOT NULL`), unlike QR flow. Confirm this is intentional revocation behavior.
- **Affected files & exact locations:**
  - `supabase/migrations/20261225000007_abuse_limits.sql` line `14`
  - `supabase/migrations/20261225000009_code_collection_flow.sql` line `552`
  - `src/pages/CollectCodePage.tsx` lines `136–141`
- **Impact:** Active `awaiting_approval` sessions bypass `MAX_ACTIVE_SESSIONS`; minor denial-of-usability/state desync when a PC user clicks *"Enter a different code"*.
- **Remediation:**
  1. Add a new migration updating `count_active_sessions()` to include `'awaiting_approval'` (checking both `expires_at > now()` and `claim_expires_at > now()`).
  2. Optionally allow the pending claimant to call `DELETE /sessions/:id` to abort/reject their own unapproved claim (or clearly warn that cancelling requires waiting up to 2 minutes or rejecting on the phone).
- **Regression test:** pgTAP test verifying `count_active_sessions()` includes unexpired `awaiting_approval` rows.

---

### F-09 — [LOW] Service Worker Cache-First `/` and `/index.html` Staleness Risk

- **Root cause:** `public/sw.js` hardcodes `CACHE_NAME = 'file-drop-shell-v1'` and serves cached `/` and `/index.html` using cache-first with no background revalidation.
- **Affected file & location:** `public/sw.js` lines `11`, `122–134`
- **Impact:** Returning users could receive stale HTML pointing to removed hashed JS/CSS chunks after a security update or deployment unless `CACHE_NAME` is manually bumped. (No secret/data leakage confirmed — SW strictly excludes API calls, `Authorization` headers, query strings, sensitive routes, cross-origin URLs, and `no-store`/`private` responses.)
- **Remediation:** Switch `/` and `/index.html` to network-first (falling back to `/offline.html`), or automate `CACHE_NAME` versioning at build time.

---

### F-10 — [LOW] `constantTimeEqual` Length Leak for `CLEANUP_SECRET` and Unchecked Vault Job Registration

- **Root cause:**
  1. `constantTimeEqual()` returns `false` immediately when `aBytes.length !== bBytes.length`. For fixed-length 64-hex-char SHA-256/HMAC digests this leaks nothing, but `cleanupHandler.ts` calls it on raw `CLEANUP_SECRET`, leaking exact secret length via timing.
  2. `20261225000006_schedule_cleanup_cron.sql` schedules the `pg_cron` job whenever `pg_cron`, `pg_net`, and `vault.decrypted_secrets` exist, without checking that `file_drop_cleanup_url` and `file_drop_cleanup_secret` rows exist in Vault.
- **Affected files & locations:**
  - `supabase/functions/sessions/crypto.ts` lines `95–97`
  - `supabase/functions/cleanup/cleanupHandler.ts` line `69`
  - `supabase/migrations/20261225000006_schedule_cleanup_cron.sql` lines `79–90`
- **Remediation:** Hash both `provided` and `expectedSecret` with SHA-256 before calling `constantTimeEqual()` in `cleanupHandler.ts`. Guard the `net.http_post` call with `WHERE url IS NOT NULL AND secret IS NOT NULL` (or verify Vault secrets exist).

---

### F-11 — [LOW] Preview Routes Exposed in Production, Loose Route Prefix Matching, and Reject-Failure Redirect Role Bug

- **Root cause:**
  1. `/states`, `/receive/connected`, and `/error` preview switcher buttons ship unconditionally in production builds (`src/app/App.tsx`, `src/components/layout/AppShell.tsx`).
  2. `parseSessionsRoute()` uses `pathname.indexOf('/sessions')` instead of anchoring the route prefix, allowing paths like `/foo/sessions/code` or `/sessions-extra` to be parsed unexpectedly (confirmed in Node: `{"segments":["code"]}` and `{"segments":["-extra"]}`).
  3. In `SendCodePage.tsx` line `185`, when rejecting a claim returns `file_deleted === false`, the phone navigates to `/finished?role=receiver&deletion=pending` instead of `role=sender` (showing receiver-oriented copy and Retry Deletion button without receiver credentials).
- **Affected files & locations:**
  - `src/app/App.tsx` lines `20–23`, `32`
  - `src/components/layout/AppShell.tsx` line `63`
  - `supabase/functions/sessions/validation.ts` lines `66–69`
  - `src/pages/SendCodePage.tsx` line `185`
- **Remediation:** Gate `/states` and preview controls behind `import.meta.env.DEV`, anchor `parseSessionsRoute` strictly to `^(?:/functions/v1)?/sessions(?:/|$)`, and fix `role=sender` in `SendCodePage.tsx`.

---

### F-12 — [LOW] Development-Only Dependency Advisories (9 Total, 0 Runtime)

- Full individual breakdown is documented in **Section 12**. All 9 advisories exist solely in `devDependencies` (Vitest/jsdom test tooling) and are not shipped in the production browser bundle.

---

## 6. Potential Vulnerabilities (Require Live Verification)

These could not be confirmed or ruled out without a running Supabase instance, real Storage service, and production hosting headers:

1. **Supabase Signed Upload URL Reuse / Overwrite Semantics:** `createSignedUploadUrl(path, { upsert: false })` relies on Supabase Storage enforcing `upsert: false` and ~2-hour expiry. Must be verified live against the target Supabase version (including whether reusing an already-uploaded signed URL fails with `409` and whether `Content-Type` spoofing outside the declared extension MIME is rejected).
2. **Unicode `Content-Disposition` Filename Encoding:** `createSignedDownloadUrl` passes `{ download: downloadFilename }` to `@supabase/supabase-js`. Confirm live that non-ASCII characters and spaces generate valid RFC 5987 `filename*=` headers with forced `attachment` disposition across Chrome, Firefox, Safari, and Edge.
3. **Edge Function `verify_jwt = false` + Gateway Headers:** Confirm on deployed Supabase Edge Functions that `cf-connecting-ip` is indeed always overwritten by Cloudflare and cannot be injected via alternate paths or custom domains.
4. **`pg_cron` + `pg_net` Cleanup Reliability:** Verify live that Vault secrets are provisioned, the every-minute cron runs without HTTP timeout/auth failures, and expired/late files are actually purged within ~1 minute.
5. **PostgREST `.or(...)` Filter Parsing in `expireSessionIfOverdue`:** `supabaseRepository.ts` line `246` builds `.or(\`expires_at.lte.${iso},claim_expires_at.lte.${iso}\`)` using Edge Function clock time. Verify live with PostgREST and prefer calling the `expire_overdue_sessions` / an atomic RPC instead.
6. **Direct Browser Access via `VITE_SUPABASE_ANON_KEY`:** Verify live (with `supabase-rls-storage.test.ts` and `pgTAP`) that `anon` and `authenticated` cannot query `sessions`, `rate_limits`, call custom RPCs, or list/download from `file-drop-private`.
7. **Concurrent `join_session` / `claim_code_session` / `decide_code_claim` under Real PostgreSQL MVCC:** Unit test mocks run single-threaded in JS; true PostgreSQL `FOR UPDATE` / `SKIP LOCKED` row-locking semantics must be verified against real Postgres.

---

## 7. Informational Observations

- **I-01 — Local `.env` Secret Check (Safe Handling):** `.env` exists locally and is properly listed in `.gitignore`. Git history contains **zero** real committed secrets (only a doc placeholder comment `sb_secret_...` in `supabaseRepository.ts`). `dist/assets/index-50syebG8.js` contains the publishable anon key (`sb_publishable_...`, expected) and localhost URL, and does **not** contain the `.env` `SUPABASE_SERVICE_ROLE_KEY`. Note: `.env` currently holds a real-format `SUPABASE_SERVICE_ROLE_KEY` (`sb_secret_` prefix, 41 chars — value intentionally omitted). Keep `.env` strictly local and rotate immediately if ever shared or exposed.
- **I-02 — Repository Hygiene:** `README.md` line `5` is stale (*"Application features are not implemented yet."*). No `.github/workflows/` CI checks exist yet. Consider adding CI for `typecheck`, `lint`, `npm test`, `npm run build`, and `supabase test db`.
- **I-03 — Indefinite Retention of Closed Session Metadata:** Closed `sessions` rows (`done`, `expired`, `cancelled`) have file/text/code fields scrubbed, but rows themselves (including `receiver_hash`, `sender_hash`, `created_at`, `completed_at`) are never deleted by `cleanup`. Consider purging closed rows after a short retention window (e.g., 24 hours) for data minimization.
- **I-04 — `SendCodePage` Ephemeral State on Reload:** Unlike `SendComposePage` and `ReceiveWaitingPage`, `SendCodePage` stores `active` only in React memory. Refreshing the phone loses `sender_secret` and abandons the session until 10m expiry.
- **I-05 — Double Extensions:** Filenames such as `invoice.exe.pdf` pass validation if magic bytes match `%PDF-`. Consider keeping current behavior (harmless as `.pdf` attachment) or flagging visually if desired.
- **I-06 — `sessions_active_expires_at_idx` Index Gap:** Partial index covers `('waiting', 'joined', 'uploading', 'ready')` but omits `'awaiting_approval'` (though `sessions_approval_timeout_idx` indexes `claim_expires_at`).
- **I-07 — `PrivacyPage.tsx` `mailto:` Link:** Uses build-time `VITE_CONTACT_EMAIL` (not user input); no runtime injection vector.

---

## 8. Evidence and Reproduction Notes (Defensive Verification)

All checks were executed locally against repository files or isolated Node commands without altering project files or hitting production:

1. **Git state & secret scan:** `git status`, `git diff`, `git ls-files .env` (empty — untracked/ignored), `git log --all -p` secret pattern scan (only JSDoc placeholder matched), and `dist/assets/index-50syebG8.js` substring check (`Actual .env service key present in dist: False`).
2. **OOXML substring check (F-05):** Confirmed via inline Node test that `[0x50, 0x4b, 0x03, 0x04] + "NOT_A_REAL_DOCX word/ [Content_Types].xml MZ_payload"` satisfies all three checks used in `fileValidation.ts`.
3. **Unicode bidi/control check (F-05):** Confirmed via inline Node test that `CONTROL_CHAR_RE` returns `false` for `U+202E` (RLO), `U+0085` (NEL), and `U+200F` (RLM).
4. **IPv6 regex check (F-03):** Confirmed via inline Node test that `IPV6_RE` accepts `:::::` and `a::b::c`.
5. **Userinfo URL check (F-07):** Confirmed via inline Node test that `isSafeHttpUrl('https://classroom.google.com@evil.example/login')` returns `true` (while `javascript:`, `JaVaScRiPt:`, and `data:` properly return `false`).
6. **Route matching check (F-11):** Confirmed via inline Node test that `indexOf('/sessions')` parses `/foo/sessions/code` as `["code"]` and `/sessions-extra` as `["-extra"]`.
7. **Automated suite:** `npm test` executed — 15 suites passed (107 tests), 1 suite skipped (`supabase-rls-storage.test.ts`, 4 tests). `npm run typecheck` and `npm run lint` both passed cleanly.

---

## 9. Database and Storage Security Assessment

### Strong Controls Verified in SQL (`001`–`009`)
- `ENABLE ROW LEVEL SECURITY` and `FORCE ROW LEVEL SECURITY` on both `public.sessions` and `public.rate_limits`.
- Zero `CREATE POLICY` statements for `anon` or `authenticated` on `sessions`, `rate_limits`, or `storage.objects`.
- Explicit `REVOKE ALL` from `PUBLIC`, `anon`, and `authenticated` on tables and every custom function; `GRANT` strictly to `service_role`.
- Every `SECURITY DEFINER` function explicitly pins `SET search_path = public, pg_temp`.
- No dynamic SQL (`EXECUTE`) or string interpolation — SQL injection is not possible via RPCs.
- Strict DB `CHECK` constraints: 64-char lowercase hex digests, UUID-only `file_path` (`<session-uuid>/<object-uuid>`), safe `file_name` regex, 25 MiB size limit, MIME allowlist excluding `application/octet-stream`/`text/html`/`image/svg+xml`, single payload type (file OR text), expiry bounds (15 min QR / 25 min code), `claim_attempts BETWEEN 0 AND 1`, and post-delete metadata scrubbing invariant.
- Unique indexes on `receiver_hash`, partial `join_hash`, and partial `code_hash`.
- `20261225000005_disable_zip_by_default.sql` disables ZIP at bucket layer.
- `file-drop-private` configured with `public = false` and `file_size_limit = 26214400`.

### Gaps Identified
- `count_active_sessions()` omits `'awaiting_approval'` (**F-08**).
- `expireSessionIfOverdue` in JS repo does not set `storage_deleted_at = now()` when `file_path IS NULL` (unlike SQL `expire_overdue_sessions`).
- Closed rows accumulate indefinitely without purge (**I-03**).
- `pg_cron` job scheduled unconditionally without Vault secret existence guard (**F-10**).
- Storage signed upload URLs are unbound in size (**F-01**); cleanup lacks pagination and virtual folder grace-period handling (**F-04**).

---

## 10. Authentication and Authorization Assessment

| Check | Status | Notes |
| --- | --- | --- |
| Receiver downloads only own session file | **Pass (design)** | `download-url` requires `receiver_hash` match and `status = 'ready'`. |
| Sender cannot gain receiver privileges | **Pass (design)** | `download-url` returns `403` for sender; `GET /sessions/:id` hides `text_body` from sender; `done` transition forbidden for sender. |
| Cross-session token reuse blocked | **Pass (design)** | Every lookup is scoped to `route.sessionId` and compares stored hash for *that* row. |
| Session ID alone never grants access | **Pass (design)** | Missing/invalid Bearer token always returns `401`. |
| QR one-time join enforced | **Pass (design)** | `FOR UPDATE` lock + `status = 'waiting'` check + `join_hash = NULL` on join/expire. |
| QR token kept out of query/history/referrer | **Pass** | Token placed strictly after `#`, immediately stripped via `window.history.replaceState`, `Referrer-Policy: no-referrer` set in HTML/headers/fetch. |
| 6-digit code entropy & HMAC | **Pass** | Rejection-sampled CSPRNG (`4,294,000,000` bound); keyed `HMAC-SHA-256`; fails closed if `CODE_HMAC_KEY < 32` chars. |
| Pre-approval download / metadata blocked | **Pass (design)** | `pendingClaimant` allowed only on `GET /sessions/:id` with `file: null`, `text_body: null`, `can_download: false`; `/download-url` returns `401`. |
| Rejection & timeout invalidate and delete | **Pass (design)** | Atomic `decide_code_claim` cancels/expires, wipes hashes/text, and triggers Storage deletion (falls back to `pending_cleanup` on Storage error). |
| Pre-auth rate limiting on session endpoints | **Fail (F-02)** | `getSessionById` runs before rate limiting. |
| `cf-connecting-ip` trust & `IP_HASH_PEPPER` | **Fail (F-03)** | Unconditional edge header trust; empty pepper allowed. |

---

## 11. PWA and Frontend Security Assessment

### Verified Positive Controls
- **Service worker (`public/sw.js`):** Caches only same-origin static shell URLs (`/` through `/icons/*` and `/assets/*`). Explicitly bypasses `POST`/`PUT`/`DELETE`, `Authorization` headers, cross-origin URLs, query strings, `/functions/`, `/rest/`, `/storage/`, `/auth/`, `/api/`, and sensitive routes (`/receive`, `/send`, `/collect`, `/finished`, `/error`). Rejects `no-store`, `private`, non-OK, and non-`basic` responses. Navigation requests are network-first and never cached; offline fallback serves `/offline.html`.
- **Browser storage:** Zero `localStorage` usage. Only `filedrop:receiver` and `filedrop:sender` are stored in tab-scoped `sessionStorage`. One-time `joinToken` is kept strictly in React memory (`useState`) and cleared once a phone joins.
- **XSS / DOM Injection:** Zero `dangerouslySetInnerHTML`, `innerHTML`, `outerHTML`, `document.write`, `eval`, or `new Function`. `QrCode` renders PNG `data:` URLs via `<img>`. `ProgressBar` uses native `<progress>` with zero inline `style` attributes. Text/code transfers render safely as React text nodes. External links use `rel="noopener noreferrer nofollow"`.
- **Security Headers (`vercel.json` & `public/_headers`):** `HSTS`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY`, restrictive `Permissions-Policy`, `worker-src 'self'`, `object-src 'none'`, `frame-ancestors 'none'`, `Cache-Control: no-store` on `/receive*`, `/send*`, `/collect*`, `/finished*`, and `no-cache, no-store, must-revalidate` on `/sw.js`.
- **Offline UX:** Clear offline banner and `/offline.html` fallback; never fakes completed transfers while offline.

### Weaknesses Found
- Production CSP includes `https://*.supabase.co` and localhost dev origins (**F-06**).
- `download_url` and `upload_url` origins are not validated client-side (**F-07**).
- `isSafeHttpUrl` permits embedded userinfo phishing URLs (**F-07**).
- Cache-first `/` and `/index.html` with static `CACHE_NAME` (**F-09**).
- Preview/debug routes exposed in production (**F-11**).

---

## 12. Dependency Audit

`npm audit --omit=dev --json` reported **0 vulnerabilities** across all 43 production dependencies (`lucide-react`, `qrcode`, `react`, `react-dom`, `react-router-dom`).

`npm audit --json` reported **9 development-only advisories** (all within test/coverage tooling; none are bundled into `dist/`):

| # | Package | Severity | Direct? | Advisory / Details | Fix Available |
| --- | --- | --- | --- | --- | --- |
| 1 | `vitest` | **Critical** | Yes (`dev`) | Via `@vitest/mocker`, `tinypool`, and `GHSA-82fw-gwwq-j7x9` (Path Traversal / Arbitrary File Read via redirect mock, CVSS 5.9). | `vitest@5.1.2` (major) |
| 2 | `tinypool` | **Critical** | No (via `vitest`) | `GHSA-5gmw-xhrv-c9v3` (Prototype Pollution gadget to RCE in worker options) and `GHSA-85c8-ppgw-ccpr` (Prototype Pollution gadget to RCE in `run()` options). | `vitest@5.1.2` (major) |
| 3 | `jsdom` | **High** | Yes (`dev`) | Via `parse5`. | `jsdom@31.3.0` (major) |
| 4 | `parse5` | **High** | No (via `jsdom`) | `GHSA-wp8c-jm64-5g84` (DoS via incorrect low-surrogate pairing, CVSS 7.5). | `jsdom@31.3.0` (major) |
| 5 | `@vitest/coverage-v8` | **Moderate** | Yes (`dev`) | Via `test-exclude` and `vitest`. | `@vitest/coverage-v8@5.1.2` (major) |
| 6 | `@vitest/mocker` | **Moderate** | No (via `vitest`) | `GHSA-82fw-gwwq-j7x9` (Path Traversal, CVSS 5.9) and `GHSA-qxg6-89mg-rqv8` (Code injection via unauthenticated manual mock registration, CVSS 4.7). | `vitest@5.1.2` (major) |
| 7 | `glob` | **Moderate** | No (via `test-exclude`) | `GHSA-3g3m-2fjr-6pw4` (AbortSignal cancellation bypass allowing post-timeout traversal) and via `minimatch`. | `@vitest/coverage-v8@5.1.2` (major) |
| 8 | `minimatch` | **Moderate** | No (via `glob`, `test-exclude`) | `GHSA-g3hv-75wg-m249` (DoS via globparts amplification) and `GHSA-c859-jr93-m5j4` (`minimatch.escape()` output mismatch, CVSS 5.4). | `@vitest/coverage-v8@5.1.2` (major) |
| 9 | `test-exclude` | **Moderate** | No (via `@vitest/coverage-v8`) | Via `glob` and `minimatch`. | `@vitest/coverage-v8@5.1.2` (major) |

*Recommendation:* Do **not** blindly run `npm audit fix --force` without testing. Plan a controlled major upgrade of `vitest`, `@vitest/coverage-v8`, and `jsdom` in a dedicated branch, especially because developer workstations and CI run tests with these packages.

---

## 13. Unverified Security Requirements & Browser Gaps

The following checks **could not be performed** in this environment and must **not** be treated as passing:

### Unavailable Live Backend Checks
- **Docker daemon stopped**, **`supabase` CLI missing**, **`deno` missing**, **`psql` missing**.
- Skipped tests:
  1. `supabase/tests/001_database_security.test.sql` (38 pgTAP assertions)
  2. `supabase/tests/002_code_collection_security.test.sql` (14 pgTAP assertions)
  3. `tests/integration/supabase-rls-storage.test.ts` (4 live HTTP RLS/Storage/concurrent join tests — **skipped** in `npm test`)
  4. Native Deno startup/type-check/execution of `supabase/functions/sessions/index.ts` and `supabase/functions/cleanup/index.ts`
  5. Real Supabase Storage behavior: `createSignedUploadUrl` (`upsert: false`, TTL, MIME enforcement), `createSignedUrl` (`download` RFC 5987 header), `list('')` pagination & `created_at: null`, actual `remove()` failure retry
  6. Real `pg_cron` + `pg_net` + Supabase Vault cleanup execution every minute

**Commands to run in a suitable environment (Docker running + Supabase CLI + Deno installed):**
```bash
supabase start
supabase db reset
supabase test db
deno check supabase/functions/sessions/index.ts supabase/functions/cleanup/index.ts
$env:SUPABASE_URL="http://127.0.0.1:54321"
$env:SUPABASE_ANON_KEY="<local-anon-key>"
$env:SUPABASE_SERVICE_ROLE_KEY="<local-service-role-key>"
npx vitest run tests/integration/supabase-rls-storage.test.ts
```

### Browser Coverage Distinction
- Previous QA browser checks ran via **Microsoft Edge / Chromium** (`playwright.config.ts` targets Desktop Chrome and Pixel 7 emulation with mocked API routes).
- **Not verified:** Actual **Mozilla Firefox**, **Desktop Safari**, **iOS Safari / Chrome** (including WebKit service-worker/download/clipboard quirks), and **physical Android Chrome** (mobile data ↔ college Wi-Fi real transfer, camera QR scan, download behavior, installable PWA).

---

## 14. Recommended Remediation Order

1. **Pre-launch security fixes (High):**
   - **F-03:** Require `IP_HASH_PEPPER` (≥32 chars) fail-closed; gate `cf-connecting-ip` trust behind explicit config; tighten IPv6 validation.
   - **F-02:** Move per-IP rate limiting before `getSessionById()` on all session-scoped routes; enforce max JSON body size in `parseOptionalJson()`; bound/stream `/complete` file inspection memory.
   - **F-01:** Limit signed upload URL issuance/retries per session, track all issued object paths, and make `GLOBAL_STORAGE_CAP_BYTES` reservation atomic.
2. **Hardening & correctness (Medium):**
   - **F-04:** Paginate `listTopLevelEntries` and `listSessionObjects`; check child object `created_at` for orphan grace period; stop swallowing `listSessionObjects` errors in `purgeSessionStorageObjects`.
   - **F-06:** Narrow production CSP `connect-src` to exact Supabase origin (drop wildcard and localhost); fail closed on empty/invalid `ALLOWED_ORIGINS`.
   - **F-05:** Reject Unicode bidi/RLO & C1 controls in filenames; parse actual ZIP central directory for OOXML; verify Storage `metadata.mimeType` in `/complete`.
   - **F-07:** Reject userinfo URLs in `isSafeHttpUrl` (client & server); validate `download_url`/`upload_url` origins against `VITE_SUPABASE_URL`.
   - **F-08:** Add migration updating `count_active_sessions()` to include `'awaiting_approval'`; improve client claim-abandonment UX.
3. **Defense-in-depth & hygiene (Low):**
   - **F-09:** Network-first for `/` and `/index.html` or automated `CACHE_NAME` versioning in `public/sw.js`.
   - **F-10:** Hash both sides before `constantTimeEqual` for `CLEANUP_SECRET`; guard `pg_cron` HTTP call when Vault secrets are missing.
   - **F-11:** Gate `/states` and preview UI behind `import.meta.env.DEV`; anchor `parseSessionsRoute`; fix `role=sender` redirect on reject failure.
   - **F-12:** Plan controlled upgrade of `vitest`, `@vitest/coverage-v8`, and `jsdom`.
4. **Verification & CI:**
   - Stand up CI (`.github/workflows/`) running `typecheck`, `lint`, `test`, `build`, `deno check`, and `supabase test db`.
   - Execute real-device/cross-browser QA (Firefox, Safari, iOS, Android) against staging Supabase.
   - Add closed-row purge job (24h retention) (**I-03**).

---

## 15. Production Launch Blockers

Do **not** launch publicly until all of the following are closed and verified:
- [ ] **F-01** mitigated (upload URL reuse/retry cap & atomic storage cap).
- [ ] **F-02** mitigated (pre-DB-lookup rate limiting & bounded JSON/body sizes).
- [ ] **F-03** mitigated (fail-closed `IP_HASH_PEPPER` & documented/verified proxy trust topology).
- [ ] **F-04** fixed (Storage pagination, real orphan grace period, honest deletion on list error).
- [ ] **F-06** fixed (exact production `connect-src` CSP, no localhost origins, fail-closed `ALLOWED_ORIGINS`).
- [ ] `CODE_HMAC_KEY`, `CLEANUP_SECRET`, `IP_HASH_PEPPER`, and `ALLOWED_ORIGINS` set in production Edge Function secrets; Vault secrets seeded for `pg_cron`.
- [ ] Live Supabase security tests executed and passing (`001_database_security.test.sql`, `002_code_collection_security.test.sql`, `supabase-rls-storage.test.ts`, Deno `check`).
- [ ] End-to-end file/text/code-collection tests verified against live Supabase (including late-upload deletion and 60s download URL expiry).
- [ ] Cross-browser verification completed on real Firefox, Safari, iOS, and Android.

---

## 16. Residual Risks

Even after all remediations above are completed, the following residual risks remain inherent to v1:
- **No end-to-end encryption (E2EE) in v1:** The service operator (and Supabase infrastructure) can technically read uploaded files and text snippets while stored. Clearly disclosed on Home and Privacy pages.
- **Signature inspection is not malware scanning:** Magic-byte and ZIP-directory checks do not prevent PDF JavaScript, Office macros, polyglots, or zero-day exploits. Users must still verify sender/match number and open only expected files.
- **Shared college NAT trade-offs:** Rate limits tuned high enough for campus NAT reduce abuse protection from attackers sharing that same campus IP.
- **Client-side/shared-PC risks:** Copies downloaded to a lab PC's `Downloads` folder or copied to the OS clipboard remain until the user deletes them.
- **Signed URL lifetime gap:** Direct-to-Storage signed upload URLs issued by Supabase can outlive a cancelled/expired session until the ~1-minute cleanup cron removes late uploads.

---

*End of audit report. No application code, database migrations, dependencies, or Git history were modified. Waiting for explicit approval before implementing any fixes.*
