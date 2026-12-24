import { describe, expect, it } from 'vitest';
import { EnvValidationError, validateClientEnv } from '../../src/lib/env';

const VALID_RAW_ENV: Record<string, string | undefined> = {
  VITE_APP_NAME: 'File Drop',
  VITE_APP_URL: 'http://localhost:5173/',
  VITE_SUPABASE_URL: 'http://127.0.0.1:54321/',
  VITE_SUPABASE_ANON_KEY: 'test-anon-key',
  VITE_API_BASE_URL: 'http://127.0.0.1:54321/functions/v1/',
  VITE_MAX_FILE_SIZE_BYTES: '26214400',
  VITE_POLL_INTERVAL_MS: '2000',
};

describe('validateClientEnv', () => {
  it('returns normalized values when configuration is valid', () => {
    const env = validateClientEnv(VALID_RAW_ENV);

    expect(env).toEqual({
      appName: 'File Drop',
      appUrl: 'http://localhost:5173',
      supabaseUrl: 'http://127.0.0.1:54321',
      supabaseAnonKey: 'test-anon-key',
      apiBaseUrl: 'http://127.0.0.1:54321/functions/v1',
      maxFileSizeBytes: 26_214_400,
      pollIntervalMs: 2_000,
    });
  });

  it('applies defaults for optional numeric variables', () => {
    const env = validateClientEnv({
      ...VALID_RAW_ENV,
      VITE_MAX_FILE_SIZE_BYTES: undefined,
      VITE_POLL_INTERVAL_MS: undefined,
    });

    expect(env.maxFileSizeBytes).toBe(26_214_400);
    expect(env.pollIntervalMs).toBe(2_000);
  });

  it('throws EnvValidationError listing missing or invalid keys', () => {
    expect(() =>
      validateClientEnv({
        VITE_APP_URL: 'ftp://example.com',
        VITE_SUPABASE_URL: 'not-a-url',
        VITE_API_BASE_URL: '',
        VITE_SUPABASE_ANON_KEY: '',
        VITE_MAX_FILE_SIZE_BYTES: '-5',
      }),
    ).toThrow(EnvValidationError);
  });
});
