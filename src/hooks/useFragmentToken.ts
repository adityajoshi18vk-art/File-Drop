import { useCallback, useEffect, useRef, useState } from 'react';

/**
 * Reads a sensitive token (such as a QR join token) from the URL hash fragment once,
 * immediately strips the fragment from the address bar via history.replaceState,
 * and never persists the token to localStorage or sessionStorage.
 *
 * The token lives only in a ref so it is not duplicated across React renders,
 * and callers should call consumeToken() or clearToken() immediately after use.
 */
export function useFragmentToken() {
  const tokenRef = useRef<string | null>(null);
  const [hasToken, setHasToken] = useState(false);

  useEffect(() => {
    const rawHash = window.location.hash;
    if (!rawHash || rawHash === '#') {
      return;
    }

    const extracted = decodeURIComponent(rawHash.slice(1)).trim();
    // Strip the fragment immediately so it does not remain visible in the address bar.
    window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}`);

    if (extracted.length > 0) {
      tokenRef.current = extracted;
      setHasToken(true);
    }

    return () => {
      tokenRef.current = null;
    };
  }, []);

  const consumeToken = useCallback((): string | null => {
    const token = tokenRef.current;
    tokenRef.current = null;
    if (token !== null) {
      setHasToken(false);
    }
    return token;
  }, []);

  const clearToken = useCallback(() => {
    tokenRef.current = null;
    setHasToken(false);
  }, []);

  return { hasToken, consumeToken, clearToken };
}
