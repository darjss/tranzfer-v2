import * as Schema from "effect/Schema";

import { UserId } from "./auth";

/** 32 random bytes, or a SHA-256 of some, as unpadded base64url. */
const Bytes32 = Schema.String.check(Schema.isPattern(/^[\w-]{43}$/u));

/**
 * What the desktop app puts in the query of the web confirm page. `challenge`
 * is the S256 of a verifier that never leaves the app, `port` is its listener
 * on 127.0.0.1 and `state` ties the answer to this one sign-in.
 */
export const DesktopSignIn = Schema.Struct({
  challenge: Bytes32,
  port: Schema.NumberFromString.check(
    Schema.isInt(),
    Schema.isBetween({ maximum: 65_535, minimum: 1024 }),
  ),
  state: Bytes32,
});
export type DesktopSignIn = typeof DesktopSignIn.Type;

/**
 * `POST /api/auth/desktop/authorize`, from the confirm page's own origin.
 * `userId` is the account the page showed. Another tab can change who the
 * browser is signed in as, and then the answer is 409.
 */
export const DesktopAuthorize = Schema.Struct({ challenge: Bytes32, userId: UserId });

/** The one-time code the confirm page hands to the app's listener. */
export const DesktopCode = Schema.Struct({ code: Bytes32 });

/** `POST /api/auth/desktop/token`, from the app. Answers with a session cookie. */
export const DesktopExchange = Schema.Struct({ code: Bytes32, verifier: Bytes32 });
export type DesktopExchange = typeof DesktopExchange.Type;
