import { parseAllowedOrigins } from './cors.ts';
import { createSessionsHandler } from './handler.ts';
import {
  createSupabaseRepository,
  createSupabaseStorageAdapter,
  resolveServerApiKey,
} from './supabaseRepository.ts';

function readPositiveIntEnv(name: string, fallback: number): number {
  const raw = Number(Deno.env.get(name));
  return Number.isSafeInteger(raw) && raw > 0 ? raw : fallback;
}

const supabaseUrl = Deno.env.get('SUPABASE_URL');
if (!supabaseUrl) {
  throw new Error('Missing SUPABASE_URL environment variable.');
}

const serverApiKey = resolveServerApiKey((name) => Deno.env.get(name));
const bucketName = Deno.env.get('STORAGE_BUCKET') ?? 'file-drop-private';
const isDevelopment = (Deno.env.get('ENVIRONMENT') ?? 'production').toLowerCase() === 'development';
const allowedOrigins = parseAllowedOrigins(Deno.env.get('ALLOWED_ORIGINS'), {
  allowDevFallback: isDevelopment,
});
const uploadsEnabled = (Deno.env.get('UPLOADS_ENABLED') ?? 'true').toLowerCase() !== 'false';
const allowZipUploads = (Deno.env.get('ALLOW_ZIP_UPLOADS') ?? 'false').toLowerCase() === 'true';

const repository = createSupabaseRepository(supabaseUrl, serverApiKey);
const storage = createSupabaseStorageAdapter(supabaseUrl, serverApiKey, bucketName);

const handleRequest = createSessionsHandler({
  repository,
  storage,
  allowedOrigins,
  uploadsEnabled,
  allowZipUploads,
  globalStorageCapBytes: readPositiveIntEnv('GLOBAL_STORAGE_CAP_BYTES', 500 * 1024 * 1024),
  globalDailyUploadCap: readPositiveIntEnv('GLOBAL_DAILY_UPLOAD_CAP', 500),
  maxActiveSessions: readPositiveIntEnv('MAX_ACTIVE_SESSIONS', 500),
  maxUploadUrlsPerSession: Math.min(3, readPositiveIntEnv('MAX_UPLOAD_URLS_PER_SESSION', 3)),
  sessionCreateRateLimitPer10m: readPositiveIntEnv('RATE_LIMIT_SESSIONS_PER_10M', 10),
  joinRateLimitPer10m: readPositiveIntEnv('RATE_LIMIT_JOINS_PER_10M', 20),
  statusIpRateLimitPer10m: readPositiveIntEnv('RATE_LIMIT_STATUS_PER_10M', 600),
  statusSessionRateLimitPer10m: readPositiveIntEnv('RATE_LIMIT_STATUS_PER_SESSION_10M', 400),
  uploadRateLimitPer10m: readPositiveIntEnv('RATE_LIMIT_UPLOADS_PER_10M', 10),
  completeRateLimitPer10m: readPositiveIntEnv('RATE_LIMIT_COMPLETES_PER_10M', 20),
  downloadRateLimitPer10m: readPositiveIntEnv('RATE_LIMIT_DOWNLOADS_PER_10M', 30),
  cancelRateLimitPer10m: readPositiveIntEnv('RATE_LIMIT_CANCELS_PER_10M', 30),
  textRateLimitPer10m: readPositiveIntEnv('RATE_LIMIT_TEXT_PER_10M', 20),
  codeAttemptsRateLimitPer10m: readPositiveIntEnv('RATE_LIMIT_CODE_ATTEMPTS_PER_10M', 10),
  globalCodeClaimsPer10m: readPositiveIntEnv('GLOBAL_CODE_CLAIMS_PER_10M', 100),
  approveRateLimitPer10m: readPositiveIntEnv('RATE_LIMIT_APPROVE_PER_10M', 10),
  codeHmacKey: Deno.env.get('CODE_HMAC_KEY') ?? '',
  ipHashPepper: Deno.env.get('IP_HASH_PEPPER') ?? '',
  trustedProxy: {
    trustCfConnectingIp: (Deno.env.get('TRUST_CF_CONNECTING_IP') ?? 'false').toLowerCase() === 'true',
    trustXRealIp: (Deno.env.get('TRUST_X_REAL_IP') ?? 'false').toLowerCase() === 'true',
    trustXForwardedFor: (Deno.env.get('TRUST_PROXY_XFF') ?? 'false').toLowerCase() === 'true',
    trustedProxyHops: readPositiveIntEnv('TRUSTED_PROXY_HOPS', 1),
  },
});

Deno.serve(handleRequest);
