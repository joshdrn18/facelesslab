# FacelessLab 2.0 release candidate — controlled rollout

## Current baseline (2026-12-08 MYT)

- Main: `dc3d0355444b9ce3dd8c4bc12059eecd4bcdadde`.
- Integrated regression suite passed: [run 47927027079](https://github.com/joshdrn18/facelesslab/actions/runs/47927027079).
- Integration branch has main as an ancestor; verify again before release.
- Previous Worker version: `cb44e0cf-b3ab-42c4-b063-944677a86fe8`.
- Previous Pages canonical deployment: `dc725eb6-b36c-4fc8-bce0-d9b0e80c644a`.
- Production D1 schema observed before migration 0010–0014; none of the new tables or publishing deadline columns existed.
- Observed: 304 completed generations, 16 failed, 16 published jobs, one active YouTube connection, no queued or uploading jobs. Recheck immediately before changes.
- D1 Time Travel bookmark obtained. Obtain a fresh bookmark immediately before applying migrations. Store it securely in the release log; never restore automatically over subsequent user data.

## Gates (all required)

1. Confirm budget-only audit logs report releaseBudgetGate PASS and fresh account-level billing/resource usage. A green workflow alone is not sufficient if the audit records are missing. This is not a guarantee of zero future charges.
2. Recheck the exact candidate SHA, CI status, migration schema, database integrity, active jobs, and Worker/Pages rollback IDs.
3. Coordinate publishing hold; prevent new automated uploads during rollout. Do not expand the existing Part 21 authorization. Do not silently change OAuth scopes, channel selection, subscriptions, or billing.
4. Apply additive migrations in order (0010, 0011, 0012, 0013, 0014) only to the existing verified D1 database. Inspect each result and stop on failure. Do not reapply non-idempotent ALTER TABLE statements or rerun legacy migrations blindly. Verify tables, both publish columns, and indexes afterwards.
5. Deploy the verified Worker candidate while preserving existing production bindings, secrets, routes, queue settings, and observability. Check actual deployed version and health. Verify authenticated admin and member read endpoints and CORS without generating assets.
6. Release frontend from the same tested candidate. Verify actual Pages deployment and API compatibility. Preserve old frontend rollback target.
7. Use existing saved assets only for a render-only test; no provider upload, no new inference, no R2 backup writes. Verify MP4 QC and visually inspect real content. Keep the original authorized pilot policy.
8. Roll back code or frontend on any regression. Additive D1 changes normally remain in place for backward compatibility. Database restoration is an exceptional separate operation with explicit assessment of subsequent writes, not part of automatic rollback.

## Current blockers

- Direct subscription API returned HTTP 403; use the dedicated release budget audit workflow and inspect its evidence.
- Production D1 migrations, Worker deployment, Pages deployment and real-content render verification have not yet been performed.
- Public research remains opt-in; no additional paid resources or channel allowance.
- Existing automated status recovery is configuration-controlled. Full user-facing visual review and production buffer remain incomplete.

## Production migration evidence — 2026-12-08 MYT

- Budget audit run [47928060754](https://github.com/joshdrn18/facelesslab/actions/runs/47928060754), second attempt: PASS. Reported billed cost USD 0, 33 billing records through 2026-12-06, account plan and resource headroom checks passed, R2 bytes 2,579,563,207, infrequent access bytes 0.
- Production D1 additive migrations 0010–0014 applied via Cloudflare API (14 successful SQL statements). Six new tables, two new publish columns, and six named indexes verified.
- Before/after row counts: users 1/1; projects 33/33; generations 320/320; publish_jobs 16/16; production_schedules 1/1. Active generation, publication and production jobs: zero before and after. Row counts do not prove byte-for-byte data identity.
- A fresh Time Travel bookmark was acquired immediately before schema writes. Keep the recovery reference in the operator's release log; no restore was performed.
- **Important:** applied via API, not Wrangler's migration ledger. Do not blindly run `wrangler d1 migrations apply --remote` or re-execute 0013 ALTER TABLE statements. Inspect actual schema and reconcile migration tracking before any future migration mechanism change.
- Production Worker and Pages still run their previous versions; no production code deployment or new video upload has occurred in this migration step. Recheck billing/resource headroom and active jobs before Worker deployment.
