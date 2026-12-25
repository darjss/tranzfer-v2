import * as Schema from "effect/Schema";

/** A minute of the day by the clock on this computer's wall. */
const Minute = Schema.Int.check(Schema.isBetween({ maximum: 1439, minimum: 0 }));

/** When limits apply, every day. `to` before `from` runs past midnight; the same twice is all day. */
export const Hours = Schema.Struct({ from: Minute, to: Minute });
export type Hours = typeof Hours.Type;

/** In Mbps. Any slower, and one part takes most of an hour that a crash can lose. */
export const SLOWEST = 1;
export const FASTEST = 100_000;
const Mbps = Schema.Finite.check(Schema.isBetween({ maximum: FASTEST, minimum: SLOWEST }));

/** How fast this computer may send and receive, everything on it together. Null is no limit. */
export const Limits = Schema.Struct({
  hours: Schema.NullOr(Hours),
  receiveMbps: Schema.NullOr(Mbps),
  sendMbps: Schema.NullOr(Mbps),
});
export type Limits = typeof Limits.Type;

export const Pace = Schema.Struct({
  limits: Limits,
  /** Awake and without limits until nothing is left to do. It ends by itself. */
  overnight: Schema.Boolean,
});
export type Pace = typeof Pace.Type;
