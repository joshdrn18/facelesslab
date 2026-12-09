# Phase 13 release evidence and operator runbook

## Observed status (2026-12-10 MYT)

Release status: **BLOCKED for new automated public uploads**. Code deployment, technical render QA, and publishing authorization are separate gates. All evidence below is historical and must be refreshed before a new run.

| Gate | Evidence |
| --- | --- |
| Deployment repair | Worker production build [2bb4d635](https://dash.cloudflare.com/7fba808c5a694f2755dc45ab94cee505/workers/services/view/facelesslab-api/production/builds/2bb4d635-b098-4ebe-933c-4707ba2113c7) succeeded; version 902378ce-d8b1-43e1-9a5e-de214c307a15 received 100% traffic at observation. Superseded by later deployments. |
| Security/resource V3 | Main d588406; full offline suite passed. |
| Live asset buffer | [48404790125](https://github.com/joshdrn18/facelesslab/actions/runs/48404790125): last confirmed episode 23; saved Part 24 script, voice, visuals and captions ready; next episode after that missing. |
| Technical production-mode render | [48404790081](https://github.com/joshdrn18/facelesslab/actions/runs/48404790081): V25, 36.101 s, 1083 frames, 168600 ms elapsed, technical score 100/100, 0 irregular intervals. Motion-estimation coverage zero; no subjective visual quality claim. Temporary output removed; no inference, R2 backup or publication. |
| Budget V3 retest | [48405104308](https://github.com/joshdrn18/facelesslab/actions/runs/48405104308): reported USD 0 through Dec 8, 39 records, 0 neurons, storage 2602167383 bytes, zero infrequent access bytes, Queue billable operations unavailable. BLOCKED. |
| Queue V4 | PR 65 passed offline CI and merged as 699c850e1eefc71b1f30da7901df3e8c005ad088. Production build [2aedca8f](https://dash.cloudflare.com/7fba808c5a694f2755dc45ab94cee505/workers/services/view/facelesslab-api/production/builds/2aedca8f-b4c2-42e5-a3ae-121adbc1961d) succeeded; version d8395f0b-af98-4778-9f24-a541b31a6a23 received 100% traffic at observation. |
| Budget V4 final audit | [48415098498](https://github.com/joshdrn18/facelesslab/actions/runs/48415098498) PASS at 2026-12-09 21:58:53 UTC. USD 0 reported through Dec 8, 39 records, AI neurons 0, R2 bytes 2602167383, infrequent bytes 0, R2 operations 3719, Worker requests 2392, D1 reads 82766, writes 1874, Queue reported seven-day total 6. All safety buffers passed; temporary R2 snapshot, not durable unattended access. PR 67 merged as 8e3f4146b47ec781f62c5d84b437958c7960df9f. |
| Authorization | Runner and Worker effective episode 21 at live audit. Part 24 not authorized. |
| D1 inventory | 16 published jobs, 316 completed generations, 16 failed historical generations; no in-flight generation or publishing records in the observed status inventory. All six named supporting tables present. Not a full integrity or backup recovery guarantee. |

## Phase 13 decision

All six engineering and audit workstreams have completed their scoped verification. Autonomous publication remains **BLOCKED**: durable R2 authentication, actual visual inspection and explicit Part 24 authorization remain outstanding. The successful budget result is a point-in-time observation, not a guarantee of zero costs.

## Required remaining steps

1. Verify the exact main SHA and successful Workers build log, match its version ID against the active production deployment and confirm preserved binding names. Do not use a green GitHub deploy step alone (the token-less workflow may skip deployment).
2. Use the current runner from that verified commit to run the read-only budget audit. The old PR 64 branch predates Queue V4 and cannot verify it. Require current UTC-day telemetry and explicit zero billed-cost evidence. If daily Queue results are empty, V4 may use a nonempty seven-day account total against the same 7000 threshold; never label it a daily count. Empty or invalid fallback remains blocked.
3. For permanent R2 authentication, the account owner must provision a dedicated account-scoped read-only R2 metadata credential and set the existing Worker secret binding CF_R2_METRICS_TOKEN securely. Do not paste a token into chat, commit it, replace the primary billing credential, or grant storage write privileges. Validate the exact account-level metrics endpoint; if that permission is insufficient, stop and review provider requirements. A trusted connector snapshot is only a temporary alternative (75-minute freshness limit); never use it to certify durable unattended operation.
4. Re-run saved-asset and integrated readiness audits. Keep existing publication authorization unchanged until the user explicitly approves a particular episode and slot. Only then align Worker and runner controls to the same authorized episode; recheck lineage, budget, pause, unknown upload state, current slot and deadline. Do not enable continuation globally.
5. Record a release decision with separate outcomes for deployment, technical render, actual visual review, budget, configuration alignment and publication permission. Technical QC 100 is not proof of visual quality or zero future cost.

## Incident and rollback rules

- Do not retry a mutating upload request when the provider outcome is unknown. Inspect provider status and existing job records; keep existing checkpoint.
- Do not delete a backup referenced by an unfinished publishing job. The API checks references and owner scope, but cross-service races are not fully atomic.
- Never run legacy D1 migrations blindly: migrations 0010–0014 were previously applied through API, not recorded through Wrangler's migration ledger.
- Roll back application code to a specifically verified compatible version only after reviewing new writes, publishing state and runtime controls. Database restoration requires a separate assessment and explicit operator approval.
- No additional paid resources, no secret creation or disclosure in audit logs, no test queue messages, no AI generation, no publication in read-only verification.

The release budget gate remains fail-closed. A successful read-only audit is not permission to upload.
