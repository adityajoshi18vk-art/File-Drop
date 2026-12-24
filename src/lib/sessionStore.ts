/**
 * Active session persistence strictly inside `sessionStorage` (tab-scoped).
 * Secrets MUST NEVER be written to `localStorage`.
 */

const RECEIVER_KEY = 'filedrop:receiver';
const SENDER_KEY = 'filedrop:sender';

export interface StoredReceiverSession {
  readonly id: string;
  readonly receiverSecret: string;
  readonly matchNumber: number;
  readonly expiresAt: string;
}

export interface StoredSenderSession {
  readonly id: string;
  readonly senderSecret: string;
  readonly matchNumber: number;
  readonly expiresAt: string;
  readonly matchVerified: boolean;
}

function getSafeSessionStorage(): Storage | null {
  try {
    return typeof window !== 'undefined' ? window.sessionStorage : null;
  } catch {
    return null;
  }
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isValidExpiry(expiresAt: string): boolean {
  const ms = Date.parse(expiresAt);
  return Number.isFinite(ms) && ms > Date.now();
}

export function saveReceiverSession(session: StoredReceiverSession): void {
  const storage = getSafeSessionStorage();
  if (!storage) return;
  try {
    storage.setItem(RECEIVER_KEY, JSON.stringify(session));
  } catch {
    // Storage quota or privacy mode; caller still keeps state in memory for the session.
  }
}

export function loadReceiverSession(): StoredReceiverSession | null {
  const storage = getSafeSessionStorage();
  if (!storage) return null;
  try {
    const raw = storage.getItem(RECEIVER_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (
      !isNonEmptyString(parsed['id']) ||
      !isNonEmptyString(parsed['receiverSecret']) ||
      typeof parsed['matchNumber'] !== 'number' ||
      !isNonEmptyString(parsed['expiresAt'])
    ) {
      storage.removeItem(RECEIVER_KEY);
      return null;
    }
    if (!isValidExpiry(parsed['expiresAt'])) {
      storage.removeItem(RECEIVER_KEY);
      return null;
    }
    return {
      id: parsed['id'],
      receiverSecret: parsed['receiverSecret'],
      matchNumber: parsed['matchNumber'],
      expiresAt: parsed['expiresAt'],
    };
  } catch {
    storage.removeItem(RECEIVER_KEY);
    return null;
  }
}

export function clearReceiverSession(): void {
  const storage = getSafeSessionStorage();
  if (!storage) return;
  try {
    storage.removeItem(RECEIVER_KEY);
  } catch {
    // Ignore storage removal errors.
  }
}

export function saveSenderSession(session: StoredSenderSession): void {
  const storage = getSafeSessionStorage();
  if (!storage) return;
  try {
    storage.setItem(SENDER_KEY, JSON.stringify(session));
  } catch {
    // Ignore storage write errors.
  }
}

export function loadSenderSession(): StoredSenderSession | null {
  const storage = getSafeSessionStorage();
  if (!storage) return null;
  try {
    const raw = storage.getItem(SENDER_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (
      !isNonEmptyString(parsed['id']) ||
      !isNonEmptyString(parsed['senderSecret']) ||
      typeof parsed['matchNumber'] !== 'number' ||
      !isNonEmptyString(parsed['expiresAt']) ||
      typeof parsed['matchVerified'] !== 'boolean'
    ) {
      storage.removeItem(SENDER_KEY);
      return null;
    }
    if (!isValidExpiry(parsed['expiresAt'])) {
      storage.removeItem(SENDER_KEY);
      return null;
    }
    return {
      id: parsed['id'],
      senderSecret: parsed['senderSecret'],
      matchNumber: parsed['matchNumber'],
      expiresAt: parsed['expiresAt'],
      matchVerified: parsed['matchVerified'],
    };
  } catch {
    storage.removeItem(SENDER_KEY);
    return null;
  }
}

export function clearSenderSession(): void {
  const storage = getSafeSessionStorage();
  if (!storage) return;
  try {
    storage.removeItem(SENDER_KEY);
  } catch {
    // Ignore storage removal errors.
  }
}
