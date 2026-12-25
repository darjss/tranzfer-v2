# Libraries

Read this before you search `node_modules` or the web for how a library works. Each section says where the library's docs and types are installed, then lists mistakes agents made more than once. Installed code beats this file, the skills and the reference checkouts. When one of them is wrong, fix it in the PR that finds out.

Checked on 2026-10-12 against effect 4.0.1, solid-js and @solidjs/web 2.0.0-rc.13, alchemy 2.0.0-beta.81, drizzle-orm and drizzle-kit 1.0.0-rc.5-ab785fc, Panda 2.1.1, vite-plus 1.0.0 and better-auth 1.7.7. Manifests hold the current versions.

## Finding installed source

- Resolve a package from the workspace that owns the code. Alchemy and Better Auth are in `apps/api/node_modules`, `infra/node_modules` has its own Alchemy, Solid and Panda are in `apps/web/node_modules`, drizzle is in `packages/db/node_modules`. The root holds Effect, Vite+ and the lint tools. A script run from `/tmp` resolves a different copy.
- Do not build `.pnpm/<hash>` paths or use a file finder that skips gitignored folders. `rg -n 'name' apps/api/node_modules/alchemy/src` works as written. For a transitive package, `ls -d node_modules/.pnpm/@solidjs+signals@*`.
- Never edit a file under `node_modules`. pnpm hard-links it from the shared store, so the edit reaches every worktree (`ViteBuildChildRunner.js` had 24 links). Copy the file to `/tmp` or use `pnpm patch`.
- Alchemy ships `src` and `lib` but no docs. Read https://alchemy.run/llms.txt (an index of pages) or the `alchemy-run/alchemy` repo under `website/src/content/docs` at the installed tag.

## Effect

Read `node_modules/effect/AGENTS.md`, then the examples in `node_modules/effect/ai-docs/src/<topic>/` before you grep `src`. Topics: `01_effect` (basics, schema, services, errors, resources, running), `03_stream`, `04_integration` (ManagedRuntime), `05_batching`, `06_schedule`, `08_observability` (logging, OTLP tracing), `09_testing`, `40_sql`, `50_http-client`, `51_http-server`, `70_cli`.

Types are the flat `node_modules/effect/dist/*.d.ts` (there is no `dist/dts`); sources are in `node_modules/effect/src`. Subpath modules are `effect/rpc`, `effect/http`, `effect/sql`, `effect/cli`, `effect/observability`, `effect/encoding/Base64Url` and `effect/encoding/Hex`.

Other packages: `@effect/platform-node` in `apps/api`, `@effect/sql-d1` in `packages/db` and `@effect/vitest` for tests, all on the catalog's `effect` version.

`vp check` type-checks and runs the type-aware rules on tsrs, the Rust port of TypeScript 7 that Vite+ bundles. Despite its name, `@effect/tsgo` is where the `effecttsgo/*` rules and presets come from (listed in `node_modules/@effect/tsgo/README.md`). The root `prepare` script copies its Effect-patched tsrs and Oxlint over the stock ones. The same README lists the tsrs and Oxlint versions it supports, so bump it together with `vite-plus`, `oxlint` and `@oxlint/plugins`. An Effect mistake can show up twice: as `effecttsgo(...)`, and as `typescript(TS377xxx)` from the language-service plugin in `tsconfig.json`. `vp check` reports only on files Oxlint lints; `effect-tsgo tsrs --noEmit` checks a whole program.

Names that moved since 4.0.0-rc. The old form fails or does not exist.

| Old or guessed                                 | Use                                                                                                                   |
| ---------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `effect/unstable/rpc`, `/http`, `/sql`, `/cli` | `effect/rpc`, `effect/http`, `effect/sql`, `effect/cli`                                                               |
| `effect/Encoding`, `decodeBase64Url`           | `effect/encoding/Base64Url` `decode`, which returns a `Result`                                                        |
| `Config.string`, `.boolean`, `.redacted`       | `Config.String`, `Config.Boolean`, `Config.Redacted`, plus `NonEmptyString`, `URL`, `Port`                            |
| `Config.mapOrFail`, `Config.nonEmpty`          | Neither exists. Refine with `Config.schema(codec, name)`                                                              |
| `Schema.decodeUnknown`                         | `Schema.decodeUnknownEffect`                                                                                          |
| `Schema.isLengthBetween`                       | `Schema.isBetweenLength`                                                                                              |
| `Schema.TaggedErrorClass`                      | `Schema.TaggedError<Self>()("Tag", fields)`                                                                           |
| `Effect.either`, `effect/Either`               | `Effect.result` and `effect/Result`                                                                                   |
| `Effect.ignoreLogged`                          | `Effect.ignore({ log: true })` for typed failures, `Effect.ignoreCause({ log: true })` to swallow defects as well     |
| `Exit.isInterrupted`                           | `Cause.hasInterruptsOnly(exit.cause)`. `Exit.hasInterrupts` is a `self is Failure` guard that narrows else to `never` |
| `YieldWrap`                                    | Gone. Effects are iterable directly                                                                                   |

- `Schema.decodeUnknownEffect(schema)(input)` fails with `Schema.SchemaError`. `schema.makeEffect(input)` (typed constructor input) fails with `SchemaIssue.Issue`. Map one to the other with `new Schema.SchemaError(issue)`.
- Forking is `Effect.forkChild`, `forkDetach` and `forkScoped`; use `forkScoped` for work a layer owns. `Effect.catchAll` and `Effect.fork` are gone; `Effect.catch` replaces `catchAll`.
- `TestClock` is `effect/testing/TestClock`, not the root barrel.
- Class-style definitions take `typeof X` in type helpers. `RpcClient.FromGroup<typeof Api, RpcClientError>` has the RPC names; `FromGroup<Api>` has `keyof` of `never`. One agent reported this as a library bug.
- `Effect.promise` turns a rejection into a defect, and `Effect.ignore` does not catch defects. Use `Effect.tryPromise` with a handler when the promise can reject.
- `ConfigProvider.fromEnv` treats an empty string as missing, so `Config.option(Config.String("X"))` is `None` for `X=`. Pass `preserveEmptyStrings: true` to keep it, as Alchemy's Worker runtime provider does.
- In `Effect.gen`, write `return yield* new MyError(...)` and make every branch return a value. That satisfies both the `missingReturnYieldStar` check and the `consistent-return` lint.
- `strictEffectProvide` flags `Effect.provide` outside an entry point. `lint.config.ts` turns it off where layers are meant to be provided.
- Row defaults such as `createdAt` come from SQL `unixepoch`, which `TestClock` does not move. Pass times from `Clock.currentTimeMillis` when a test compares against them.
- Run scratch scripts inside a workspace so they resolve the pinned `effect`. From `/tmp`, bun picked up another copy and failed with missing exports.

## Solid 2

Read `apps/web/node_modules/solid-js/CHEATSHEET.md` first. It matches the installed version; the skill's `references/` target 2.0.0-rc.8. Types are in `apps/web/node_modules/solid-js/types` and `apps/web/node_modules/@solidjs/web/types`. Repair guides for diagnostic codes are in `apps/web/node_modules/solid-js/skills/reactivity-diagnostics/SKILL.md` and `apps/web/node_modules/@solidjs/diagnostics/skills/agent-loops/SKILL.md`. `@solidjs/router` and `@solidjs/meta` ship no docs beyond a README.

- `createEffect(compute, apply)` takes two functions. Lint names the replacement for each removed `solid-js` import. The cheatsheet's "What changed from 1.x" lists the rest: `onMount` is `onSettled`, `on()` and `createComputed` are gone, `ErrorBoundary` is `Errored`.
- `<For each>` rows are plain values and the index is an accessor. With `keyed={false}` or `keyed={fn}` the row is an accessor. `<Show>` and `<Match>` function children get an accessor unless `keyed`. Read an accessor in JSX, a memo or an effect, never at the top of the callback.
- A list rebuilt from fresh objects on every change trips `HOT_SCOPE_TIME`. Project it by id with `createProjection(fn, [], { name })` (see `apps/web/src/marketing/PriceCalculator.tsx`). Adding `keyed` did not help.
- `<Dynamic>` is deprecated. Use `dynamic(() => Component)`. `clientOnly(() => import(...))` renders only the fallback on the server (see `apps/web/src/App.tsx`).
- `apps/web/src/middleware.ts` functions take `(event, next)`, typed `StartMiddleware` from `@solidjs/vite-plugin`. `FetchMiddleware` in `@solidjs/web` still describes the older `(request, next)`; it type-checks in an array and then fails at runtime.
- `@solidjs/meta` has no `MetaProvider`. Import `Title`, `Meta`, `Link` directly.
- The `solid/reactivity` lint wants `onClick={() => props.dismiss()}`, not `onClick={props.dismiss}`.
- Effect reads and mutations go through `docs/SOLID-EFFECT-BINDING.md`. `Schema.Class` instances do not survive Solid's SSR serializer; send `Schema.Struct` data.

Common repairs, by code:

- `STRICT_READ_UNTRACKED`, `PENDING_ASYNC_UNTRACKED_READ`: a reactive read outside a tracking scope (destructured props, component body). Read it in JSX, a memo or an effect's compute half; `untrack()` if a one-time snapshot is the intent.
- `REACTIVE_WRITE_IN_OWNED_SCOPE`, `ACTION_CALLED_IN_OWNED_SCOPE`: a write, `refresh()` or action call during a component body or memo. Move it to an event handler or effect callback.
- `FLUSH_IN_ACTION`, `FLUSH_IN_EFFECT_CALLBACK`: delete the `flush()`. In tests, call `flush()` before reading the DOM.
- `NO_OWNER_EFFECT`, `NO_OWNER_CLEANUP`: create effects and `onCleanup` under a component or `createRoot`.
- `UNSTABLE_MEMO_OUTPUT`: the memo returns fresh but equal objects. Return stable references or pass `equals`.
- `HOT_SCOPE_*`, `HUGE_FAN_OUT`: a hot signal or one shared value read by many rows. Derive a slower value, or keep the answer in a store keyed by id.
- `EFFECT_WRITES_OWN_SOURCE`, `EFFECT_RELAY_TEAR`: an effect that writes derived state. Use `createMemo`.
- `IMMUTABLE_UPDATE_IN_STORE`, `UNSTABLE_LIST_IDENTITY`: mutate the store draft, or `reconcile(data, "id")`, and key `<For>` by a stable id.
- `ASYNC_WATERFALL`: read every async source before using any, so they start together.
- `SILENT_HOLD`, `LONG_HOLD`: add feedback with `isPending`, `latest` or an optimistic write. Never remove the hold; past 500 ms show a `Loading` fallback.

Diagnostics in component tests (`captureArtifact` from `@solidjs/diagnostics`):

- `toHaveNoDiagnostics()` filters by code and ignores severity, so an `info` record fails it. `OPTIMISTIC_REVERTED` is `info` and fires for the documented `createOptimistic(false)` saving flag. Tests allow it with a comment.
- `HOT_SCOPE_TIME` is a wall-clock budget of 8 ms of compute per 1000 ms window that shared CI runners overshoot at random. `apps/web/vitest-setup.ts` turns it off for every `captureArtifact` (#183). Do not restructure markup to satisfy it.
- When an action settles, Solid runs each reader of its optimistic flag once more, often with nothing changed. Budget for that extra run.
- `flush()` after a store write in the test's setup. An unflushed write lands after the mount and shows up as re-runs with no cause.
- Pick `maxReruns` by running once with a large budget, reading `artifact.attribution.reruns.length`, then setting the budget to that count.

## Alchemy

Core is `apps/api/node_modules/alchemy/src`; providers ship as their own packages, `@alchemy.run/cloudflare` and `@alchemy.run/axiom`, each with `src` (`lib` is the compiled copy that runs). Key files:

- D1: `@alchemy.run/cloudflare/src/D1/{Database,QueryDatabase,QueryDatabaseLocal,QueryDatabaseHttpClient,ApplyMigrations}.ts`.
- Workers: `@alchemy.run/cloudflare/src/Workers/{Worker,WorkerBridge,RuntimeBindings,RateLimit,WorkerName,CronEventSource}.ts`. Vite builds: `Website/Vite.ts`, `Workers/{ViteChild,ViteBuildChildRunner}.ts`, `Workers/Sources/Vite.ts`.
- Other resources: `R2/`, `Email/`, `StateStore/` in the Cloudflare package; `@alchemy.run/axiom/src`.
- Core: `EvalStack.ts` (`evalStack`), `Stack.ts`, `Stage.ts`, `RuntimeContext.ts`, `Auth/` (profiles, credentials, `AuthProvidersLive`), `Cli/commands/`.
- `@alchemy.run/better-auth` source is in `apps/api/node_modules/@alchemy.run/better-auth/src`.
- The Cloudflare state store is one Worker per account, `alchemy-state-store`, shared with other projects. Whichever project deploys a newer Alchemy upgrades it, and an older CLI then fails every plan with `runs v9, newer than this Alchemy's v8, so it was left untouched`. Store v9 needs beta.88 or later (`StateStore/Api.ts`, `STATE_STORE_VERSION`).

Credentials. A profile is a file per provider in `~/.alchemy/profiles/<profile>/<provider>.json`, chosen with `--profile` or `ALCHEMY_PROFILE` (default `default`), so every worktree on this box shares it. Providers fall back to environment variables: `CLOUDFLARE_API_TOKEN` with `CLOUDFLARE_ACCOUNT_ID`, and `AXIOM_TOKEN` with `AXIOM_ORG_ID`. CI uses those. Providers resolve credentials when the stack builds, so a provider in `providers` that has none fails every plan. That is why `infra/alchemy.run.ts` adds Axiom only for `production` and `staging`.

State lives in a Cloudflare Secrets Store. A token without Secrets Store access fails at "Computing plan" with a bare 403. The first production deploy also needed Account API Tokens edit (Alchemy mints the bucket-scoped R2 token), D1 edit, Workers scripts and routes, R2, Zone read and DNS edit.

- Leave Worker `name` unset. `createWorkerName` uses an explicit name as written; otherwise it builds a stage-scoped name.
- An expired Cloudflare login: run `cd infra && node ./node_modules/alchemy/bin/cli.js profile refresh --profile default --provider Cloudflare` in a terminal on this box.
- Read D1 from a script with `Cloudflare.D1.Database.ref("App", { stack, stage })`, `QueryDatabaseLocal` and `evalStack`, as `apps/api/scripts/stage.ts` does. It uses your profile, not `wrangler`.
- `RuntimeContext.phantom` is `Layer.empty` typed as providing `RuntimeContext`. Use it to discharge that requirement in code that only runs inside the Worker (a limiter call, a secret read). It supplies nothing at runtime. Background work uses `Cloudflare.WorkerExecutionContext` and `execution.waitUntil` (`apps/api/src/index.ts`).
- `WorkerBridge.ts` installs `Logger.layer([Logger.consolePretty()])` without `mergeWithExisting`, which drops Effect's `tracerLogger`. `infrastructure/telemetry.ts` adds `Logger.tracerLogger` back so log lines reach spans.
- A green `vp run build` has passed while the Alchemy deploy build failed (PR 101). The PR preview runs the real deploy build; read it before you merge.
- Rate-limit `namespaceId` is unique per Cloudflare account and shared by every stage. `bindingLimits` in `apps/api/src/rate-limiter.ts` is the one list of them; a duplicate id fails typecheck.
- `alchemy state ls`, `cat` and `rm` browse and delete state records without touching cloud resources (https://alchemy.run/cli/inspecting-state). A deploy that failed mid-create left a record that broke the next plan on beta.79; `alchemy state rm tranzfer/<stage>/<Resource>` cleared it.

## drizzle and D1

`drizzle-orm` and `drizzle-kit` are pinned to `1.0.0-rc.5-ab785fc` in the pnpm catalog because Alchemy peers on that exact version. A different version puts a second Alchemy in the lockfile. Source is in `packages/db/node_modules`; docs are at https://orm.drizzle.team/llms.txt.

- Generate migrations with `cd packages/db && vp run generate --name <slug>`. `vp run generate -- --name x` fails with "Unrecognized options" because Vite+ forwards the literal `--`.
- Migration folders are timestamped and each `snapshot.json` names its parents in `prevIds`. Two branches that migrate in parallel fork the chain. `vp exec drizzle-kit check` reports the fork. Delete your folder with `git rm -r` and generate again after rebasing; never edit `snapshot.json`.
- D1 has no interactive transactions. `Database.batch` is the only atomic unit (`packages/db/src/database.ts`). One statement binds at most 100 parameters, so chunk multi-row inserts (`apps/api/src/deliveries.ts`).
- Service tests use a local D1 through wrangler's `getPlatformProxy` (`packages/db/src/testing.ts`). Do not import `miniflare`; its 5.x alpha changed its options.

## Panda CSS

Config is `apps/web/panda.config.ts`. Token unions are in `apps/web/styled-system/types/tokens.d.ts` (regenerated by `panda codegen` on `vp install`). Docs are https://panda-css.com/llms.txt with pages `get-started`, `styling`, `theming`, `design-systems` and `reference` at `https://panda-css.com/llms.txt/<page>`, and everything at `/llms-full.txt` (about 700 KB, search it). The page list in the `panda-css` skill is older. `vp exec panda cssgen --outfile /tmp/x.css` shows the emitted CSS and prints extraction warnings.

- Use the repo's `fontSize` tokens `11 13 15 17 22 26 40`, or `[19px]`. The preset names (`xs`, `md`) also typecheck but set no line height.
- `strictTokens` rejects raw values. Escape with `[...]`, for example `outlineOffset: "[3px]"` and `fill: "[none]"`.
- Inside `[...]` Panda emits the text as written. `[calc(100vh-64px)]` and `[0_0_0_1px_red]` become invalid CSS and the browser drops them. Write real spaces: `[calc(100vh - 64px)]`.
- A nested selector needs `&`. `css({ svg: {...} })` is emitted as a property that never applies; write `"& svg"`.
- `transitionProperty` sets only the property. Add `transitionDuration` and `transitionTimingFunction` or nothing animates. `translateX` sets only `--translate-x`; add `translate: "auto"`.
- Breakpoints nest as `lg` and `lgDown`. `_lg` is not one.
- `cx` joins strings. For a conditional class use Solid's `class={[base, { on: flag() }]}`.
- `jsxStyleProps: "none"` stays set. Without it `<Meta content="...">` is read as the CSS `content` property and breaks the build.
- Tokens go under `theme.extend`. A bare `theme` replaces the preset's tokens. List `presetBase` and `pandaPreset` in `presets`.

## Vite+ (`vp`)

Docs are local: `node_modules/vite-plus/docs` and `node_modules/vite-plus/AGENTS.md`.

- `vp <name>` is a built-in command. `vp run <name>` runs a `package.json` script or task. The "running vp check as a built-in command" note is noise.
- Do not put `--` before script flags: `vp run generate --name x`.
- `vp exec <bin>` finds bins in the current directory's `node_modules/.bin`. From the root `vp exec alchemy` fails; from `infra/` it works.
- `vp install` runs each workspace `prepare`, which writes `styled-system` and `apps/web/file-routes.d.ts`. Run it in every new worktree before `vp check`.
- `vp check --fix` formats, fixes and prints what is left. Run it once.
- Vite+ bundles vitest 5.0.1. The catalog pins `vitest` to match so there is one test runner.

## Uppy

Source is `apps/web/node_modules/@uppy/{core,aws-s3}/lib`. Since `@uppy/aws-s3` 6.4 Uppy sends parts in parallel and follows `ListParts` pages itself, so our old patch is gone.

- `apps/web/src/uploads/uploads.ts` sets `limit` to 6, for all files and parts together, because R2 speaks HTTP/1.1 and Chromium opens six connections per origin. Six fill them; more would queue behind the same connections.
- `uppy.upload()` retries every errored file on the instance (`Uppy.js:1583`), not only the one you asked about.
- When `ListParts` answers `NoSuchUpload`, Uppy asks for a new multipart upload and sends the file again from zero. `sign` in `uploads.ts` refuses that `Create`, so the file fails as `gone` (RELIABILITY.md: never restart silently). Recheck this on every Uppy bump.

## Better Auth

Source is `apps/api/node_modules/{better-auth,@alchemy.run/better-auth}`. Docs index: https://better-auth.com/docs/llms.txt.

- Hooks and plugin endpoints are Promise callbacks outside the request fiber. Run an Effect from one with `runAuthCallback` in `apps/api/src/infrastructure/auth.ts`. It carries the request's services and abort signal. Do not add a second `AsyncLocalStorage`.
- `testUtils` has no HTTP route, so `apps/api/src/infrastructure/staging-login.ts` is our own key-gated sign-in.

## Browser-only packages in the Worker bundle

`@trev.zip/solid-toast` exports `browser`, `node` and `default` but no `worker` or `workerd` condition, and its browser build calls `createToaster()` when imported. Import it only through `import("../ui/Toasts")` or `clientOnly`. The same applies to any client library imported from a server-rendered module. `solid-js` itself has a `worker` condition.

`filesystem-routing` writes `apps/web/file-routes.d.ts` from `src/routes`. `prerender-crawler` runs inside the Vite build in `hybrid` mode and emits only pages that `emitPages` accepts (`apps/web/vite.config.ts`); its README is in `apps/web/node_modules/prerender-crawler`.
