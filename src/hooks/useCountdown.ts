import { useEffect, useRef, useState } from 'react';

export interface UseCountdownOptions {
  /** Initial seconds remaining when no expiresAt timestamp is provided. */
  initialSeconds?: number;
  /** Optional UTC epoch milliseconds when the session expires. */
  expiresAtMs?: number;
  /** Pause ticking when true (e.g., static preview or stopped session). */
  paused?: boolean;
  /** Called once when the timer reaches 0. */
  onExpire?: () => void;
}

function computeRemaining(expiresAtMs: number): number {
  return Math.max(0, Math.ceil((expiresAtMs - Date.now()) / 1000));
}

export function useCountdown({
  initialSeconds = 600,
  expiresAtMs,
  paused = false,
  onExpire,
}: UseCountdownOptions) {
  const [secondsRemaining, setSecondsRemaining] = useState<number>(() =>
    expiresAtMs !== undefined ? computeRemaining(expiresAtMs) : Math.max(0, initialSeconds),
  );
  const expiredNotifiedRef = useRef(false);
  const onExpireRef = useRef(onExpire);
  onExpireRef.current = onExpire;

  useEffect(() => {
    expiredNotifiedRef.current = false;
    setSecondsRemaining(
      expiresAtMs !== undefined ? computeRemaining(expiresAtMs) : Math.max(0, initialSeconds),
    );
  }, [expiresAtMs, initialSeconds]);

  useEffect(() => {
    if (paused) {
      return undefined;
    }

    if (secondsRemaining <= 0) {
      if (!expiredNotifiedRef.current) {
        expiredNotifiedRef.current = true;
        onExpireRef.current?.();
      }
      return undefined;
    }

    const intervalId = window.setInterval(() => {
      setSecondsRemaining((prev) => {
        const next =
          expiresAtMs !== undefined ? computeRemaining(expiresAtMs) : Math.max(0, prev - 1);
        if (next <= 0 && !expiredNotifiedRef.current) {
          expiredNotifiedRef.current = true;
          onExpireRef.current?.();
        }
        return next;
      });
    }, 1000);

    return () => window.clearInterval(intervalId);
  }, [expiresAtMs, paused, secondsRemaining]);

  return {
    secondsRemaining,
    isExpired: secondsRemaining <= 0,
    isLow: secondsRemaining > 0 && secondsRemaining <= 60,
  };
}
