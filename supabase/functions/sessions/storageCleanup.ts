import type { StorageAdapter } from './types.ts';

export interface PurgeSessionStorageResult {
  readonly listSucceeded: boolean;
  readonly deletedPaths: readonly string[];
}

/**
 * Deletes every known object path (including all `issued_upload_paths`) AND lists/removes
 * any other objects stored under `<sessionId>/` to catch late uploads arriving via
 * previously issued signed upload URLs after a session expired or was cancelled.
 *
 * Returns `listSucceeded: false` when listing fails so callers do NOT falsely mark
 * storage deletion confirmed or report `file_deleted: true` to users.
 */
export async function purgeSessionStorageObjects(
  storage: StorageAdapter,
  sessionId: string,
  knownPaths: readonly (string | null | undefined)[] = [],
): Promise<PurgeSessionStorageResult> {
  const pathSet = new Set<string>();
  for (const path of knownPaths) {
    if (path && path.startsWith(`${sessionId}/`)) {
      pathSet.add(path);
    }
  }

  let listSucceeded = true;
  try {
    const listed = await storage.listSessionObjects(sessionId);
    for (const path of listed) {
      if (path.startsWith(`${sessionId}/`)) {
        pathSet.add(path);
      }
    }
  } catch {
    // Still attempt to delete any explicitly known paths, but report incomplete listing.
    listSucceeded = false;
  }

  const targets = Array.from(pathSet);
  if (targets.length > 0) {
    await storage.removeObjects(targets);
  }

  return {
    listSucceeded,
    deletedPaths: targets,
  };
}
