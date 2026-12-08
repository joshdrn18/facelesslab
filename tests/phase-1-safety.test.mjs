import test from "node:test";
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { runTrackedAI, processPublishQueueMessage, processVoiceQueueMessage } from "../src/index.js";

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

function voiceCheckpointEnv(checkpoint) {
  const writes = [];
  let inferenceCalls = 0;
  let acks = 0;
  const env = {
    DB: mockDB(async (method, sql, args) => {
      if (sql.includes("SELECT g.id,g.status,g.input_json")) return { status: "processing", input_json: JSON.stringify({script_generation_id:"s1"}) };
      if (sql.includes("SELECT output_json FROM generations")) return {output_json: JSON.stringify({narration:"A saved narration."})};
      if (method === "run") { writes.push({sql,args}); return {meta:{changes:1}}; }
      throw new Error("Unexpected SQL: " + sql);
    }),
    MEDIA: {
      async head(key) {
        assert.equal(key, "users/u1/projects/p1/voice/g1.mp3");
        return checkpoint;
      },
      async put() { throw new Error("Existing checkpoint must not be overwritten"); }
    },
    AI: { async run() { inferenceCalls++; throw new Error("Inference must not run"); } }
  };
  const message = { body: {type:"generate_voice", generation_id:"g1", project_id:"p1", user_id:"u1"}, ack(){acks++;}, retry(){throw new Error("Must not retry this checkpoint");} };
  return {env,message,writes,counts:()=>({inferenceCalls,acks})};
}
const validVoice = {size:1234,httpMetadata:{contentType:"audio/mpeg"},customMetadata:{userId:"u1",projectId:"p1",generationId:"g1"}};

test("recovers exact R2 voice checkpoint and finalizes D1 without inference", async () => {
  const c=voiceCheckpointEnv(validVoice);
  await processVoiceQueueMessage(c.message,c.env);
  const completed=c.writes.find(w=>w.sql.includes("status='completed'"));
  assert.ok(completed);
  assert.equal(JSON.parse(completed.args[0]).bytes,1234);
  assert.equal(JSON.parse(completed.args[0]).object_key,"users/u1/projects/p1/voice/g1.mp3");
  assert.deepEqual(c.counts(),{inferenceCalls:0,acks:1});
});
test("rejects inconsistent R2 voice checkpoint without automatic inference", async () => {
  const c=voiceCheckpointEnv({...validVoice,customMetadata:{...validVoice.customMetadata,generationId:"wrong"}});
  await processVoiceQueueMessage(c.message,c.env);
  assert.ok(c.writes.some(w=>w.sql.includes("status='failed'")));
  assert.ok(!c.writes.some(w=>w.sql.includes("status='completed'")));
  assert.deepEqual(c.counts(),{inferenceCalls:0,acks:1});
});

import {prepareNarration,voiceDirectionPlan,planEmotionDirection,buildPronunciationDictionary,applyPronunciationDictionary} from "../src/voice-direction.js";
test("voice direction normalizes punctuation without changing narration words or decimal values",()=>{
 const p=prepareNarration("Dr. Kai’s pulse reached 98.5.  He stopped—then ran.\r\n“Go,” she said.");
 assert.equal(p.text,"Dr. Kai's pulse reached 98.5. He stopped, then ran.\n\"Go,\" she said.");
 assert.equal(p.profile,"voice-direction-v3");
 assert.equal(p.metrics.sentence_count,3);
 assert.ok(!p.warnings.includes("UNSUPPORTED_STAGE_DIRECTION"));
});
test("voice direction flags excessive breath groups and unsupported instructions",()=>{
 const p=prepareNarration(Array(35).fill("word").join(" ")+". [whisper] Keep going.");
 assert.ok(p.warnings.includes("LONG_BREATH_GROUP"));
 assert.ok(p.warnings.includes("UNSUPPORTED_STAGE_DIRECTION"));
 assert.throws(()=>prepareNarration(" ".repeat(300)));
 assert.throws(()=>prepareNarration("a".repeat(2001)));
});
test("voice direction retains the existing low-cost single-request voice",()=>{
 const plan=voiceDirectionPlan({scenes:[{voiceover:"The gate opens."},{voiceover:"He steps inside."}]});
 assert.equal(plan.text,"The gate opens. He steps inside.");
 assert.equal(plan.model,"@cf/deepgram/aura-1");
 assert.equal(plan.speaker,"luna");
 assert.equal(plan.encoding,"mp3");
 assert.equal(plan.source_characters,plan.text.length);
});

test("emotion direction honors allowed scene hints and infers conservative defaults",()=>{
 const plan=planEmotionDirection([{scene:1,voiceover:"What was behind the gate?"},{scene:2,emotion:"tension",voiceover:"He waited."},{scene:3,voiceover:"She sprinted down the corridor."},{scene:4,voiceover:"They were finally safe."},{scene:5,emotion:"unsupported command",voiceover:"They slept."}]);
 assert.deepEqual(plan.scenes.map(s=>s.emotion),["curiosity","tension","action","relief","neutral"]);
 assert.equal(plan.scenes[1].source,"script");
 assert.equal(plan.provider_prosody_control,false);
 assert.deepEqual(plan.warnings,[]);
});
test("sustained high intensity is flagged without modifying spoken narration",()=>{
 const scenes=Array.from({length:5},(_,i)=>({scene:i+1,emotion:"action",voiceover:"He charged."}));
 const raw=scenes.map(s=>s.voiceover).join(" ");
 const p=voiceDirectionPlan({narration:raw,scenes});
 assert.equal(p.text,raw);
 assert.ok(p.emotion_direction.warnings.includes("SUSTAINED_HIGH_INTENSITY_DIRECTION"));
 assert.equal(p.emotion_direction.scenes.length,5);
});

test("pronunciation dictionary retains established names and rejects unsupported entries",()=>{
 const script={characters:[{name:"Kael"}],world_locations:[{name:"Aeloria"}],narration:"Kael uses Moon Blade in Aeloria.",pronunciation_dictionary:[{term:"Kael",spoken:"Kyle"},{term:"Aeloria",spoken:"ay loria"},{term:"Moon Blade",spoken:"moon blayd"},{term:"uses",spoken:"stops"},{term:"Kael",spoken:"<break/>"}]};
 const dict=buildPronunciationDictionary(script,{pronunciation_dictionary:[{term:"Kael",spoken:"Kayl"}]});
 assert.deepEqual(dict.entries,[{term:"Kael",spoken:"Kayl"},{term:"Aeloria",spoken:"ay loria"},{term:"Moon Blade",spoken:"moon blayd"}]);
 assert.ok(dict.warnings.includes("PRONUNCIATION_HINT_RETAINED"));
 assert.ok(dict.warnings.includes("PRONUNCIATION_HINT_REJECTED"));
 const p=voiceDirectionPlan({...script,pronunciation_dictionary:dict.entries});
 assert.equal(p.text,"Kayl uses moon blayd in ay loria.");
 assert.equal(script.narration,"Kael uses Moon Blade in Aeloria.");
 assert.equal(p.pronunciation.applied.length,3);
});
test("pronunciation replacements are case-sensitive, bounded, longest-first and nonrecursive",()=>{
 const entries=[{term:"Kael",spoken:"Kayl"},{term:"Kael Prime",spoken:"Kayl prime"},{term:"Kayl",spoken:"Kyle"}];
 const r=applyPronunciationDictionary("Kael Prime met Kael, kael and Kaelson.",entries);
 assert.equal(r.text,"Kayl prime met Kayl, kael and Kaelson.");
 const long="Kael ".repeat(399);
 const capped=applyPronunciationDictionary(long,[{term:"Kael",spoken:"Kay el long"}]);
 assert.equal(capped.text,long);
 assert.ok(capped.report.warnings.includes("PRONUNCIATION_LENGTH_LIMIT"));
});
