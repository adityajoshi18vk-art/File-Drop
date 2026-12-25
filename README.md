# File Drop

**Your files. Your devices. Zero friction.**

File Drop lets you move files and text between your phone and a computer right in the browser. No app installs, no personal cloud logins on shared machines, and automatic cleanup when you are done.

### [🌐 Try File Drop — Live Demo](https://filedropvk.netlify.app)

https://filedropvk.netlify.app

---

## The Problem

Moving a single PDF, image, or snippet from your phone to a lab, office, or library computer still takes too many steps:

- Logging into personal email, chat, or cloud drives on a shared computer exposes your account.
- Installing transfer apps on both devices wastes time for a one-off handoff.
- Forgotten files stay behind in cloud folders or browser histories.

File Drop keeps the handoff short and disposable: pair two browsers, move the file or text, confirm receipt, and let the session expire and delete itself.

---

## How It Works

### A. QR Code Transfer

1. Open [File Drop](https://filedropvk.netlify.app) on the computer to generate a QR code.
2. Scan the QR code with your phone's camera (the pairing token sits in the URL `#` fragment and is stripped from the address bar immediately).
3. Verify the two-digit pairing number matches on both screens.
4. Choose a file, plain text, link, or code snippet on your phone and send it.
5. Download the file or copy the text on the computer.
6. Tap **Done and delete** to close the session and remove the stored copy.

### B. Six-Digit Code Transfer (Upload First)

1. Choose **Send with code** on your phone and upload a file or submit text.
2. File Drop generates a one-time six-digit code stored only as a keyed HMAC-SHA-256 hash.
3. Enter that code on the computer to submit a claim.
4. The computer cannot see file details, text, or download links until you explicitly **Approve** the request on your phone (if you tap **Reject**, the session is cancelled and the file is deleted).
5. Once approved, download the file or copy the text on the computer.
6. Tap **Done and delete** to close the session and clean up the server copy.

---

## Features

- **QR-based device pairing** with fragment-isolated one-time join tokens.
- **Six-digit code pairing** for upload-first transfers without scanning a QR code.
- **Explicit sender approval** required before any six-digit code claim can read metadata or download files.
- **File transfers** up to **25 MiB** (`26,214,400` bytes) with server-side type, filename, and magic-byte signature validation.
- **Text, link, and code snippet transfers** rendered as escaped plain text, safe HTTP/HTTPS links, or `<pre><code>` blocks.
- **Two-digit pairing verification** on both screens before sending.
- **Private Supabase Storage** (`file-drop-private`) with short-lived **60-second** signed download URLs forced as attachments.
- **Automatic expiry and cleanup** after the 10-minute session window or on manual close via a per-minute `pg_cron` job calling the `cleanup` Edge Function.
- **Responsive browser UI** built for desktop receivers and mobile senders.
- **PWA shell** with web manifest, app icons, offline fallback page, and a service worker that never caches API responses, signed URLs, or transferred content.

---

## Technology Stack

| Layer | Technologies |
| --- | --- |
| **Frontend** | React 19, TypeScript 5.8, Vite 6, Tailwind CSS 4, React Router 7, Lucide React, `qrcode` |
| **Backend** | Supabase Edge Functions (TypeScript/Deno), PostgreSQL (`RLS`, `SECURITY DEFINER` RPCs, `pg_cron`, `pg_net`, Supabase Vault) |
| **Storage** | Private Supabase Storage bucket (`file-drop-private`) |
| **Hosting** | Netlify (frontend SPA + CSP headers), Supabase (API, database, storage, cleanup cron) |
| **Testing & Quality** | Vitest, Testing Library, Playwright, ESLint, Prettier, TypeScript |

---

## Architecture

```mermaid
flowchart LR
  Phone["Phone Browser (Sender)"]
  PC["Computer Browser (Receiver)"]
  Netlify["Netlify Frontend (React + Vite PWA)"]
  Sessions["Edge Function: sessions"]
  Cleanup["Edge Function: cleanup"]
  DB["PostgreSQL (sessions, rate_limits)"]
  Vault["Supabase Vault + pg_cron"]
  Storage["Private Storage (file-drop-private)"]

  Phone -->|Loads app| Netlify
  PC -->|Loads app| Netlify
  Phone -->|HTTPS API + sender secret| Sessions
  PC -->|HTTPS API + receiver secret| Sessions
  Phone -->|Signed upload URL| Storage
  PC -->|60s signed download URL| Storage
  Sessions -->|Service-role RPCs| DB
  Sessions -->|Verify / sign / delete| Storage
  Vault -->|Every 1 min + Bearer secret| Cleanup
  Cleanup -->|Expire & scrub rows| DB
  Cleanup -->|Delete expired / orphan objects| Storage
```

### Data Flow Summary

- **QR flow:** The computer creates a session (`waiting`) and receives a `receiver_secret` plus a one-time `join_token` placed in the QR URL fragment (`#`). Scanning the QR lets the phone exchange the token for a `sender_secret` (invalidating `join_hash` atomically). Uploads go straight to private Storage via a signed upload URL, get verified by `sessions` on `/complete`, and become downloadable only by the receiver via a 60-second signed URL.
- **Six-digit code flow:** The phone creates a `code` session (`joined`), uploads a file or submits text, and an atomic database RPC sets `status = 'ready'` together with `code_hash` (`HMAC-SHA-256`) and `code_issued_at`. Claiming the code wipes `code_hash`, moves the session to `awaiting_approval` with a 2-minute approval window, and blocks all metadata and download access until the phone approves.

---

## Security & Privacy

### Verified Controls

- **Opaque, hashed credentials:** `receiver_secret`, `sender_secret`, and `join_token` are high-entropy CSPRNG tokens stored only as SHA-256 hashes; 6-digit codes are stored only as keyed `HMAC-SHA-256` digests (`CODE_HMAC_KEY`).
- **Locked-down database access:** `ENABLE` and `FORCE ROW LEVEL SECURITY` on `sessions` and `rate_limits` with zero `anon`/`authenticated` policies. Custom RPCs run with `SET search_path = public, pg_temp` and grant `EXECUTE` strictly to `service_role`.
- **Constant-time verification:** Digest and cleanup-secret checks use constant-time comparison.
- **Private Storage & random keys:** `file-drop-private` is non-public (`public = false`), enforces a 25 MiB limit, disables ZIP uploads by default (`ALLOW_ZIP_UPLOADS=false`), and stores objects under `<session-uuid>/<object-uuid>` (never the original filename).
- **Upload validation:** Server checks extensions, MIME types, filenames, chunked UTF-8 for text/code files, OOXML markers for Office documents, and blocks executable signatures (`MZ`, ELF, Mach-O, `#!`).
- **Atomic rate limiting & abuse caps:** Per-IP (hashed with `IP_HASH_PEPPER`) and per-session limits, active-session caps, daily upload cap, global storage quota reservation, and the `UPLOADS_ENABLED` kill switch.
- **Strict browser headers:** Exact-origin CSP, HSTS, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY`, and `Cache-Control: no-store` on transfer routes.
- **Short-lived downloads & cleanup:** Signed download URLs expire after **60 seconds** and force `attachment` downloads. `Done` and expiry delete Storage objects and scrub metadata, with `cleanup` retrying failed deletions every minute.

### Honest Limitations

- **No end-to-end encryption (v1):** Files and text pass through Supabase infrastructure and are not encrypted client-side. Do not upload passwords, ID documents, or highly sensitive files.
- **CDN cache window on deleted signed URLs:** Deleting an object from `file-drop-private` removes it from `storage.objects`, but **does not** immediately revoke a previously fetched signed download URL from Cloudflare's edge cache. In production testing, an immediate retry after `Done` returned `HTTP 200` (`cf-cache-status: HIT`, `Age: 1`), while retrying after the 60-second expiry returned `HTTP 400` (`InvalidJWT`, `cf-cache-status: DYNAMIC`, `Cache-Control: private, no-cache`). Never share download links.
- **Signature checks are not antivirus scanning:** Magic-byte and header checks reject obvious spoofing, not embedded macros, malicious PDF scripts, or malware. Only open files you expect.

See [docs/SECURITY.md](docs/SECURITY.md) and [docs/SECURITY_AUDIT.md](docs/SECURITY_AUDIT.md) for full details.

---

## Local Development

### Prerequisites

- Node.js (LTS recommended) and npm
- Git
- Optional for full backend/RLS testing: Docker, Supabase CLI, Deno, and PostgreSQL client tools

### Setup

```bash
git clone https://github.com/adityajoshi18vk-art/File-Drop.git
cd File-Drop
npm install
cp .env.example .env.local
```

### Frontend Environment Variables

All browser-safe variables come from `.env.example`:

| Variable | Purpose |
| --- | --- |
| `VITE_APP_NAME` | Application display name (`File Drop`). |
| `VITE_APP_URL` | Deployed frontend origin used to build QR URLs (e.g. `http://localhost:5173`). |
| `VITE_SUPABASE_URL` | Supabase project URL. |
| `VITE_SUPABASE_ANON_KEY` | Supabase public anon key (safe for browser use). |
| `VITE_API_BASE_URL` | Base URL for Supabase Edge Functions (e.g. `http://127.0.0.1:54321/functions/v1`). |
| `VITE_MAX_FILE_SIZE_BYTES` | Client-side max file size hint (`26214400` = 25 MiB). |
| `VITE_POLL_INTERVAL_MS` | Status polling interval in milliseconds (`2000`). |
| `VITE_CONTACT_EMAIL` | Abuse/support contact email displayed in docs/notices. |

> **Never prefix server-only secrets with `VITE_`.** Variables such as `SUPABASE_SERVICE_ROLE_KEY`, `IP_HASH_PEPPER`, `CODE_HMAC_KEY`, `CLEANUP_SECRET`, `ALLOWED_ORIGINS`, `TRUST_CF_CONNECTING_IP`, `TRUST_X_REAL_IP`, `TRUST_PROXY_XFF`, `TRUSTED_PROXY_HOPS`, `MAX_UPLOAD_URLS_PER_SESSION`, `UPLOADS_ENABLED`, `ALLOW_ZIP_UPLOADS`, rate-limit overrides, and global caps belong strictly in Supabase Edge Function secrets.

### Commands

```bash
npm run dev           # Start Vite dev server
npm run build         # Type-check project references and build dist/
npm run preview       # Preview the production build locally
npm test              # Run Vitest unit & integration suites
npm run test:watch    # Run Vitest in watch mode
npm run test:coverage # Run Vitest with coverage report
npm run test:e2e      # Run Playwright end-to-end tests
npm run typecheck     # Run TypeScript checks (app + node)
npm run lint          # Run ESLint
npm run format        # Format files with Prettier
npm run format:check  # Check formatting without modifying files
```

---

## Project Structure

```text
File-Drop/
├── docs/                 # Project, architecture, API, security, and testing docs
├── public/               # PWA manifest, icons, service worker, offline page, Netlify _headers/_redirects
├── src/
│   ├── app/              # App router and top-level layout wiring
│   ├── components/       # Common UI, layout shell, and transfer-specific components
│   ├── hooks/            # Polling, countdown, fragment token, network, and submit guard hooks
│   ├── lib/              # Environment parsing, runtime config, sessionStorage helpers, validation
│   ├── pages/            # Home, Receive, Send, Collect Code, Finished, Error, Privacy pages
│   ├── services/         # Edge Function API client and signed URL origin validation
│   ├── styles/           # Tailwind v4 theme and base styles
│   ├── types/            # Shared frontend TypeScript types
│   └── utils/            # Formatting, QR URL builder, safe link parser, service worker policy
├── supabase/
│   ├── functions/
│   │   ├── sessions/     # Core session, pairing, upload, text, claim, approve, download, delete API
│   │   └── cleanup/      # Scheduled expiry, scrub, and orphan Storage deletion function
│   ├── migrations/       # SQL migrations (001–013): schema, RLS, Storage, RPCs, cron, hardening
│   └── tests/            # pgTAP database and code-collection security test suites
└── tests/
    ├── unit/             # Component, screen, validation, formatting, env, and PWA tests
    ├── integration/      # Handler, file/text transfer, code flow, cleanup, and security regressions
    └── e2e/              # Playwright browser tests
```

---

## Documentation

- [Project Requirements](docs/PROJECT.md)
- [Architecture](docs/ARCHITECTURE.md)
- [API Specification](docs/API.md)
- [Security & Privacy](docs/SECURITY.md)
- [Security Audit](docs/SECURITY_AUDIT.md)
- [Development Guide](docs/DEVELOPMENT.md)
- [Testing Guide](docs/TESTING.md)
- [Changelog](CHANGELOG.md)

---

## Limitations & Roadmap

Current limitations are documented under [Security & Privacy](#security--privacy). Potential future improvements (not yet implemented):

- End-to-end client-side encryption.
- Additional real-device testing across Firefox, Safari, iOS, and Android.
- Text-transfer UI copy polish (in progress on a separate branch).
- Accessibility refinements and richer transfer progress feedback.
- Improved observability, monitoring, and automated live-database CI checks.

---

## Contributing

1. Fork the repository.
2. Create a feature branch (`git checkout -b feat/your-change`).
3. Make your changes with clear, minimal scope.
4. Run `npm test`, `npm run typecheck`, `npm run lint`, and `npm run build`.
5. Submit a pull request describing what changed and how you verified it.

---

Built to make moving files between devices simple.

[https://filedropvk.netlify.app](https://filedropvk.netlify.app)
