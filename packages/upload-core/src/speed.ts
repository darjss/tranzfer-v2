// Speed counts only confirmed bytes, over about the last half minute. Socket
// progress runs ahead of the server (the OS buffers a burst at the start), so
// it never feeds speed or time left.
const SPEED_WINDOW_MS = 30_000;

/**
 * Bytes per second from the newest sample at least a window old (or the start,
 * early on) to this confirmation, which joins `samples`.
 */
export const confirmedSpeed = (samples: { at: number; confirmed: number }[], confirmed: number) => {
  const now = Date.now();
  samples.push({ at: now, confirmed });
  while (samples.length > 2 && now - (samples[1]?.at ?? now) >= SPEED_WINDOW_MS) {
    samples.shift();
  }
  const [base] = samples;
  return base === undefined || now === base.at
    ? 0
    : ((confirmed - base.confirmed) / (now - base.at)) * 1000;
};
