import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";

import * as Alchemy from "alchemy";
import * as Axiom from "@alchemy.run/axiom";
import * as Cloudflare from "@alchemy.run/cloudflare";
import { Stage } from "alchemy/Stage";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Match from "effect/Match";

import ApiWorkerLive from "../apps/api/src/index";
import { ApiWorker } from "../apps/api/src/worker";
import { paidPlansOpen } from "../apps/api/src/infrastructure/polar";
import { isPreviewStage, ownsAxiom, stageName } from "../apps/api/src/infrastructure/stage";
import { polarProviders } from "./polar-provider";

const envFile = new URL("../.env", import.meta.url);
if (existsSync(envFile)) {
  process.loadEnvFile(envFile);
}

// The commit being deployed. The API Worker binds it as GIT_SHA and the web
// build inlines it, so every span says which build made it.
const gitSha =
  process.env.GIT_SHA ?? execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf-8" }).trim();
process.env.GIT_SHA = gitSha;

const webRoot = new URL("../apps/web", import.meta.url).pathname;

export default Alchemy.Stack(
  "tranzfer",
  {
    // Axiom credentials resolve when the providers build, so only the stages
    // that own Axiom resources add the provider and need Axiom setup.
    providers: Layer.unwrap(
      stageName.pipe(
        Effect.map((stage) =>
          ownsAxiom(stage)
            ? Layer.mergeAll(Cloudflare.providers(), polarProviders(), Axiom.providers())
            : Layer.mergeAll(Cloudflare.providers(), polarProviders()),
        ),
      ),
    ),
    state: Cloudflare.state(),
  },
  Effect.gen(function* provision() {
    const api = yield* ApiWorker;
    const stage = yield* Stage;
    const domain = Match.value(stage).pipe(
      Match.when("production", () => "tranzfer.app"),
      Match.when("staging", () => "staging.tranzfer.app"),
      // One level under the zone so Universal SSL covers it.
      Match.when(isPreviewStage, (pr) => `${pr}.tranzfer.app`),
      Match.orElse((): undefined => undefined),
    );

    const web = yield* Cloudflare.Website.Vite("Web", {
      compatibility: {
        date: "2026-09-08",
        flags: ["nodejs_compat"],
      },
      dev: { port: 3000 },
      domain,
      env: {
        API: api,
        VITE_GIT_SHA: gitSha,
        // Inlined at build time, so the prerendered pricing pages match the API.
        VITE_PAID_PLANS_OPEN: String(yield* paidPlansOpen),
      },
      rootDir: webRoot,
    });

    return {
      apiUrl: api.url.as<string>(),
      webUrl: web.url.as<string>(),
    };
  }).pipe(Effect.provide(ApiWorkerLive)),
);
