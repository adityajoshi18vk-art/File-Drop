import { useEffect, useRef, useState } from 'react';
import {
  ApiError,
  getSessionStatus,
  isTerminalStatus,
  type SessionStatusResponse,
} from '../services/sessionsApi';

export interface UseSessionPollingOptions {
  readonly apiBaseUrl: string | null;
  readonly sessionId: string | null;
  readonly secret: string | null;
  readonly intervalMs?: number;
  readonly timeoutMs?: number;
  readonly enabled: boolean;
  readonly onUpdate?: (status: SessionStatusResponse) => void;
  readonly onTerminal?: (status: SessionStatusResponse) => void;
  readonly onUnauthorized?: (error: ApiError) => void;
}

export interface UseSessionPollingState {
  readonly lastStatus: SessionStatusResponse | null;
  readonly transientError: string | null;
  readonly isPolling: boolean;
}

export function useSessionPolling({
  apiBaseUrl,
  sessionId,
  secret,
  intervalMs = 2000,
  timeoutMs = 8000,
  enabled,
  onUpdate,
  onTerminal,
  onUnauthorized,
}: UseSessionPollingOptions): UseSessionPollingState {
  const [lastStatus, setLastStatus] = useState<SessionStatusResponse | null>(null);
  const [transientError, setTransientError] = useState<string | null>(null);
  const [isPolling, setIsPolling] = useState(false);

  const onUpdateRef = useRef(onUpdate);
  onUpdateRef.current = onUpdate;
  const onTerminalRef = useRef(onTerminal);
  onTerminalRef.current = onTerminal;
  const onUnauthorizedRef = useRef(onUnauthorized);
  onUnauthorizedRef.current = onUnauthorized;

  useEffect(() => {
    if (!enabled || !apiBaseUrl || !sessionId || !secret) {
      setIsPolling(false);
      return undefined;
    }

    let cancelled = false;
    let terminalReached = false;
    let inFlight = false;
    let timerId: number | null = null;
    let activeController: AbortController | null = null;

    const clearTimer = () => {
      if (timerId !== null) {
        window.clearInterval(timerId);
        timerId = null;
      }
    };

    const stopPolling = () => {
      clearTimer();
      activeController?.abort();
      activeController = null;
      if (!cancelled) {
        setIsPolling(false);
      }
    };

    const pollOnce = async () => {
      if (cancelled || terminalReached || inFlight) {
        return;
      }
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        return;
      }

      inFlight = true;
      const controller = new AbortController();
      activeController = controller;

      try {
        const status = await getSessionStatus(
          { apiBaseUrl, timeoutMs, signal: controller.signal },
          sessionId,
          secret,
        );
        if (cancelled) return;

        setTransientError(null);
        setLastStatus(status);
        onUpdateRef.current?.(status);

        if (isTerminalStatus(status.status)) {
          terminalReached = true;
          stopPolling();
          onTerminalRef.current?.(status);
        }
      } catch (error) {
        if (cancelled || (error instanceof DOMException && error.name === 'AbortError')) {
          return;
        }
        if (error instanceof ApiError) {
          if (error.status === 401 || error.status === 403 || error.status === 404) {
            terminalReached = true;
            stopPolling();
            onUnauthorizedRef.current?.(error);
            return;
          }
          setTransientError(error.message);
        } else {
          setTransientError('Connection interrupted. Retrying automatically.');
        }
      } finally {
        inFlight = false;
        if (activeController === controller) {
          activeController = null;
        }
      }
    };

    const startInterval = () => {
      if (cancelled || terminalReached || timerId !== null) {
        return;
      }
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        setIsPolling(false);
        return;
      }
      setIsPolling(true);
      void pollOnce();
      timerId = window.setInterval(() => {
        void pollOnce();
      }, intervalMs);
    };

    const handleVisibilityChange = () => {
      if (cancelled || terminalReached) return;
      if (document.visibilityState === 'hidden') {
        clearTimer();
        activeController?.abort();
        activeController = null;
        setIsPolling(false);
      } else {
        startInterval();
      }
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    startInterval();

    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      stopPolling();
    };
  }, [apiBaseUrl, enabled, intervalMs, secret, sessionId, timeoutMs]);

  return { lastStatus, transientError, isPolling };
}
