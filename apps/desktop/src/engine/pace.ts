import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import type { Hours, LimitChange, Pace as Settings } from "../shared/pace";
import type { Job } from "../shared/transfers";
import { JobStore } from "./job-store";
import { laneOf } from "./lane";
import { LocalDatabase } from "./local-database";

// Six streams fill a fast line to R2, as in the browser (docs/BENCHMARKS.md).
// The whole engine shares them, so jobs side by side don't multiply sockets.
const SEND_STREAMS = 6;
/** Under a limit each stream gets at least this, so parts land often and a crash costs one or two. */
const STREAM_BYTES_PER_SECOND = 1_000_000;
/** Files at once for the whole engine, one connection each, as the web saves a folder. */
const RECEIVE_STREAMS = 3;

const OFFICE_HOURS: Hours = { from: 9 * 60, to: 18 * 60 };
const BYTES_PER_MBIT = 125_000;
const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
const REMEMBERED_FOR_MS = 7 * DAY_MS;
/** Two a day. Past two months a time of day means nothing. */
const MOST_TURNS = 120;

const Row = Schema.Struct({
  hours_from: Schema.NullOr(Schema.Int),
  hours_to: Schema.NullOr(Schema.Int),
  overnight: Schema.Int,
  receive_mbps: Schema.NullOr(Schema.Finite),
  receive_speed: Schema.NullOr(Schema.Finite),
  receive_speed_at: Schema.NullOr(Schema.Int),
  send_mbps: Schema.NullOr(Schema.Finite),
  send_speed: Schema.NullOr(Schema.Finite),
  send_speed_at: Schema.NullOr(Schema.Int),
});
const decodeRow = Schema.decodeUnknownEffect(Row);

// Hours are read off the clock on the wall for every turn, never planned ahead.
// So a clock that was changed, by hand or for summer, is simply right again.
const isWithin = ({ from, to }: Hours, at: number) => {
  const date = new Date(at);
  const minute = date.getHours() * 60 + date.getMinutes();
  if (from === to) {
    return true;
  }
  return from < to ? minute >= from && minute < to : minute >= from || minute < to;
};

const offsetAt = (at: number) => new Date(at).getTimezoneOffset();

/** When the hours next begin or end. */
const nextTurn = (hours: Hours, at: number) => {
  const today = new Date(at);
  const turns = [0, 1, 2].flatMap((day) =>
    [hours.from, hours.to].map((minute) =>
      new Date(today.getFullYear(), today.getMonth(), today.getDate() + day, 0, minute).getTime(),
    ),
  );
  const turn = Math.min(...turns.filter((moment) => moment > at));
  // Around a change to or from summer time an hour comes twice or not at all,
  // and `Date` names only one of the two. There the clock is read minute by minute.
  if (offsetAt(at - DAY_MS) !== offsetAt(turn)) {
    const is = isWithin(hours, at);
    for (let next = (Math.floor(at / MINUTE_MS) + 1) * MINUTE_MS; next < turn; next += MINUTE_MS) {
      if (isWithin(hours, next) !== is) {
        return next;
      }
    }
  }
  return turn;
};

const recent = (speed: number | null, at: number | null) =>
  at !== null && Date.now() - at < REMEMBERED_FOR_MS ? speed : null;

const make = Effect.gen(function* makePace() {
  const { db } = yield* LocalDatabase;
  const store = yield* JobStore;
  const row = yield* Effect.orDie(decodeRow(db.prepare("SELECT * FROM pace").get()));
  const writeLimits = db.prepare(
    "UPDATE pace SET hours_from = ?, hours_to = ?, receive_mbps = ?, send_mbps = ?",
  );
  const writeOvernight = db.prepare("UPDATE pace SET overnight = ?");
  const writeSendSpeed = db.prepare("UPDATE pace SET send_speed = ?, send_speed_at = ?");
  const writeReceiveSpeed = db.prepare("UPDATE pace SET receive_speed = ?, receive_speed_at = ?");

  let settings: Settings = {
    limits: {
      hours:
        row.hours_from === null || row.hours_to === null
          ? null
          : { from: row.hours_from, to: row.hours_to },
      receiveMbps: row.receive_mbps,
      sendMbps: row.send_mbps,
    },
    overnight: row.overnight === 1,
  };

  /** The limit at a moment, in bytes per second. Null is none. */
  const limitAt = (kind: Job["kind"], at: number) => {
    const { limits, overnight } = settings;
    const mbps = kind === "upload" ? limits.sendMbps : limits.receiveMbps;
    return overnight || mbps === null || (limits.hours !== null && !isWithin(limits.hours, at))
      ? null
      : mbps * BYTES_PER_MBIT;
  };

  const download = laneOf({
    limit: () => limitAt("download", Date.now()),
    ranks: store.ranks,
    remembered: recent(row.receive_speed, row.receive_speed_at),
    save: (speed) => {
      writeReceiveSpeed.run(speed, Date.now());
    },
    streams: () => RECEIVE_STREAMS,
  });
  const upload = laneOf({
    limit: () => limitAt("upload", Date.now()),
    ranks: store.ranks,
    remembered: recent(row.send_speed, row.send_speed_at),
    save: (speed) => {
      writeSendSpeed.run(speed, Date.now());
    },
    streams: () => {
      const limit = limitAt("upload", Date.now());
      return limit === null
        ? SEND_STREAMS
        : Math.min(Math.ceil(limit / STREAM_BYTES_PER_SECOND), SEND_STREAMS);
    },
  });
  const changed = () => {
    download.changed();
    upload.changed();
  };

  return {
    /**
     * When `bytes` more will be through, through every hour with and without a
     * limit on the way. Null when nothing measured says how fast.
     */
    arrival: (kind: Job["kind"], bytes: number, limited = true) => {
      const lane = kind === "upload" ? upload : download;
      const { hours } = settings.limits;
      const filled = lane.filled();
      const line = lane.line();
      let at = Date.now();
      let left = bytes;
      for (let turn = 0; turn < MOST_TURNS; turn += 1) {
        const limit = limited ? limitAt(kind, at) : null;
        // A line never measured without the limit still carries what it fills.
        const speed = limit === null ? line : line === null && limit <= filled ? limit : line;
        if (speed === null) {
          return null;
        }
        const pace = Math.min(speed, limit ?? speed);
        const end = at + (left / pace) * 1000;
        const next = limited && hours !== null ? nextTurn(hours, at) : end;
        if (end <= next) {
          return end;
        }
        left -= ((next - at) / 1000) * pace;
        at = next;
      }
      return null;
    },
    /** The order or the clock may have changed. */
    changed,
    download,
    /** Whether a limit holds this direction back at some time from now on. */
    isLimited: (kind: Job["kind"]) => {
      const { limits, overnight } = settings;
      return !overnight && (kind === "upload" ? limits.sendMbps : limits.receiveMbps) !== null;
    },
    setLimits: (change: LimitChange) => {
      const { hours: before } = settings.limits;
      const hours =
        change.hours === undefined
          ? before
          : change.hours && { ...OFFICE_HOURS, ...before, ...change.hours };
      const limits = { ...settings.limits, ...change, hours };
      const { receiveMbps, sendMbps } = limits;
      writeLimits.run(hours?.from ?? null, hours?.to ?? null, receiveMbps, sendMbps);
      settings = { ...settings, limits };
      changed();
    },
    setOvernight: (overnight: boolean) => {
      writeOvernight.run(overnight ? 1 : 0);
      settings = { ...settings, overnight };
      changed();
    },
    settings: () => settings,
    upload,
  };
});

/** How fast this computer may move bytes, how fast it does, and when they will be through. */
export class Pace extends Context.Service<Pace, Effect.Success<typeof make>>()(
  "tranzfer/desktop/Pace",
) {
  static readonly layer = Layer.effect(Pace, make);
}
