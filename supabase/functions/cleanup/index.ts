import { resolveServerApiKey } from '../sessions/supabaseRepository.ts';
import { createCleanupHandler } from './cleanupHandler.ts';
import { createSupabaseCleanupClients } from './supabaseCleanupRepository.ts';

const supabaseUrl = Deno.env.get('SUPABASE_URL');
if (!supabaseUrl) {
  throw new Error('Missing SUPABASE_URL environment variable.');
}

const serverApiKey = resolveServerApiKey((name) => Deno.env.get(name));
const bucketName = Deno.env.get('STORAGE_BUCKET') ?? 'file-drop-private';
const cleanupSecret = Deno.env.get('CLEANUP_SECRET');

const { repository, storage } = createSupabaseCleanupClients(supabaseUrl, serverApiKey, bucketName);

const handleCleanup = createCleanupHandler({
  repository,
  storage,
  cleanupSecret,
});

Deno.serve(handleCleanup);
