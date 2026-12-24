# Development Guide

## Prerequisites

- Node.js 20+ (current environment: Node 24)
- npm 10+
- Git
- Docker Desktop (required for local Supabase)
- Supabase CLI (required for local migrations and pgTAP DB tests)

## Branch Strategy

- `main` — stable, production-ready code
- `feature/*` — new features
- `fix/*` — bug fixes
- `security/*` — security improvements
- `chore/*` — maintenance

Do not work directly on `main` after the initial repository setup.

## Commit Conventions

Use Conventional Commits: `feat:`, `fix:`, `security:`, `test:`, `docs:`, `chore:`, `refactor:`.

## Local Frontend Setup

```bash
npm install
cp .env.example .env.local
npm run dev
```

## Local Supabase Setup

1. Install the Supabase CLI (for example on Windows with Scoop: `scoop install supabase`, or via npm dev tooling / official release binary).
2. Start Docker Desktop.
3. Start the local stack and apply all migrations from an empty database:

```bash
supabase start
supabase db reset
```

4. Run the pgTAP database & security tests:

```bash
supabase test db
```

5. Run the anonymous REST/Storage & concurrent join integration tests (using local keys printed by `supabase status`, never committed to Git):

```powershell
$env:SUPABASE_URL = "http://127.0.0.1:54321"
$env:SUPABASE_ANON_KEY = "<local anon key>"
$env:SUPABASE_SERVICE_ROLE_KEY = "<local service_role key>"
npm run test -- tests/integration/supabase-rls-storage.test.ts
```

## Quality Checks

```bash
npm run format:check
npm run lint
npm run typecheck
npm run test
npm run build
```
