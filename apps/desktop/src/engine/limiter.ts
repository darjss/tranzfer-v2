/**
 * What one turn may take is about an eighth of a second's worth. So a new limit
 * holds at once, and even at the slowest nobody waits long enough to look dead.
 */
const TURNS_PER_SECOND = 8;
const SMALLEST_TURN = 16 * 1024;
/** What may be caught up after a late timer or a quiet moment. */
const CATCH_UP_MS = 500;

interface Waiting {
  readonly go: (bytes: number) => void;
  readonly most: number;
}

/**
 * Shares one speed limit among everything that moves in one direction, a turn
 * at a time. `limit` is bytes per second and is asked again for every turn, so
 * a change or an hour that ends reaches parts already on their way.
 */
export const limiterOf = (limit: () => number | null, onMoved: (bytes: number) => void) => {
  const queue: Waiting[] = [];
  // When the bytes let through so far are paid for, on a clock that never jumps.
  let paid = 0;
  let timer: NodeJS.Timeout | undefined;
  let waited = 0;
  let waitingSince = 0;

  const left = () => {
    if (queue.length === 0) {
      waited += performance.now() - waitingSince;
    }
  };

  const serve = () => {
    clearTimeout(timer);
    for (let [next] = queue; next !== undefined; [next] = queue) {
      const rate = limit();
      let bytes = next.most;
      if (rate !== null) {
        const now = performance.now();
        paid = Math.max(paid, now - CATCH_UP_MS);
        if (paid > now) {
          timer = setTimeout(serve, paid - now);
          return;
        }
        bytes = Math.min(bytes, Math.max(Math.floor(rate / TURNS_PER_SECOND), SMALLEST_TURN));
        paid += (bytes / rate) * 1000;
      }
      queue.shift();
      left();
      onMoved(bytes);
      next.go(bytes);
    }
  };

  return {
    /** The limit may have changed. */
    changed: serve,
    /** Resolves to how many bytes may move now, `most` or fewer. */
    take: async (most: number, signal: AbortSignal) =>
      await new Promise<number>((resolve, reject) => {
        signal.throwIfAborted();
        const waiting: Waiting = {
          go: (bytes) => {
            signal.removeEventListener("abort", giveUp);
            resolve(bytes);
          },
          most,
        };
        const giveUp = () => {
          queue.splice(queue.indexOf(waiting), 1);
          left();
          reject(signal.reason);
        };
        signal.addEventListener("abort", giveUp, { once: true });
        queue.push(waiting);
        if (queue.length === 1) {
          waitingSince = performance.now();
          serve();
        }
      }),
    /** For how many milliseconds the limit has held something back so far. */
    waited: () => waited + (queue.length === 0 ? 0 : performance.now() - waitingSince),
  };
};
