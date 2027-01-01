import assert from "node:assert/strict";
import {test} from "node:test";
import {createHmac} from "node:crypto";
import {billingConfig, initialize, callback, webhook, validSignature} from "../src/lib/billing-core.ts";
const env = {
 BILLING_MODE:"test", PAYSTACK_TEST_SECRET_KEY:"sk_test_syntheticKeyOnly123",
 BILLING_TEST_TENANT_ID:"demo-a", BILLING_TEST_EMAIL:"pharmacy@example.com",
 BILLING_TEST_ORIGIN:"https://sandbox.example.com", BILLING_TEST_MONTHLY_MINOR:"120000",
 AUTH_SECRET:"synthetic-session-secret-only-123456789", ADMIN_PASSWORD:"fake-staff", BILLING_TEST_OWNER_PASSWORD:"testOnlyIndependentOwnerPassword123!",
 DATABASE_URL:"postgresql://localhost/pharmacy", DIRECT_URL:"postgresql://localhost/pharmacy",
 BILLING_TEST_DATABASE_URL:"postgresql://localhost/pharmacy_billing_test",
};
const config = billingConfig(env);
const now = new Date("2027-01-01T00:00:00Z");
function build() {
 let records = [], calls = [], effects=0;
 let override={};
 let deps={cfg:config, staff:async()=>true, now:()=>now, ledger:()=>({
  reserve:async (row)=>{
    const existing=records.find(r=>r.tenant===row.tenant&&r.period===row.period);
    if(existing)return {row:existing,inserted:false};
    records.push(row);return {row,inserted:true};
  },
  find:async (tenant, reference)=>records.find(r=>r.reference===reference&&r.tenant===tenant)??null,
  recordUrl:async (tenant,reference,url)=>{records.find(r=>r.tenant===tenant&&r.reference===reference).authorizationUrl=url;},
  markPaid:async (tenant,reference,id)=>{
    const row=records.find(r=>r.tenant===tenant&&r.reference===reference);
    if(row.status==="paid") return false;
    row.status="paid";row.transactionId=id;effects++;return true;
  }
 }), fetcher:async (url, options)=>{
    calls.push({url,options});
    if(url.endsWith("/initialize")){
      const data=JSON.parse(options.body);
      return Response.json({status:true,data:{reference:data.reference,authorization_url:"https://checkout.paystack.com/fake"}});
    }
    const row=records.find(r=>url.endsWith(r.reference));
    return Response.json({status:true,data:{id:9876,domain:"test",amount:row.amount,currency:"KES",status:"success",reference:row.reference,customer:{email:row.email},...override}});
 }};
 return {deps, records,calls,effects:()=>effects, setVerify:x=>{override=x;}};
}
function init(opts={}) {
 return new Request(config.origin+"/api/billing/initialize",{method:"POST",headers:{Origin:config.origin},body:new URLSearchParams({ownerPassword:config.ownerPassword,amount:"1",tenant:"different",email:"patient@example.org"}),...opts});
}
function cb(ref) { return new Request(config.origin+"/api/billing/callback?reference="+ref); }
function event(ref, domain="test") { return JSON.stringify({event:"charge.success",data:{domain,reference:ref}}); }
function hook(body, signature=undefined) {
 return new Request(config.origin+"/api/billing/webhook",{method:"POST",body,headers:{"x-paystack-signature": signature??createHmac("sha512",config.secret).update(body).digest("hex")}});
}
test("defaults off, rejects missing or live key, invalid money, real email, shared or wrong DB, weak owner password",()=>{
 assert.ok(config);
 assert.equal(billingConfig({}),null);
 for(const [key,value] of [
  ["BILLING_MODE","live"],["PAYSTACK_TEST_SECRET_KEY","sk_live_abcdef1234567890"],
  ["BILLING_TEST_MONTHLY_MINOR","0"],["BILLING_TEST_MONTHLY_MINOR","1.5"],["BILLING_TEST_MONTHLY_MINOR","1e4"],
  ["BILLING_TEST_EMAIL","customer@pharmacy.test"],["BILLING_TEST_DATABASE_URL",env.DATABASE_URL],
  ["DATABASE_URL",env.BILLING_TEST_DATABASE_URL],["BILLING_TEST_OWNER_PASSWORD","short"],
  ["BILLING_TEST_ORIGIN","https://sandbox.example.com/path"],
  ["ADMIN_PASSWORD",env.BILLING_TEST_OWNER_PASSWORD],["AUTH_SECRET","short"]
 ])assert.equal(billingConfig({...env,[key]:value}),null,key);
});
test("disabled config blocks every handler before external calls",async()=>{
 const h=build(); h.deps.cfg=null;
 assert.equal((await initialize(init(),h.deps)).status,503);
 assert.equal((await callback(cb("invalid"),h.deps)).status,503);
 assert.equal((await webhook(hook("x"),h.deps)).status,503);
 assert.equal(h.calls.length,0);
});
test("staff session, billing owner and Origin required",async()=>{
 const h=build();h.deps.staff=async()=>false;
 assert.equal((await initialize(init(),h.deps)).status,401);
 assert.equal((await callback(cb("x"),h.deps)).status,401);
 h.deps.staff=async()=>true;
 assert.equal((await initialize(init({headers:{Origin:"https://evil.test"}}),h.deps)).status,403);
 assert.equal((await initialize(init({body:new URLSearchParams({ownerPassword:"wrong"})}),h.deps)).status,403);
 assert.equal(h.calls.length,0);
});
test("reserve before provider, fixed server KES amount/tenant/email, one monthly reference, hosted redirect only",async()=>{
 const h=build();
 const res=await initialize(init(),h.deps);
 assert.equal(res.status,303);assert.equal(res.headers.get("location"),"https://checkout.paystack.com/fake");
 assert.equal(h.records[0].tenant,config.tenant);assert.equal(h.records[0].status,"pending");
 const p=JSON.parse(h.calls[0].options.body);
 assert.equal(p.amount,"120000");assert.equal(p.currency,"KES");assert.equal(p.email,config.email);
 assert.equal(p.plan,undefined);assert.equal(p.callback_url,config.origin+"/api/billing/callback");
 assert.equal((await initialize(init(),h.deps)).status,303);
 assert.equal(h.calls.length,1);
});
test("failed initialization stays pending and cannot initialize duplicate",async()=>{
 const h=build();
 h.deps.fetcher=async()=>{throw Error("synthetic");};
 assert.equal((await initialize(init(),h.deps)).status,503);
 assert.equal(h.records.length,1);
 assert.equal((await initialize(init(),h.deps)).status,409);
});
test("host mismatch cannot redirect to attacker",async()=>{
 const h=build();h.deps.fetcher=async(u,o)=>Response.json({status:true,data:{reference:JSON.parse(o.body).reference,authorization_url:"https://checkout.paystack.com.evil.test/fake"}});
 assert.equal((await initialize(init(),h.deps)).status,503);
 assert.equal(h.records[0].authorizationUrl,null);
});
test("callback requires known valid tenant-owned reference, does not trust callback query",async()=>{
 const h=build(); await initialize(init(),h.deps);const ref=h.records[0].reference;
 assert.equal((await callback(cb("x"),h.deps)).status,400);
 h.deps.cfg={...config,tenant:"other-tenant"};
 assert.equal((await callback(cb(ref),h.deps)).status,404);
 assert.equal(h.effects(),0);h.deps.cfg=config;
 h.setVerify({status:"pending"});
 assert.match((await callback(cb(ref),h.deps)).headers.get("location"),new RegExp("reference="+ref+"$"));
 assert.equal(h.effects(),0);
});
test("verification rejects amount, currency, email, reference, domain and ID mismatch",async()=>{
 const h=build();await initialize(init(),h.deps);const ref=h.records[0].reference;
 for(const replacement of [{amount:1},{currency:"USD"},{customer:{email:"other@example.com"}},{reference:"other"},{domain:"live"},{id:"not-an-id"}]){
   h.setVerify(replacement);assert.equal((await callback(cb(ref),h.deps)).status,409);
 }
 assert.equal(h.effects(),0);
});
test("legacy webhook rejects forged signature and accepts genuine test event exactly once across webhook/callback replays",async()=>{
 const h=build();await initialize(init(),h.deps);const ref=h.records[0].reference;
 assert.equal((await webhook(hook(event(ref),"00".repeat(64)),h.deps)).status,401);
 assert.equal((await webhook(hook(event(ref,"live")),h.deps)).status,200);
 assert.equal(h.effects(),0);
 assert.equal((await webhook(hook(event(ref)),h.deps)).status,200);
 assert.equal(h.effects(),1);
 assert.equal((await webhook(hook(event(ref)),h.deps)).status,200);
 assert.match((await callback(cb(ref),h.deps)).headers.get("location"),new RegExp("reference="+ref+"$"));
 assert.equal(h.effects(),1);
 assert.equal((await initialize(init(),h.deps)).status,303);
 assert.equal(h.calls.length,2);
});
test("modern webhook validates timestamped raw-body digest, rejects stale, forged, absent modern header/downgrade",()=>{
 const cfg={...config,signingSecret:"whsec_syntheticSigningSecret"};
 const body=Buffer.from('{"event":"charge.success"}');
 const ts=Math.floor(now.getTime()/1000);
 const signed=t=>new Headers({"Paystack-Signature":"t="+t+",v1=whk_demo:"+createHmac("sha512",cfg.signingSecret).update(t+".").update(body).digest("hex")});
 assert.equal(validSignature(body,signed(ts),cfg,now),true);
 assert.equal(validSignature(body,signed(ts-301),cfg,now),false);
 assert.equal(validSignature(Buffer.concat([body,Buffer.from(" ")]),signed(ts),cfg,now),false);
 assert.equal(validSignature(body,new Headers({"x-paystack-signature":createHmac("sha512",cfg.secret).update(body).digest("hex")}),cfg,now),false);
});
test("oversize webhook, invalid JSON, and failed verification do not confirm payment",async()=>{
 const h=build();await initialize(init(),h.deps);const ref=h.records[0].reference;
 assert.equal((await webhook(hook("x".repeat(140000)),h.deps)).status,413);
 assert.equal((await webhook(hook("not-json"),h.deps)).status,400);
 h.setVerify({status:"pending"});
 assert.equal((await webhook(hook(event(ref)),h.deps)).status,503);
 assert.equal(h.effects(),0);
});
