const SECRET_BYTES_LENGTH = 32; // 256 bits of CSPRNG entropy

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i] ?? 0);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function bytesToHex(bytes: Uint8Array): string {
  let hex = '';
  for (let i = 0; i < bytes.length; i += 1) {
    hex += (bytes[i] ?? 0).toString(16).padStart(2, '0');
  }
  return hex;
}

/**
 * Generates a 32-byte (256-bit) cryptographically random bearer token encoded as base64url.
 */
export function generateOpaqueSecret(): string {
  const bytes = new Uint8Array(SECRET_BYTES_LENGTH);
  crypto.getRandomValues(bytes);
  return bytesToBase64Url(bytes);
}

/**
 * Generates a cryptographically random two-digit match number (0..99) using
 * rejection sampling to avoid modulo bias.
 */
export function generateMatchNumber(): number {
  const buffer = new Uint8Array(1);
  // 200 is the largest multiple of 100 below 256.
  while (true) {
    crypto.getRandomValues(buffer);
    const value = buffer[0] ?? 255;
    if (value < 200) {
      return value % 100;
    }
  }
}

/**
 * Generates a cryptographically random 6-digit collection code ('000000'..'999999')
 * using rejection sampling over Uint32Array to avoid modulo bias.
 */
export function generateCollectionCode(): string {
  const buffer = new Uint32Array(1);
  // 4,294,000,000 is the largest multiple of 1,000,000 below 2^32 (4,294,967,296).
  while (true) {
    crypto.getRandomValues(buffer);
    const value = buffer[0] ?? 4_294_967_295;
    if (value < 4_294_000_000) {
      return String(value % 1_000_000).padStart(6, '0');
    }
  }
}

/**
 * Computes a keyed lowercase HMAC-SHA-256 hex digest using Web Crypto.
 * Used for low-entropy 6-digit collection codes so an offline DB dump without
 * CODE_HMAC_KEY cannot be trivially brute-forced.
 */
export async function hmacSha256Hex(secretKey: string, value: string): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secretKey),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(value));
  return bytesToHex(new Uint8Array(signature));
}

/**
 * Computes a lowercase SHA-256 hex digest using Web Crypto.
 *
 * NOTE: SHA-256 is appropriate ONLY for high-entropy secrets (>= 128 bits, here 256 bits).
 * Do NOT use plain SHA-256 for low-entropy 6-digit codes; the future code flow must use
 * a keyed HMAC-SHA-256 with a server-side pepper plus rate limiting and sender approval.
 */
export async function sha256Hex(value: string): Promise<string> {
  const encoded = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest('SHA-256', encoded);
  return bytesToHex(new Uint8Array(digest));
}

/**
 * Constant-time string comparison over UTF-8 byte arrays.
 */
export function constantTimeEqual(a: string, b: string): boolean {
  const encoder = new TextEncoder();
  const aBytes = encoder.encode(a);
  const bBytes = encoder.encode(b);

  if (aBytes.length !== bBytes.length) {
    return false;
  }

  let diff = 0;
  for (let i = 0; i < aBytes.length; i += 1) {
    diff |= (aBytes[i] ?? 0) ^ (bBytes[i] ?? 0);
  }
  return diff === 0;
}

/**
 * Constant-time comparison for variable-length secrets (e.g. CLEANUP_SECRET).
 * Hashes both inputs with SHA-256 first so length mismatches cannot leak via timing.
 */
export async function constantTimeEqualHashed(a: string, b: string): Promise<boolean> {
  const [hashA, hashB] = await Promise.all([sha256Hex(a), sha256Hex(b)]);
  return constantTimeEqual(hashA, hashB);
}
