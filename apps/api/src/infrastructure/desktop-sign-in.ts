import { DesktopAuthorize, DesktopExchange, UserId } from "@tranzfer/contracts";
import { APIError, createAuthEndpoint, sensitiveSessionMiddleware } from "better-auth/api";
import { setSessionCookie } from "better-auth/cookies";
import type { BetterAuthPlugin } from "better-auth/types";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Schema from "effect/Schema";

const CODE_TTL_MS = 60_000;

const Grant = Schema.fromJsonString(Schema.Struct({ challenge: Schema.String, userId: UserId }));

const s256 = async (text: string) =>
  Base64Url.encode(
    new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))),
  );

const identifier = async (code: string) => `desktop:${await s256(code)}`;

const refused = () => new APIError("BAD_REQUEST", { message: "Invalid or expired code" });

/**
 * Signs in the desktop app through the system browser. Better Auth's own
 * plugins don't fit: a one-time token hands over the browser's session, so
 * signing out of the app would sign out the browser, and neither it nor device
 * authorization binds the code to the app that asked.
 *
 * The code is stored hashed, lives a minute and is consumed by the first
 * exchange, right verifier or not.
 */
export const desktopSignIn: BetterAuthPlugin = {
  endpoints: {
    // Better Auth's origin check covers this: it carries a cookie, so a request
    // from any other origin, a sibling preview included, is refused.
    desktopAuthorize: createAuthEndpoint(
      "/desktop/authorize",
      {
        body: Schema.toStandardSchemaV1(DesktopAuthorize),
        method: "POST",
        use: [sensitiveSessionMiddleware],
      },
      async (ctx) => {
        // Better Auth generated this id, as in Auth.session.
        const userId = UserId.make(ctx.context.session.user.id);
        if (userId !== ctx.body.userId) {
          throw new APIError("CONFLICT", { message: "Signed in as someone else" });
        }
        const code = Base64Url.encode(crypto.getRandomValues(new Uint8Array(32)));
        await ctx.context.internalAdapter.createVerificationValue({
          expiresAt: new Date(Date.now() + CODE_TTL_MS),
          identifier: await identifier(code),
          value: Schema.encodeSync(Grant)({ challenge: ctx.body.challenge, userId }),
        });
        return await ctx.json({ code });
      },
    ),
    desktopToken: createAuthEndpoint(
      "/desktop/token",
      { body: Schema.toStandardSchemaV1(DesktopExchange), method: "POST" },
      async (ctx) => {
        const adapter = ctx.context.internalAdapter;
        const row = await adapter.consumeVerificationValue(await identifier(ctx.body.code));
        if (row === null) {
          throw refused();
        }
        const grant = Schema.decodeSync(Grant)(row.value);
        if (grant.challenge !== (await s256(ctx.body.verifier))) {
          throw refused();
        }
        const user = await adapter.findUserById(grant.userId);
        if (user === null) {
          throw refused();
        }
        const session = await adapter.createSession(user.id);
        await setSessionCookie(ctx, { session, user });
        return await ctx.json({ ok: true });
      },
    ),
  },
  id: "desktop-sign-in",
};
