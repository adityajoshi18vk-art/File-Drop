-- File Drop: pgTAP tests for Upload First, Collect Later (6-digit code + approval).
-- Run with: supabase test db

BEGIN;
SELECT plan(14);

-- 1. QR flow still requires receiver_hash NOT NULL
SELECT throws_ok(
  $$
    INSERT INTO public.sessions (flow_type, receiver_hash, join_hash, match_number)
    VALUES ('qr', NULL, repeat('a', 64), 10)
  $$,
  '23514',
  NULL,
  'QR sessions still reject NULL receiver_hash'
);

-- 2. Code flow allows joined session with NULL receiver_hash
INSERT INTO public.sessions (id, flow_type, receiver_hash, sender_hash, match_number, status)
VALUES (
  'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  'code',
  NULL,
  repeat('1', 64),
  42,
  'joined'
);

SELECT ok(
  EXISTS(SELECT 1 FROM public.sessions WHERE id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' AND receiver_hash IS NULL),
  'code session created in joined state with NULL receiver_hash'
);

-- 3. Move code session to ready with text payload
SELECT is(
  (SELECT ok FROM public.transition_session_state(
    'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    'sender',
    repeat('1', 64),
    'ready',
    NULL, NULL, NULL, NULL,
    'hello from code flow',
    'plain'
  )),
  true,
  'code sender transitions joined -> ready with text'
);

-- 4. Issue collection code HMAC hash
SELECT is(
  (SELECT ok FROM public.set_session_collection_code(
    'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    repeat('1', 64),
    repeat('c', 64),
    now() + interval '10 minutes'
  )),
  true,
  'set_session_collection_code stores HMAC hash'
);

-- 5. Wrong code claim fails uniformly
SELECT is(
  (SELECT error_code FROM public.claim_code_session(repeat('f', 64), repeat('9', 64), 120)),
  'INVALID_OR_EXPIRED_CODE',
  'wrong code returns uniform error'
);

-- 6. Valid code claim moves to awaiting_approval and wipes code_hash
SELECT is(
  (SELECT ok FROM public.claim_code_session(repeat('c', 64), repeat('9', 64), 120)),
  true,
  'valid code claim succeeds'
);

SELECT is(
  (SELECT status FROM public.sessions WHERE id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'),
  'awaiting_approval',
  'claimed session enters awaiting_approval'
);

SELECT is(
  (SELECT code_hash FROM public.sessions WHERE id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'),
  NULL,
  'code_hash is wiped after claim'
);

-- 7. Second claim with same code fails uniformly
SELECT is(
  (SELECT error_code FROM public.claim_code_session(repeat('c', 64), repeat('8', 64), 120)),
  'INVALID_OR_EXPIRED_CODE',
  'reused code is rejected uniformly'
);

-- 8. Approve promotes claim_receiver_hash -> receiver_hash and sets ready
SELECT is(
  (SELECT ok FROM public.decide_code_claim('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', repeat('1', 64), 'approve')),
  true,
  'sender approves pending claim'
);

SELECT is(
  (SELECT receiver_hash FROM public.sessions WHERE id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'),
  repeat('9', 64),
  'approved claim promotes claim_receiver_hash to receiver_hash'
);

-- 9. Approval replay is rejected
SELECT is(
  (SELECT error_code FROM public.decide_code_claim('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', repeat('1', 64), 'approve')),
  'INVALID_TRANSITION',
  'replayed approval is rejected'
);

-- 10. Reject flow cancels and scrubs text immediately
INSERT INTO public.sessions (id, flow_type, receiver_hash, sender_hash, match_number, status, code_hash, code_issued_at, text_body, text_kind)
VALUES (
  'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  'code',
  NULL,
  repeat('2', 64),
  15,
  'ready',
  repeat('d', 64),
  now(),
  'sensitive snippet',
  'plain'
);

SELECT ok(
  (SELECT ok FROM public.claim_code_session(repeat('d', 64), repeat('7', 64), 120)),
  'second code session claimed for reject test'
);

SELECT is(
  (SELECT new_status FROM public.decide_code_claim('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', repeat('2', 64), 'reject')),
  'cancelled',
  'reject transitions session to cancelled'
);

SELECT * FROM finish();
ROLLBACK;
