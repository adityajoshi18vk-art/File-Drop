import { describe, expect, it } from 'vitest';

const supabaseUrl = process.env['SUPABASE_URL']?.replace(/\/$/, '');
const anonKey = process.env['SUPABASE_ANON_KEY'];
const serviceRoleKey = process.env['SUPABASE_SERVICE_ROLE_KEY'];
const hasLocalSupabase = Boolean(supabaseUrl && anonKey);

function anonHeaders(): Record<string, string> {
  return {
    apikey: anonKey ?? '',
    Authorization: `Bearer ${anonKey ?? ''}`,
    'Content-Type': 'application/json',
  };
}

describe.skipIf(!hasLocalSupabase)('Supabase RLS & private storage (anon key)', () => {
  it('denies anonymous read and insert access to sessions', async () => {
    const readRes = await fetch(`${supabaseUrl}/rest/v1/sessions?select=*`, {
      headers: anonHeaders(),
    });
    expect([401, 403]).toContain(readRes.status);

    const writeRes = await fetch(`${supabaseUrl}/rest/v1/sessions`, {
      method: 'POST',
      headers: anonHeaders(),
      body: JSON.stringify({
        receiver_hash: 'a'.repeat(64),
        join_hash: 'b'.repeat(64),
        match_number: 12,
      }),
    });
    expect([401, 403]).toContain(writeRes.status);
  });

  it('denies anonymous access to rate_limits and atomic RPC functions', async () => {
    const rlRes = await fetch(`${supabaseUrl}/rest/v1/rate_limits?select=*`, {
      headers: anonHeaders(),
    });
    expect([401, 403]).toContain(rlRes.status);

    const rpcRes = await fetch(`${supabaseUrl}/rest/v1/rpc/join_session`, {
      method: 'POST',
      headers: anonHeaders(),
      body: JSON.stringify({
        p_session_id: '11111111-1111-1111-1111-111111111111',
        p_join_hash: 'b'.repeat(64),
        p_sender_hash: 'c'.repeat(64),
      }),
    });
    expect([401, 403, 404]).toContain(rpcRes.status);
  });

  it('denies anonymous listing and download in private bucket', async () => {
    const listRes = await fetch(`${supabaseUrl}/storage/v1/object/list/file-drop-private`, {
      method: 'POST',
      headers: anonHeaders(),
      body: JSON.stringify({ prefix: '', limit: 100 }),
    });
    if (listRes.ok) {
      const items = (await listRes.json()) as unknown[];
      expect(items).toHaveLength(0);
    } else {
      expect([400, 401, 403]).toContain(listRes.status);
    }

    const publicRes = await fetch(
      `${supabaseUrl}/storage/v1/object/public/file-drop-private/nonexistent.pdf`,
    );
    expect([400, 401, 403, 404]).toContain(publicRes.status);
  });
});

describe.skipIf(!(hasLocalSupabase && serviceRoleKey))(
  'Supabase concurrent atomic join (service_role)',
  () => {
    it('allows exactly one concurrent join_session call to succeed', async () => {
      const adminHeaders: Record<string, string> = {
        apikey: serviceRoleKey ?? '',
        Authorization: `Bearer ${serviceRoleKey ?? ''}`,
        'Content-Type': 'application/json',
        Prefer: 'return=representation',
      };

      const sessionId = crypto.randomUUID();
      const receiverHash = Array.from(crypto.getRandomValues(new Uint8Array(32)))
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('');
      const joinHash = Array.from(crypto.getRandomValues(new Uint8Array(32)))
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('');

      const createRes = await fetch(`${supabaseUrl}/rest/v1/sessions`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({
          id: sessionId,
          receiver_hash: receiverHash,
          join_hash: joinHash,
          match_number: 55,
        }),
      });
      expect(createRes.status).toBe(201);

      const attempts = Array.from({ length: 5 }, () => {
        const senderHash = Array.from(crypto.getRandomValues(new Uint8Array(32)))
          .map((b) => b.toString(16).padStart(2, '0'))
          .join('');
        return fetch(`${supabaseUrl}/rest/v1/rpc/join_session`, {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({
            p_session_id: sessionId,
            p_join_hash: joinHash,
            p_sender_hash: senderHash,
          }),
        }).then(
          async (res) => (await res.json()) as Array<{ ok: boolean; error_code: string | null }>,
        );
      });

      const results = await Promise.all(attempts);
      const flat = results.map((rows) => rows[0]);
      const successes = flat.filter((row) => row?.ok === true);
      const alreadyJoined = flat.filter((row) => row?.error_code === 'SESSION_ALREADY_JOINED');

      expect(successes).toHaveLength(1);
      expect(alreadyJoined).toHaveLength(4);

      await fetch(`${supabaseUrl}/rest/v1/sessions?id=eq.${sessionId}`, {
        method: 'DELETE',
        headers: adminHeaders,
      });
    });
  },
);
