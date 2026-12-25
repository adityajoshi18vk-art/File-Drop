import { useEffect, useState } from 'react';

export interface NetworkStatus {
  readonly isOnline: boolean;
  readonly justReconnected: boolean;
}

export function useNetworkStatus(): NetworkStatus {
  const [isOnline, setIsOnline] = useState<boolean>(() =>
    typeof navigator !== 'undefined' ? navigator.onLine : true,
  );
  const [justReconnected, setJustReconnected] = useState(false);

  useEffect(() => {
    let timerId: number | null = null;

    const handleOffline = () => {
      if (timerId !== null) {
        window.clearTimeout(timerId);
        timerId = null;
      }
      setJustReconnected(false);
      setIsOnline(false);
    };

    const handleOnline = () => {
      setIsOnline(true);
      setJustReconnected(true);
      if (timerId !== null) {
        window.clearTimeout(timerId);
      }
      timerId = window.setTimeout(() => {
        setJustReconnected(false);
        timerId = null;
      }, 4000);
    };

    window.addEventListener('offline', handleOffline);
    window.addEventListener('online', handleOnline);

    return () => {
      window.removeEventListener('offline', handleOffline);
      window.removeEventListener('online', handleOnline);
      if (timerId !== null) {
        window.clearTimeout(timerId);
      }
    };
  }, []);

  return { isOnline, justReconnected };
}
