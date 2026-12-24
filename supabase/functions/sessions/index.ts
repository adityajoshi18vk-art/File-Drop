import { parseAllowedOrigins } from './cors.ts';
import { createSessionsHandler } from './handler.ts';
import {
  createSupabaseRepository,
  createSupabaseStorageAdapter,
  resolveServerApiKey,
} from './supabaseRepository.ts';

const supabaseUrl = Deno.env.get('SUPABASE_URL');
if (!supabaseUrl) {
  throw new Error('Missing SUPABASE_URL environment variable.');
}

const serverApiKey = resolveServerApiKey((name) => Deno.env.get(name));
const bucketName = Deno.env.get('STORAGE_BUCKET') ?? 'file-drop-private';
const allowedOrigins = parseAllowedOrigins(Deno.env.get('ALLOWED_ORIGINS'));
const uploadsEnabled = (Deno.env.get('UPLOADS_ENABLED') ?? 'true').toLowerCase() !== 'false';
const allowZipUploads = (Deno.env.get('ALLOW_ZIP_UPLOADS') ?? 'false').toLowerCase() === 'true';
const rawCap = Number(Deno.env.get('GLOBAL_STORAGE_CAP_BYTES'));
const globalStorageCapBytes =
  Number.isSafeInteger(rawCap) && rawCap > 0 ? rawCap : 500 * 1024 * 1024;
const rawRateLimit = Number(Deno.env.get('RATE_LIMIT_UPLOADS_PER_10M'));
const uploadRateLimitPer10m =
  Number.isSafeInteger(rawRateLimit) && rawRateLimit > 0 ? rawRateLimit : 10;
const ipHashPepper = Deno.env.get('IP_HASH_PEPPER') ?? '';

const repository = createSupabaseRepository(supabaseUrl, serverApiKey);
const storage = createSupabaseStorageAdapter(supabaseUrl, serverApiKey, bucketName);

const handleRequest = createSessionsHandler({
  repository,
  storage,
  allowedOrigins,
  uploadsEnabled,
  allowZipUploads,
  globalStorageCapBytes,
  uploadRateLimitPer10m,
  ipHashPepper,
});

Deno.serve(handleRequest);
