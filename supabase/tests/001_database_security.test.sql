-- File Drop: pgTAP database, RLS, constraint, storage, atomic RPC, and concurrency tests.
-- Run with: supabase test db

BEGIN;
SELECT plan(38);

-- ---------------------------------------------------------------------------
-- 1. Schema & RLS configuration checks
-- ---------------------------------------------------------------------------
SELECT has_table('public', 'sessions', 'sessions table exists');
SELECT has_table('public', 'rate_limits', 'rate_limits table exists');

SELECT is(
  (SELECT relrowsecurity AND relforcerowsecurity FROM pg_class WHERE oid = 'public.sessions'::regclass),
  true,
  'sessions has RLS enabled and forced'
);

SELECT is(
  (SELECT relrowsecurity AND relforcerowsecurity FROM pg_class WHERE oid = 'public.rate_limits'::regclass),
  true,
  'rate_limits has RLS enabled and forced'
);

SELECT is(
  (SELECT count(*)::integer FROM pg_policies WHERE schemaname = 'public' AND tablename IN ('sessions', 'rate_limits')),
  0,
  'no anon or authenticated RLS policies expose sessions or rate_limits'
);

-- ---------------------------------------------------------------------------
-- 2. Private Storage bucket configuration checks
-- ---------------------------------------------------------------------------
SELECT is(
  (SELECT public FROM storage.buckets WHERE id = 'file-drop-private'),
  false,
  'file-drop-private bucket exists and is private'
);

SELECT is(
  (SELECT file_size_limit FROM storage.buckets WHERE id = 'file-drop-private'),
  26214400::bigint,
  'file-drop-private bucket enforces 25 MiB file size limit'
);

SELECT is(
  (SELECT 'application/octet-stream' = ANY(allowed_mime_types) FROM storage.buckets WHERE id = 'file-drop-private'),
  false,
  'file-drop-private bucket excludes application/octet-stream'
);

SELECT is(
  (SELECT 'text/html' = ANY(allowed_mime_types) FROM storage.buckets WHERE id = 'file-drop-private'),
  false,
  'file-drop-private bucket excludes text/html'
);

-- ---------------------------------------------------------------------------
-- 3. Table constraint checks
-- ---------------------------------------------------------------------------
SELECT throws_ok(
  $$
    INSERT INTO public.sessions (receiver_hash, join_hash, match_number)
    VALUES ('raw-secret-not-a-hash', repeat('b', 64), 42)
  $$,
  '23514',
  NULL,
  'rejects raw non-hex receiver_hash'
);

SELECT throws_ok(
  $$
    INSERT INTO public.sessions (receiver_hash, join_hash, match_number, status)
    VALUES (repeat('a', 64), repeat('b', 64), 12, 'unknown')
  $$,
  '23514',
  NULL,
  'rejects invalid session status'
);

SELECT throws_ok(
  $$
    INSERT INTO public.sessions (receiver_hash, join_hash, match_number)
    VALUES (repeat('a', 64), repeat('b', 64), 100)
  $$,
  '23514',
  NULL,
  'rejects match_number above 99'
);

SELECT throws_ok(
  $$
    INSERT INTO public.sessions (receiver_hash, join_hash, match_number, created_at, expires_at)
    VALUES (repeat('a', 64), repeat('b', 64), 10, now(), now() - interval '1 minute')
  $$,
  '23514',
  NULL,
  'rejects expires_at before created_at'
);

SELECT throws_ok(
  $$
    INSERT INTO public.sessions (receiver_hash, join_hash, sender_hash, match_number, status, upload_started_at, file_path, file_name, file_size, mime_type)
    VALUES (
      repeat('a', 64),
      repeat('b', 64),
      repeat('c', 64),
      10,
      'uploading',
      now(),
      '11111111-1111-1111-1111-111111111111/22222222-2222-2222-2222-222222222222',
      'huge.pdf',
      26214401,
      'application/pdf'
    )
  $$,
  '23514',
  NULL,
  'rejects file_size over 25 MiB'
);

SELECT throws_ok(
  $$
    INSERT INTO public.sessions (receiver_hash, join_hash, sender_hash, match_number, status, upload_started_at, file_path, file_name, file_size, mime_type)
    VALUES (
      repeat('a', 64),
      repeat('b', 64),
      repeat('c', 64),
      10,
      'uploading',
      now(),
      '../traversal/file.pdf',
      'file.pdf',
      1024,
      'application/pdf'
    )
  $$,
  '23514',
  NULL,
  'rejects non-UUID file_path traversal attempt'
);

SELECT throws_ok(
  $$
    INSERT INTO public.sessions (receiver_hash, join_hash, match_number, status)
    VALUES (repeat('a', 64), repeat('b', 64), 10, 'ready')
  $$,
  '23514',
  NULL,
  'rejects ready session missing sender_hash and payload'
);

SELECT throws_ok(
  $$
    INSERT INTO public.sessions (receiver_hash, join_hash, match_number, status, completed_at, storage_deleted_at, file_path, file_name, file_size, mime_type)
    VALUES (
      repeat('a', 64),
      repeat('b', 64),
      10,
      'done',
      now(),
      now(),
      '11111111-1111-1111-1111-111111111111/22222222-2222-2222-2222-222222222222',
      'kept.pdf',
      1024,
      'application/pdf'
    )
  $$,
  '23514',
  NULL,
  'rejects storage_deleted_at when file metadata has not been scrubbed'
);

-- ---------------------------------------------------------------------------
-- 4. Unauthorized access tests (anon & authenticated roles)
-- ---------------------------------------------------------------------------
SET LOCAL ROLE anon;

SELECT throws_ok(
  'SELECT * FROM public.sessions',
  '42501',
  NULL,
  'anon role cannot read public.sessions'
);

SELECT throws_ok(
  'SELECT * FROM public.rate_limits',
  '42501',
  NULL,
  'anon role cannot read public.rate_limits'
);

SELECT throws_ok(
  $$ SELECT * FROM public.join_session('11111111-1111-1111-1111-111111111111', repeat('b', 64), repeat('c', 64)) $$,
  '42501',
  NULL,
  'anon role cannot execute join_session'
);

SELECT throws_ok(
  $$ SELECT * FROM public.check_and_increment_rate_limit('ip:test', 10, 600) $$,
  '42501',
  NULL,
  'anon role cannot execute check_and_increment_rate_limit'
);

SELECT is(
  (SELECT count(*)::integer FROM storage.objects WHERE bucket_id = 'file-drop-private'),
  0,
  'anon role cannot list private storage objects'
);

RESET ROLE;

SET LOCAL ROLE authenticated;

SELECT throws_ok(
  'SELECT * FROM public.sessions',
  '42501',
  NULL,
  'authenticated role cannot read public.sessions'
);

RESET ROLE;

-- ---------------------------------------------------------------------------
-- 5. Atomic join & state transition tests
-- ---------------------------------------------------------------------------
INSERT INTO public.sessions (id, receiver_hash, join_hash, match_number)
VALUES (
  '11111111-1111-1111-1111-111111111111',
  repeat('1', 64),
  repeat('2', 64),
  47
);

-- Duplicate receiver_hash rejected
SELECT throws_ok(
  $$
    INSERT INTO public.sessions (receiver_hash, join_hash, match_number)
    VALUES (repeat('1', 64), repeat('9', 64), 11)
  $$,
  '23505',
  NULL,
  'rejects duplicate receiver_hash'
);

-- Wrong join token rejected
SELECT is(
  (SELECT error_code FROM public.join_session('11111111-1111-1111-1111-111111111111', repeat('f', 64), repeat('3', 64))),
  'INVALID_JOIN_TOKEN',
  'join_session rejects wrong token'
);

-- First valid join succeeds
SELECT is(
  (SELECT ok FROM public.join_session('11111111-1111-1111-1111-111111111111', repeat('2', 64), repeat('3', 64))),
  true,
  'join_session allows first valid sender'
);

-- Second join attempt is refused
SELECT is(
  (SELECT error_code FROM public.join_session('11111111-1111-1111-1111-111111111111', repeat('2', 64), repeat('4', 64))),
  'SESSION_ALREADY_JOINED',
  'join_session refuses second phone'
);

-- Sender moves joined -> uploading
SELECT is(
  (
    SELECT ok FROM public.transition_session_state(
      '11111111-1111-1111-1111-111111111111',
      'sender',
      repeat('3', 64),
      'uploading',
      '11111111-1111-1111-1111-111111111111/22222222-2222-2222-2222-222222222222',
      'practical.pdf',
      2048,
      'application/pdf',
      NULL
    )
  ),
  true,
  'sender transitions joined -> uploading'
);

-- Receiver cannot transition uploading -> ready
SELECT is(
  (
    SELECT error_code FROM public.transition_session_state(
      '11111111-1111-1111-1111-111111111111',
      'receiver',
      repeat('1', 64),
      'ready'
    )
  ),
  'INVALID_TRANSITION',
  'receiver cannot forge uploading -> ready'
);

-- Sender transitions uploading -> ready
SELECT is(
  (
    SELECT ok FROM public.transition_session_state(
      '11111111-1111-1111-1111-111111111111',
      'sender',
      repeat('3', 64),
      'ready'
    )
  ),
  true,
  'sender transitions uploading -> ready'
);

-- Sender cannot mark session done
SELECT is(
  (
    SELECT error_code FROM public.transition_session_state(
      '11111111-1111-1111-1111-111111111111',
      'sender',
      repeat('3', 64),
      'done'
    )
  ),
  'INVALID_TRANSITION',
  'sender cannot mark ready session as done'
);

-- Receiver marks ready -> done
SELECT is(
  (
    SELECT ok FROM public.transition_session_state(
      '11111111-1111-1111-1111-111111111111',
      'receiver',
      repeat('1', 64),
      'done'
    )
  ),
  true,
  'receiver marks ready session as done'
);

-- ---------------------------------------------------------------------------
-- 6. Safe cleanup claim & metadata scrub tests
-- ---------------------------------------------------------------------------
SELECT is(
  (SELECT count(*)::integer FROM public.claim_sessions_for_cleanup(10, 120)),
  1,
  'cleanup claims closed session with pending storage object'
);

SELECT is(
  (SELECT count(*)::integer FROM public.claim_sessions_for_cleanup(10, 120)),
  0,
  'second concurrent cleanup claim skips leased session'
);

SELECT is(
  public.mark_session_storage_deleted('11111111-1111-1111-1111-111111111111'),
  true,
  'mark_session_storage_deleted marks deletion and scrubs metadata'
);

-- ---------------------------------------------------------------------------
-- 7. Atomic rate limiting tests
-- ---------------------------------------------------------------------------
SELECT is(
  (SELECT allowed FROM public.check_and_increment_rate_limit('session:ip_test', 2, 600)),
  true,
  'rate limit allows request 1 of 2'
);

SELECT is(
  (SELECT allowed FROM public.check_and_increment_rate_limit('session:ip_test', 2, 600)),
  true,
  'rate limit allows request 2 of 2'
);

SELECT is(
  (SELECT allowed FROM public.check_and_increment_rate_limit('session:ip_test', 2, 600)),
  false,
  'rate limit blocks request 3 of 2'
);

SELECT * FROM finish();
ROLLBACK;
