/**
 * Registers the static app-shell service worker in production builds only.
 * Development servers skip registration to avoid interfering with Vite HMR.
 */
export function registerServiceWorker(): void {
  if (
    !import.meta.env.PROD ||
    typeof navigator === 'undefined' ||
    !('serviceWorker' in navigator)
  ) {
    return;
  }

  window.addEventListener('load', () => {
    void navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => {
      // Fail quietly; File Drop still works normally without offline shell caching.
    });
  });
}
