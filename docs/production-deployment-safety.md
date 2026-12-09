# Production deployment safety

The production Workers Builds branch must be main and its deploy command must be npx wrangler deploy --keep-vars. Preview builds are disabled until isolated non-production AI, D1, R2 and queue bindings are available. Never map a preview to production data just to make a check pass.

Wrangler configuration keeps runtime variables managed by the operator. This does not restore missing values. Publishing authorization is independent of code deployment: verify the Worker and GitHub runner authorization together, the confirmed predecessor, saved assets, resource preflight, channel and slot before enabling any episode. Do not commit an episode authorization value into this repository.

Dec 9 2026 UTC QA: API inventory confirmed Part 23 published, Part 24 saved assets ready, authorization reported Part 21. Earlier Part 24 technical render passed, with limited motion evidence. No new publication authorized by this change.
