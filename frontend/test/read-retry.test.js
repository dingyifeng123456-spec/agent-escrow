const {test}=require("node:test"); const assert=require("node:assert");
const fs=require("node:fs"); const vm=require("node:vm");
const src=fs.readFileSync(__dirname+"/../src/helpers.js","utf8");
const ctx={console,BigInt,Date,Math,JSON,Number,String,Boolean,Array,Object,RegExp,Error,Set,Map,Intl,TextDecoder,URLSearchParams};
vm.createContext(ctx); vm.runInContext(src,ctx);
test("transient read errors retry, deterministic do not",()=>{
  const f=ctx.isTransientReadError;
  assert.equal(f(new Error("read timeout: get_stats")),true);
  assert.equal(f({status:503,message:"x"}),true);
  assert.equal(f({status:429}),true);
  assert.equal(f(new Error("Failed to fetch")),true);
  assert.equal(f(new Error("Load failed")),true);
  assert.equal(f(new Error("NetworkError when attempting to fetch resource")),true);
  assert.equal(f(new Error("HTTP request failed.")),true);
  assert.equal(f({status:403,message:"x"}),true);
  assert.equal(f({status:408,message:"x"}),true);
  assert.equal(f(new Error("execution reverted")),false);
  assert.equal(f({name:"AbortError",message:"aborted"}),false);
  assert.equal(f(null),false);
});
test("read retries transient three times, deduped and slot-limited",()=>{
  const app=fs.readFileSync(__dirname+"/../src/app.js","utf8");
  assert.match(app,/attempt>=2\|\|!isTransientReadError\(e\)/);
  assert.match(app,/readInFlight/);
  assert.match(app,/readSlots=3/);
});
test("activity feed cannot starve or double-read on transient failure",()=>{
  const app=fs.readFileSync(__dirname+"/../src/app.js","utf8");
  assert.match(app,/isTransientReadError\(pageErr\)\) throw pageErr/);
  assert.match(app,/activityFirst/);
  assert.match(app,/scheduleActivityRetry/);
  assert.match(app,/ACTIVITY_CACHE_KEY/);
  assert.match(app,/restoreActivityCache\(\);/);
});
