/**
 * Runs `fn` over `items`, at most `limit` at a time, keeping the order. After the first failure no item is started and the
 * signal aborts the running ones; it rejects only once every running call has ended, so nothing writes after the caller cleans up.
 */
export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T, signal: AbortSignal) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  const stop = new AbortController();
  let failure: { error: unknown } | null = null;
  let next = 0;
  const worker = async () => {
    while (!failure && next < items.length) {
      const i = next++;
      try {
        out[i] = await fn(items[i] as T, stop.signal);
      } catch (error) {
        failure ??= { error };
        stop.abort();
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  if (failure) throw (failure as { error: unknown }).error;
  return out;
}
