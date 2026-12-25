# Tranzfer

Resumable file delivery for creators and editors. The first milestone is one complete upload, recovery and authorized download flow. See the [remaining work](docs/plan/01-foundation.md).

## Development

Install with `vp install`. Copy [.env.example](.env.example) to `.env`, fill in the values, follow the [local serving guide](.agents/skills/portless/SKILL.md), then run `vp run dev`.

Use `https://tranzfer.localhost`. Alchemy runs both Workers locally against a real D1 database and R2 bucket for your `dev_<user>` stage, so `.env` needs `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`. Keep auth secrets server-side and register the matching Google OAuth callback for the chosen origin.

Run `vp check`, `vp run test` and `vp run build` before committing. An empty test run is not passing coverage.

## Desktop

`TRANZFER_SERVER=https://staging.tranzfer.app vp run --filter @tranzfer/desktop dev` builds the app and starts it against that server; without the variable it uses production. For a local stack use `TRANZFER_SERVER=https://tranzfer.localhost` and point `NODE_EXTRA_CA_CERTS` at the Portless CA. Every server but production gets its own data folder.

`vp run --filter @tranzfer/desktop package` builds this system's packages into `apps/desktop/release`. A packaged app ignores `TRANZFER_SERVER` when it runs; set it while building to make a staging build.

## Deployment

From the main checkout, run `vp run build`, inspect `vp run plan:production`, then run `vp run deploy:production`. The deploy asks for approval after it prints the plan. The production workflow declares its required GitHub secrets in [.github/workflows/deploy.yml](.github/workflows/deploy.yml).

Production and staging deploys create Axiom datasets and an ingest token, so they need `AXIOM_TOKEN` and `AXIOM_ORG_ID` ([.env.example](.env.example)). Both are GitHub secrets in `deploy.yml`. PR previews export into staging's datasets and need no Axiom credentials. Dev stages ship no telemetry.

After deployment, check API `/health` and sign-in. The health probe checks D1 and R2 reads. A Worker rollback does not roll back migrations or storage changes.

## Decisions

- [Vision](docs/VISION.md) and [product judgment](docs/SOUL.md)
- [Transfer reliability](docs/RELIABILITY.md) and [testing](docs/TESTING.md)
- [Stack](docs/STACK.md) and [code boundaries](docs/STRUCTURE.md)
- [Solid and Effect](docs/SOLID-EFFECT-BINDING.md)

Git and PRs record completed work. Versions and scripts live in package manifests.
