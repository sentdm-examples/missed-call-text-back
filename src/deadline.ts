export type Settled<T> = { done: true; value: T } | { done: true; error: unknown } | { done: false };

/**
 * Waits for `promise` at most `ms` milliseconds. It never rejects: a rejection comes back as
 * `{ done: true, error }`, and a promise still pending at the deadline as `{ done: false }`,
 * so the caller can let it finish in the background. The timer is cleared either way.
 */
export async function settleWithin<T>(promise: Promise<T>, ms: number): Promise<Settled<T>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<Settled<T>>((resolve) => {
    timer = setTimeout(() => resolve({ done: false }), ms);
  });
  try {
    return await Promise.race([
      promise.then(
        (value): Settled<T> => ({ done: true, value }),
        (error: unknown): Settled<T> => ({ done: true, error }),
      ),
      late,
    ]);
  } finally {
    clearTimeout(timer);
  }
}
