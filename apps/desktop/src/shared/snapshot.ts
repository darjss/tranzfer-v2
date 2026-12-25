import * as Schema from "effect/Schema";

/** Why the app is signed out, when it isn't simply that nobody signed in. */
export const Notice = Schema.Literals([
  "browser",
  "cancelled",
  "expired",
  "listener",
  "refused",
  "timedOut",
  "unreachable",
]);
export type Notice = typeof Notice.Type;

export const Account = Schema.TaggedUnion({
  /** A saved session is being read or checked. */
  Checking: {},
  SignedIn: {
    email: Schema.String,
    name: Schema.String,
    /** Tranzfer answered the last check. When false, the name comes from this computer. */
    online: Schema.Boolean,
    /** The session is in the OS keychain. When false, quitting the app signs it out. */
    saved: Schema.Boolean,
    signOutFailed: Schema.Boolean,
  },
  SignedOut: { notice: Schema.NullOr(Notice) },
  /** There is a session, but neither Tranzfer nor this computer can say whose. */
  Unreachable: {},
  /** The system browser has the sign-in page open. */
  Waiting: {},
});
export type Account = typeof Account.Type;

/** Everything the window shows. Main sends a whole one on every change. */
export const Snapshot = Schema.Struct({
  account: Account,
  engine: Schema.Literals(["starting", "running", "restarting"]),
  /** The server's host, when it isn't production. */
  server: Schema.NullOr(Schema.String),
  /** Null where this build can't register itself, such as a dev run. */
  startAtLogin: Schema.NullOr(Schema.Boolean),
  /** False on a Linux desktop without a tray, where closing minimizes instead. */
  tray: Schema.Boolean,
});
export type Snapshot = typeof Snapshot.Type;

/** Everything the window can ask for. */
export const Intent = Schema.TaggedUnion({
  CancelSignIn: {},
  Quit: {},
  /** The window has its listener on and wants the current snapshot. */
  Ready: {},
  SetStartAtLogin: { enabled: Schema.Boolean },
  SignIn: {},
  SignOut: {},
});
export type Intent = typeof Intent.Type;
