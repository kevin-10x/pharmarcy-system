import test from "node:test";
import assert from "node:assert/strict";
import {randomBytes,createHmac,randomUUID} from "node:crypto";
import {mkdtempSync,rmSync} from "node:fs";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {spawn} from "node:child_process";
import {once} from "node:events";
import {DatabaseSync} from "node:sqlite";
import {pathToFileURL} from "node:url";
import {openStore} from "../staging/pharmacy/store.mjs";
import {createPharmacyCentralAdapter} from "../staging/pharmacy/central-adapter.mjs";
const active={mode:"test",product:"pharmacy-pos",priceStatus:"approved-private-test-only",amountMinor:50000,currency:"KES",intervalDays:30,autoRenew:false,productionEntitlement:false,testPass:{active:false,expiresAt:null},receipt:null,pending:null};
test("central pharmacy adapter signs server owner identity, rejects client fields, non-test response, no key and staff",async()=>{
 const key=randomBytes(32).toString("base64url"),actor={id:randomUUID(),tenant:"demo-eldoret",role:"owner",email:"owner@example.com"};
 let calls=0,answer=active;
 const requestCentral=async req=>{
  calls++;assert.match(req.url,/\/v1\/products\/pharmacy-pos\/status$/);
  const [h,p,s]=req.headers.get("authorization").slice(7).split(".");
  const body=JSON.parse(Buffer.from(p,"base64url"));
  assert.equal(s,createHmac("sha256",key).update(h+"."+p).digest("base64url"));
  assert.equal(body.iss,"pharmacy-pos");assert.equal(body.tenant,"test-demo-eldoret");assert.equal(body.sub,"test-"+actor.id);assert.equal(body.exp-body.iat,90);assert.equal(body.email,actor.email);
  assert.deepEqual(await req.json(),{});
  return Response.json(answer);
 };
 const operate=createPharmacyCentralAdapter({assertionKey:key,requestCentral});
 assert.equal((await operate(actor,"status",{tenant:"attacker"})).status,400);
 assert.equal((await operate({...actor,role:"staff"},"status",{})).status,403);
 assert.equal((await operate({...actor,email:"not-fixture@other.invalid"},"status",{})).status,403);
 assert.equal((await createPharmacyCentralAdapter({requestCentral})(actor,"status",{})).status,503);
 assert.equal(calls,0);assert.equal((await operate(actor,"status",{})).status,200);
 for(const bad of [{mode:"live"},{product:"nexus-pos"},{productionEntitlement:true},{amountMinor:1}]){
  answer={...active,...bad};assert.equal((await operate(actor,"status",{})).status,503);
 }
});
const candidate=process.env.PHARMACY_CENTRAL_TEST_DIR;
test("actual pinned central Worker through authenticated pharmacy HTTP UI, recovery after restart, isolation, webhook replay and no-key fail-closed",{skip:!candidate},async()=>{
 const dir=mkdtempSync(join(tmpdir(),"pharmacy-central-http-"));
 const env={...process.env,PHARMACY_STAGE_MODE:"synthetic",PHARMACY_STAGE_DB:join(dir,"pharmacy-stage.sqlite"),PHARMACY_STAGE_PORT:"0",PHARMACY_STAGE_BILLING_MODE:"central-fixture",PHARMACY_STAGE_CENTRAL_CANDIDATE_DIR:candidate};
 const pwA=randomBytes(24).toString("hex"),pwB=randomBytes(24).toString("hex"),pwS=randomBytes(24).toString("hex");
 const store=openStore(env);store.provision("demo-a","owner","owner-a@example.com",pwA);store.provision("demo-b","owner","owner-b@example.com",pwB);store.provision("demo-a","staff","staff-a@example.com",pwS);
 const ownerA=store.db.prepare("SELECT id FROM account WHERE email='owner-a@example.com'").get().id;store.db.close();
 let child,origin;
 async function start(port="0",extra={}){
  child=spawn(process.execPath,["staging/pharmacy/server.mjs"],{env:{...env,PHARMACY_STAGE_PORT:port,...extra},stdio:["ignore","pipe","pipe"]});
  origin=await new Promise((resolve,reject)=>{
   const timer=setTimeout(()=>reject(Error("Central stage startup timeout")),10000);
   let stdout="",stderr="";
   child.stdout.on("data",b=>{stdout+=b;const m=/READY (http:\/\/127\.0\.0\.1:\d+)/.exec(stdout);if(m){clearTimeout(timer);resolve(m[1]);}});
   child.stderr.on("data",b=>{stderr+=b;});child.once("exit",()=>{clearTimeout(timer);reject(Error("Stage startup failed "+stderr));});
  });
 }
 async function stop(){if(child&&child.exitCode===null){child.kill("SIGTERM");await once(child,"exit");}}
 const get=(path,cookie)=>fetch(origin+path,{redirect:"manual",headers:cookie?{Cookie:cookie}:{}});
 const post=(path,body,cookie)=>fetch(origin+path,{method:"POST",redirect:"manual",headers:{Origin:origin,...(cookie?{Cookie:cookie}:{})},body:new URLSearchParams(body)});
 async function login(email,password){const r=await post("/login",{email,password});assert.equal(r.status,303);const cookie=r.headers.get("set-cookie").split(";")[0];const html=await (await get("/",cookie)).text();return {cookie,csrf:/name="csrf" value="([a-f0-9]{64})"/.exec(html)[1]};}
 try {
  await start();const a=await login("owner-a@example.com",pwA),b=await login("owner-b@example.com",pwB),s=await login("staff-a@example.com",pwS);
  assert.equal((await get("/billing",s.cookie)).status,403);
  const billing=await (await get("/billing",a.cookie)).text();assert.match(billing,/500\.00/);assert.match(billing,/30 days/);
  assert.equal((await post("/billing/central/start",{csrf:a.csrf,ownerPassword:pwA,channel:"mobile_money",amount:"1",tenant:"demo-b"},a.cookie)).status,400);
  assert.equal((await post("/billing/initialize",{csrf:a.csrf,ownerPassword:pwA},a.cookie)).status,404);
  const r=await post("/billing/central/start",{csrf:a.csrf,ownerPassword:pwA,channel:"mobile_money"},a.cookie);
  assert.equal(r.status,303);const loc=r.headers.get("location");assert.match(loc,/^\/central\/mock\/checkout/);const ref=new URL(loc,origin).searchParams.get("reference");
  assert.match(await (await get(loc,a.cookie)).text(),/M-Pesa manual/);assert.equal((await get(loc,b.cookie)).status,404);
  assert.equal((await post("/billing/central/check",{csrf:b.csrf,reference:ref},b.cookie)).status,404);
  assert.equal((await post("/central/mock/complete",{csrf:b.csrf,reference:ref,delivery:"normal"},b.cookie)).status,404);
  assert.equal((await post("/central/mock/complete",{csrf:a.csrf,reference:ref,delivery:"lost"},a.cookie)).status,303);
  assert.match(await (await get("/billing",a.cookie)).text(),new RegExp("Pending central reference: "+ref));
  const port=new URL(origin).port;await stop();await start(port,{PHARMACY_STAGE_CENTRAL_LOSE_FIRST_INIT:"1"});
  assert.match(await (await get("/billing",a.cookie)).text(),new RegExp(ref));
  assert.equal((await post("/billing/central/check",{csrf:a.csrf,reference:ref},a.cookie)).status,303);
  assert.match(await (await get("/billing",a.cookie)).text(),/Verified test receipt/);
  assert.equal((await post("/billing/central/check",{csrf:a.csrf,reference:ref},a.cookie)).status,303);
  // B loses initialization reply. Status retains a single durable reference, retry does not initialize again.
  assert.equal((await post("/billing/central/start",{csrf:b.csrf,ownerPassword:pwB,channel:"card"},b.cookie)).headers.get("location"),"/billing");
  const held=await (await get("/billing",b.cookie)).text();assert.match(held,/Initialization uncertain/);
  const bRef=/Pending central reference: (hzb-test-[a-f0-9-]{36})/.exec(held)[1];
  assert.equal((await post("/billing/central/start",{csrf:b.csrf,ownerPassword:pwB,channel:"card"},b.cookie)).headers.get("location"),"/billing");
  assert.match(await (await get("/billing",b.cookie)).text(),new RegExp(bRef));
  await stop();await start(port,{PHARMACY_STAGE_CENTRAL_NO_KEY:"1"});
  assert.equal((await get("/billing",a.cookie)).status,503);
  assert.equal((await post("/billing/central/start",{csrf:a.csrf,ownerPassword:pwA,channel:"card"},a.cookie)).status,503);
  await stop();
  const sqlite=new DatabaseSync(join(dir,"pharmacy-central-stage.sqlite"));
  try{
   const ledger=sqlite.prepare("SELECT * FROM payment_ledger").all();assert.equal(ledger.length,1);assert.equal(ledger[0].reference,ref);assert.equal(ledger[0].amount_minor,50000);assert.equal(ledger[0].product,"pharmacy-pos");
   const rows=sqlite.prepare("SELECT * FROM billing_intents ORDER BY account").all();assert.equal(rows.length,2);assert.equal(rows[0].actor,"test-"+ownerA);assert.equal(rows[0].account,"test-demo-a");assert.equal(rows[0].payer_email,"owner-a@example.com");assert.equal(rows[1].reference,bRef);
   assert.equal(sqlite.prepare("SELECT count(*) n FROM fixture_provider").get().n,2);
   const prior=sqlite.prepare("SELECT paid_until FROM test_access WHERE product='pharmacy-pos' AND account='test-demo-a'").get().paid_until;
   const {createHandler}=await import(pathToFileURL(join(candidate,"src/worker.mjs")).href);
   const {mintTestAssertion}=await import(pathToFileURL(join(candidate,"src/auth.mjs")).href);
   const meta=key=>sqlite.prepare("SELECT value FROM fixture_meta WHERE key=?").get(key).value;
   const d1={prepare(sql){return {bind(...vals){const stmt=sqlite.prepare(sql);return {async first(){return stmt.get(...vals)??null;},async run(){return stmt.run(...vals);}};}};}};
   const providerKey=meta("mock_provider_key"),cfg={DB:d1,BILLING_MODE:"test",ALLOW_TEST_CHECKOUT:"1",ALLOW_LIVE_PAYMENTS:"0",PUBLISH_APPROVED_PRICES:"0",BILLING_TEST_PRODUCTS:"pharmacy-pos,nexus-pos",BILLING_CALLBACK_ORIGIN:"https://billing.example.test",PAYSTACK_TEST_SECRET_KEY:providerKey,PAYSTACK_WEBHOOK_MODE:"legacy-test",PHARMACY_ASSERTION_KEY:meta("PHARMACY_ASSERTION_KEY"),NEXUS_ASSERTION_KEY:meta("NEXUS_ASSERTION_KEY")};
   const handler=createHandler({providerFetch:()=>{throw Error("Replay/cross-product must not call provider");}});
   const bearer=await mintTestAssertion({product:"nexus-pos",tenant:"test-demo-a",actor:"test-"+ownerA,email:"owner-a@example.com",secret:cfg.NEXUS_ASSERTION_KEY});
   const cross=await handler(new Request("https://billing.example.test/v1/products/nexus-pos/verify",{method:"POST",headers:{authorization:"Bearer "+bearer,"content-type":"application/json"},body:JSON.stringify({reference:ref})}),cfg);
   assert.equal(cross.status,404);
   const body=JSON.stringify({event:"charge.success",data:{reference:ref}}),signature=createHmac("sha512",providerKey).update(body).digest("hex");
   for(const [sig,expected] of [["0".repeat(128),401],[signature,200],[signature,200]]){
    const replay=await handler(new Request("https://billing.example.test/webhooks/paystack",{method:"POST",body,headers:{"x-paystack-signature":sig}}),cfg);assert.equal(replay.status,expected);
   }
   assert.equal(sqlite.prepare("SELECT count(*) n FROM payment_ledger").get().n,1);
   assert.equal(sqlite.prepare("SELECT paid_until FROM test_access WHERE product='pharmacy-pos' AND account='test-demo-a'").get().paid_until,prior);
  }finally{sqlite.close();}
 }finally{await stop();rmSync(dir,{recursive:true,force:true});}
});
