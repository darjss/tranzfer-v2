import { Api, plans } from "@tranzfer/contracts";
import type { PaidPlanId } from "@tranzfer/contracts";
import { Database } from "@tranzfer/db";
import { Random, RuntimeContext } from "alchemy";
import * as Cloudflare from "@alchemy.run/cloudflare";
import { retain } from "alchemy/RemovalPolicy";
import { sql } from "drizzle-orm";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Record from "effect/Record";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { HttpRouter, HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as Schema from "effect/Schema";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as RpcServer from "effect/rpc/RpcServer";

import { Analytics } from "./analytics";
import { Attempts } from "./attempts";
import { Billing, InvalidWebhook } from "./billing";
import { Deliveries } from "./deliveries";
import { Emails, sendWelcome } from "./emails";
import { FileRequests } from "./file-requests";
import { Interest } from "./interest";
import { LinkTokens } from "./link-tokens";
import { Plans } from "./plans";
import { RateLimiter, bindingLimits } from "./rate-limiter";
import { ApiHandlers, AuthenticatedLive } from "./rpc";
import { SharedLinks } from "./shared-links";
import { Storage } from "./storage";
import { sweep } from "./sweeper";
import { Transfers } from "./transfers";
import { Auth } from "./infrastructure/auth";
import { emailAllowlist, Mail } from "./infrastructure/email";
import { PolarProduct, PolarWebhook, paidPlansOpen, polarAccess } from "./infrastructure/polar";
import { filesStorage, lazy } from "./infrastructure/r2";
import { deployStage, stageName } from "./infrastructure/stage";
import { relayConfig, relayTraces, telemetry } from "./infrastructure/telemetry";
import { App } from "./resources";
import { ApiWorker } from "./worker";

const productProps = (plan: PaidPlanId) => ({
  name: `Tranzfer ${plans[plan].name}`,
  plan,
  priceCents: plans[plan].monthlyUsd * 100,
});

export default ApiWorker.make(
  {
    compatibility: { date: "2026-09-08" },
    dev: { port: 8787, strictPort: true },
    main: import.meta.url,
    placement: { mode: "smart" },
  },
  Effect.gen(function* impl() {
    // This effect also runs at deploy time, when no binding exists, so the D1
    // handle and every secret stay lazy until an invocation reads them.
    const d1 = yield* Cloudflare.D1.QueryDatabase(App);
    const handle = d1.raw.pipe(Effect.provide(RuntimeContext.phantom));
    const linkSecret = yield* Random("LinkSecret");

    const { origin } = yield* Config.schema(Schema.URLFromString, "APP_URL");
    const stage = yield* deployStage;
    // One product per paid plan and one webhook endpoint per stage, created at
    // deploy time by the Polar providers in infra/. Ids and the signing secret
    // reach the Worker as bindings and resolve per invocation. A stage whose
    // paid plans are closed declares none of them.
    const polar = yield* Effect.when(
      Effect.gen(function* polarBilling() {
        const products = {
          pro: yield* PolarProduct("Polar-pro", productProps("pro")).pipe(retain()),
          starter: yield* PolarProduct("Polar-starter", productProps("starter")).pipe(retain()),
          studio: yield* PolarProduct("Polar-studio", productProps("studio")).pipe(retain()),
        };
        return {
          access: yield* polarAccess,
          products: Effect.all({
            pro: lazy(yield* products.pro.id),
            starter: lazy(yield* products.starter.id),
            studio: lazy(yield* products.studio.id),
          }),
          // Local stages have no URL Polar can reach, so they get no endpoint
          // and read Polar directly instead.
          reconcileOnRead: stage === "dev",
          webhookSecret:
            stage === "dev"
              ? Effect.fail(new InvalidWebhook({ reason: "disabled" }))
              : lazy(
                  yield* (yield* PolarWebhook("PolarWebhook", {
                    events: [
                      "subscription.created",
                      "subscription.active",
                      "subscription.updated",
                      "subscription.canceled",
                      "subscription.uncanceled",
                      "subscription.revoked",
                      "subscription.past_due",
                    ],
                    url: `${origin}/api/polar/webhook`,
                  })).secret,
                ),
        };
      }),
      paidPlansOpen,
    );
    const billing = Billing.layer({ appUrl: origin, polar });

    // Rate-limit namespaces are account-wide, so every stage shares the
    // counters and the key carries the stage name.
    const stageKey = yield* stageName;
    const rateLimitClients = yield* Effect.all(
      Record.map(bindingLimits, ({ binding, namespaceId, rule }) =>
        Cloudflare.RateLimit(binding, {
          namespaceId,
          simple: { limit: rule.limit, period: rule.windowSeconds },
        }).asEffect(),
      ),
    );
    const rateLimiter = Layer.succeed(
      RateLimiter,
      RateLimiter.make((name, key) =>
        rateLimitClients[name].limit({ key: `${stageKey}:${key}` }).pipe(
          Effect.map(({ success }) => success),
          // A limiter outage must not lock anyone out.
          Effect.catchTag("RateLimitError", (error) =>
            Effect.logWarning("rate limit check failed", error.message).pipe(Effect.as(true)),
          ),
          Effect.provide(RuntimeContext.phantom),
        ),
      ),
    );

    // Sends through Cloudflare Email Sending as hello@tranzfer.app. The
    // domain is onboarded on the account, so any recipient is allowed.
    const email = yield* Cloudflare.Email.Send(yield* Cloudflare.Email.SendEmail("EMAIL"));
    const execution = yield* Cloudflare.WorkerExecutionContext;
    // Runs after the response, kept alive by the request's waitUntil.
    const background = (effect: Effect.Effect<void>) =>
      execution.waitUntil(effect).pipe(Effect.provide(RuntimeContext.phantom));

    const isolate = yield* Layer.build(
      Layer.mergeAll(
        yield* filesStorage,
        LinkTokens.layer((yield* linkSecret.text).pipe(Effect.provide(RuntimeContext.phantom))),
        Auth.layer(stage, handle, (user, appUrl) =>
          Effect.andThen(
            Analytics.use((analytics) => analytics.capture("signed_up", user.id, {})),
            sendWelcome(user.email, appUrl),
          ),
        ),
        Mail.layer(stage, email, yield* emailAllowlist),
        RpcSerialization.layerJson,
      ).pipe(
        Layer.provideMerge(rateLimiter),
        Layer.provideMerge(Analytics.layer({ background, stage })),
      ),
    );

    // A D1 client belongs to one invocation, so the services over it are
    // rebuilt per request (and per cron run) with a fresh memo map.
    const database = Layer.unwrap(Effect.map(handle, Database.fromD1));
    const domain = Layer.mergeAll(
      SharedLinks.layer,
      billing,
      Emails.layer({ appUrl: origin, background }),
      FileRequests.layer.pipe(Layer.provideMerge(Transfers.layer)),
      Interest.layer({ appUrl: origin }),
    ).pipe(
      Layer.provideMerge(Deliveries.layer),
      Layer.provideMerge(Plans.layer),
      Layer.provideMerge(Attempts.layer),
      Layer.provideMerge(database),
    );
    const perInvocation = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(Effect.provide(domain, { local: true }), Effect.provideContext(isolate));

    // SameSite=Lax keeps cookies off cross-site POSTs, but staging and every
    // pr-<n> preview are same-site with production and run unmerged branches.
    // Browsers always send Origin and Sec-Fetch-Site on a fetch POST; the e2e
    // client, curl and the service binding send neither and pass.
    const sameSiteGuard = <E, R>(
      handler: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
    ) =>
      Effect.gen(function* guard() {
        const { headers } = yield* HttpServerRequest.HttpServerRequest;
        const site = headers["sec-fetch-site"];
        return site === "cross-site" ||
          site === "same-site" ||
          (headers.origin !== undefined && headers.origin !== origin)
          ? HttpServerResponse.empty({ status: 403 })
          : yield* handler;
      });

    // Nearly every cron run lands on a cold isolate, so a run costs ~140 ms
    // of CPU with startup, and a minute schedule on every stage cost more
    // than the plan's monthly CPU allowance. Production sweeps every 5
    // minutes; staging and the pr-<n> previews have no users to wait on a
    // sweep and run hourly.
    yield* Cloudflare.Workers.cron(stage === "staging" ? "0 * * * *" : "*/5 * * * *", () =>
      perInvocation(sweep),
    );

    // The deploy gate reads this route (deploy.yml, preview.yml), so a failing
    // probe names the dependency and the error's tag. The cause can hold SQL and
    // its bound values, so nothing else is kept.
    const health = Effect.gen(function* health() {
      const { db } = yield* Database;
      yield* db
        .run(sql`SELECT 1`)
        .pipe(
          Effect.tapError((error) =>
            Effect.logError("health probe failed", { error: error._tag, probe: "database" }),
          ),
        );
      const storage = yield* Storage;
      yield* storage
        .head("health/probe")
        .pipe(
          Effect.tapError((error) =>
            Effect.logError("health probe failed", { error: error._tag, probe: "storage" }),
          ),
        );
      return HttpServerResponse.jsonUnsafe({ ok: true });
    }).pipe(
      Effect.catch(() =>
        Effect.succeed(HttpServerResponse.jsonUnsafe({ ok: false }, { status: 503 })),
      ),
    );

    const routes = Layer.mergeAll(
      HttpRouter.add(
        "*",
        "/api/auth/*",
        Effect.flatMap(Effect.service(Auth), (auth) => auth.fetch).pipe(
          Effect.provide(database, { local: true }),
          Effect.provideContext(isolate),
        ),
      ),
      HttpRouter.add(
        "POST",
        "/rpc",
        perInvocation(
          sameSiteGuard(
            Effect.flatten(RpcServer.toHttpEffect(Api)).pipe(
              Effect.provide(Layer.mergeAll(ApiHandlers, AuthenticatedLive), { local: true }),
            ),
          ),
        ),
      ),
      HttpRouter.add(
        "POST",
        "/api/polar/webhook",
        perInvocation(
          Effect.gen(function* polarWebhook() {
            const request = yield* HttpServerRequest.HttpServerRequest;
            const body = yield* request.text;
            const status = yield* (yield* Billing).webhook(request.headers, body).pipe(
              Effect.as(204),
              Effect.catchTags({
                // Polar retries a 5xx; a rejected delivery is not worth retrying.
                BillingUnavailable: () => Effect.succeed(503),
                InvalidWebhook: (error) =>
                  Effect.logWarning("polar webhook rejected", error.reason).pipe(Effect.as(401)),
              }),
            );
            return HttpServerResponse.empty({ status });
          }),
        ),
      ),
      HttpRouter.add("GET", "/health", perInvocation(health)),
      HttpRouter.add(
        "POST",
        "/api/telemetry/traces",
        relayTraces(yield* relayConfig).pipe(Effect.provideContext(isolate)),
      ),
    );
    const handle_ = yield* routes.pipe(
      Layer.provide(HttpServer.layerServices),
      HttpRouter.toHttpEffect,
      Effect.provideService(Layer.CurrentMemoMap, yield* Layer.makeMemoMap),
    );
    return { fetch: handle_ };
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Cloudflare.D1.QueryDatabaseBinding,
        Cloudflare.Email.SendBinding,
        Cloudflare.R2.ReadBucketBinding,
        Cloudflare.RateLimitBinding,
        Cloudflare.Workers.CronEventSourceLive,
        FetchHttpClient.layer,
        telemetry,
      ),
    ),
  ),
);
