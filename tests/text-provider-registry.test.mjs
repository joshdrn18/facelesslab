import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const source=readFileSync(new URL("../src/index.js",import.meta.url),"utf8");
const start=source.indexOf("const TEXT_PROVIDER_ALLOWED_ORIGIN");
const end=source.indexOf("async function callAiProvider",start);
assert.ok(start>=0&&end>start);
const make=call=>new Function("callAiProvider",source.slice(start,end)+"\nreturn {getTextProviderRegistry,providerSnapshot,runTextProvider};")(call);
const base={AI_API_KEY:"dummy",AI_BASE_URL:"https://api.groq.com/openai/v1",AI_MODEL:"openai/gpt-oss-20b"};
const fallback={AI_FALLBACK_API_KEY:"dummy",AI_FALLBACK_BASE_URL:base.AI_BASE_URL,AI_FALLBACK_MODEL:"test-model"};
test("explicit endpoint policy blocks implicit or foreign endpoints",()=>{
 const {getTextProviderRegistry:r}=make(async()=>{});
 assert.equal(r(base)[0].state,"eligible");
 assert.equal(r({...base,AI_BASE_URL:undefined})[0].state,"not_configured");
 for(const endpoint of ["https://api.openai.com/v1","https://api.groq.com.example.org/openai/v1","http://api.groq.com/openai/v1","https://api.groq.com/openai/v1?x=1","https://user:pass@api.groq.com/openai/v1"]){
  assert.equal(r({...base,AI_BASE_URL:endpoint})[0].state,"blocked_endpoint");
 }
 assert.equal(r({...base,...fallback})[1].state,"disabled");
 assert.equal(r({...base,...fallback,AI_FALLBACK_ENABLED:"true"})[1].state,"eligible");
});
test("success recorded and health response never contains credentials",async()=>{
 const x=make(async()=>({ok:true}));
 await x.runTextProvider(base,x.getTextProviderRegistry(base)[0],"test");
 assert.equal(x.providerSnapshot(base)[0].health,"healthy");
 assert.ok(!JSON.stringify(x.providerSnapshot(base)).includes("dummy"));
});
test("rate limit is sanitized and cooldown prevents repeat call",async()=>{
 let calls=0;
 const x=make(async()=>{calls++;const e=Error("sensitive provider response");e.status=429;throw e;});
 const p=x.getTextProviderRegistry(base)[0];
 await assert.rejects(x.runTextProvider(base,p,"test"),e=>e.status===429&&!e.message.includes("sensitive"));
 await assert.rejects(x.runTextProvider(base,p,"test"),{code:"TEXT_PROVIDER_COOLDOWN",status:429});
 assert.equal(calls,1);
 assert.equal(x.providerSnapshot(base)[0].health,"cooldown");
});
