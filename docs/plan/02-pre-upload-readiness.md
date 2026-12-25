# Follow-up work

These tasks do not block the [first complete transfer](01-foundation.md).

- Add schema-rejection and interrupted-first-request checks for RPC.
- Extend CI with browser/runtime smoke checks and failure injection when there are stable product flows to exercise. Run tests when they exist; do not claim empty runs as coverage.
- Verify Kobalte or form-adapter compatibility when an upload screen needs those controls. Avoid preparing an unused component library.
- Versions of a delivery: sending a changed set to the same people or link reads as "version 2", marks files new, changed or unchanged, and lets a recipient download only what they lack. Uploading only the changed files already works.
- Inspect and remove orphaned pre-migration infrastructure separately after confirming it contains no required data.

Record implementation evidence in PRs and remove completed items here.
