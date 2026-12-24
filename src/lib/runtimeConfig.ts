import { validateClientEnv, type AppEnv } from './env';

export type RuntimeConfigResult =
  { readonly ok: true; readonly config: AppEnv } | { readonly ok: false; readonly message: string };

/**
 * Safely reads client configuration from Vite's environment variables.
 * Never reads or requires server-side secrets.
 */
export function getRuntimeConfig(): RuntimeConfigResult {
  try {
    const config = validateClientEnv(import.meta.env as Record<string, string | undefined>);
    return { ok: true, config };
  } catch (error) {
    const message =
      error instanceof Error
        ? error.message
        : 'Client environment variables are missing or invalid.';
    return { ok: false, message };
  }
}
