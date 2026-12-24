export interface AppEnv {
  readonly appName: string;
  readonly appUrl: string;
  readonly supabaseUrl: string;
  readonly supabaseAnonKey: string;
  readonly apiBaseUrl: string;
  readonly maxFileSizeBytes: number;
  readonly pollIntervalMs: number;
}

export class EnvValidationError extends Error {
  public readonly missingOrInvalid: readonly string[];

  constructor(missingOrInvalid: readonly string[]) {
    super(`Invalid client environment configuration: ${missingOrInvalid.join(', ')}`);
    this.name = 'EnvValidationError';
    this.missingOrInvalid = missingOrInvalid;
  }
}

function readRequiredUrl(
  raw: Record<string, string | undefined>,
  key: string,
  errors: string[],
): string {
  const value = raw[key]?.trim();
  if (!value) {
    errors.push(`${key} is required`);
    return '';
  }

  try {
    const parsed = new URL(value);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      errors.push(`${key} must use http or https`);
      return '';
    }
    return parsed.toString().replace(/\/$/, '');
  } catch {
    errors.push(`${key} must be a valid URL`);
    return '';
  }
}

function readPositiveInt(
  raw: Record<string, string | undefined>,
  key: string,
  fallback: number,
  errors: string[],
): number {
  const value = raw[key]?.trim();
  if (!value) {
    return fallback;
  }

  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    errors.push(`${key} must be a positive integer`);
    return fallback;
  }

  return parsed;
}

export function validateClientEnv(raw: Record<string, string | undefined>): AppEnv {
  const errors: string[] = [];

  const appName = raw['VITE_APP_NAME']?.trim() || 'File Drop';
  const appUrl = readRequiredUrl(raw, 'VITE_APP_URL', errors);
  const supabaseUrl = readRequiredUrl(raw, 'VITE_SUPABASE_URL', errors);
  const apiBaseUrl = readRequiredUrl(raw, 'VITE_API_BASE_URL', errors);

  const supabaseAnonKey = raw['VITE_SUPABASE_ANON_KEY']?.trim() ?? '';
  if (!supabaseAnonKey) {
    errors.push('VITE_SUPABASE_ANON_KEY is required');
  }

  const maxFileSizeBytes = readPositiveInt(raw, 'VITE_MAX_FILE_SIZE_BYTES', 26_214_400, errors);
  const pollIntervalMs = readPositiveInt(raw, 'VITE_POLL_INTERVAL_MS', 2_000, errors);

  if (errors.length > 0) {
    throw new EnvValidationError(errors);
  }

  return {
    appName,
    appUrl,
    supabaseUrl,
    supabaseAnonKey,
    apiBaseUrl,
    maxFileSizeBytes,
    pollIntervalMs,
  };
}
