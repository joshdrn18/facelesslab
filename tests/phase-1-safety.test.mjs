import test from "node:test";
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { runTrackedAI, processPublishQueueMessage } from "../src/index.js";

if (!globalThis.crypto) globalThis.crypto = webcrypto;

function mockDB(handler) {
  return { prepare(sql) {
    let args = [];
    const stmt = {
      bind(...values) { args = values; return stmt; },
      first() { return handler("first", sql, args); },
      run() { return handler("run", sql, args); }
    };
    return stmt;
  }};
}

test("Workers AI fails closed without verified account analytics", async () => {
  let inferenceCalls = 0;
  const env = {
    DB: mockDB(async (method, sql) => {
      if (sql.includes("INSERT OR IGNORE INTO ai_usage_settings")) return {};
      if (sql.includes("SELECT daily_request_limit")) return { daily_request_limit: 40, warning_percent: 80 };
      if (sql.includes("SELECT role FROM users")) return { role: "admin" };
      if (sql.includes("COUNT(*)")) return { count: 0 };
      if (sql.includes("SELECT analytics_neurons")) return { analytics_neurons: 0 };
      throw new Error("Unexpected SQL: " + sql);
    }),
    AI: { async run() { inferenceCalls++; throw new Error("Inference must not run"); } }
  };
  await assert.rejects(
    runTrackedAI(env, { user_id: "user-1", stage: "voice", input_characters: 200 }, "@cf/deepgram/aura-1", {}),
    { code: "AI_ACCOUNT_USAGE_UNAVAILABLE" }
  );
  assert.equal(inferenceCalls, 0);
});

test("losing atomic publish claim never reads media or starts an upload", async () => {
  let claims = 0;
  const env = {
    DB: mockDB(async (method, sql) => {
      if (sql.startsWith("SELECT * FROM publish_jobs")) return { id: "job-1", status: "queued" };
      if (sql.includes("AND status='queued' AND provider_post_id IS NULL")) {
        claims++;
        return { meta: { changes: 0 } };
      }
      throw new Error("Unexpected SQL after lost claim: " + sql);
    }),
    MEDIA: { async get() { throw new Error("Media must not be read"); } }
  };
  await processPublishQueueMessage({ body: { job_id: "job-1" } }, env);
  assert.equal(claims, 1);
});

test("missing connection after successful claim records failure instead of leaving job queued", async () => {
  const writes = [];
  const env = {
    DB: mockDB(async (method, sql, args) => {
      if (sql.startsWith("SELECT * FROM publish_jobs")) return { id: "job-1", connection_id: "c1", user_id: "u1" };
      if (sql.includes("AND status='queued' AND provider_post_id IS NULL")) return { meta: { changes: 1 } };
      if (sql.startsWith("SELECT * FROM social_connections")) return null;
      if (method === "run") { writes.push({ sql, args }); return { meta: { changes: 1 } }; }
      throw new Error("Unexpected SQL: " + sql);
    })
  };
  await assert.rejects(processPublishQueueMessage({ body: { job_id: "job-1" } }, env), /Connected social account not found/);
  assert.ok(writes.some(({ sql }) => sql.includes("publish_jobs SET status='failed'")));
  assert.ok(writes.some(({ sql }) => sql.includes("UPDATE production_schedules")));
});
