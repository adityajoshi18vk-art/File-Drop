import type { StorageAdapter } from './types.ts';

/**
 * Deletes a known object path AND lists/removes any other objects stored under
 * `<sessionId>/` to catch late uploads that completed via an already-issued
 * signed upload URL after a session expired or was cancelled.
 */
export async function purgeSessionStorageObjects(
  storage: StorageAdapter,
  sessionId: string,
  knownPaths: readonly (string | null | undefined)[] = [],
): Promise<void> {
  const pathSet = new Set<string>();
  for (const path of knownPaths) {
    if (path && path.startsWith(`${sessionId}/`)) {
      pathSet.add(path);
    }
  }

  try {
    const listed = await storage.listSessionObjects(sessionId);
    for (const path of listed) {
      if (path.startsWith(`${sessionId}/`)) {
        pathSet.add(path);
      }
    }
  } catch {
    // Still attempt to delete any explicitly known paths even if listing fails.
  }

  const targets = Array.from(pathSet);
  if (targets.length > 0) {
    await storage.removeObjects(targets);
  }
}
