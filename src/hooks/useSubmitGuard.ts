import { useCallback, useRef, useState } from 'react';

function isPromiseLike<T>(value: unknown): value is PromiseLike<T> {
  return (
    (typeof value === 'object' || typeof value === 'function') &&
    value !== null &&
    'then' in value &&
    typeof (value as { then?: unknown }).then === 'function'
  );
}

/**
 * Prevents accidental duplicate submissions using a synchronous ref lock
 * paired with React state for accessible loading/disabled UI updates.
 * Synchronous actions release immediately to avoid flashing a loading state.
 */
export function useSubmitGuard() {
  const lockRef = useRef(false);
  const [isSubmitting, setIsSubmitting] = useState(false);

  const run = useCallback(<T>(action: () => Promise<T> | T): Promise<T | undefined> => {
    if (lockRef.current) {
      return Promise.resolve(undefined);
    }
    lockRef.current = true;
    setIsSubmitting(true);

    try {
      const result = action();
      if (isPromiseLike<T>(result)) {
        return Promise.resolve(result).finally(() => {
          lockRef.current = false;
          setIsSubmitting(false);
        });
      }
      lockRef.current = false;
      setIsSubmitting(false);
      return Promise.resolve(result);
    } catch (error) {
      lockRef.current = false;
      setIsSubmitting(false);
      return Promise.reject(error);
    }
  }, []);

  return { isSubmitting, run };
}
