import assert from "node:assert/strict";
import {test} from "node:test";
import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {spawn} from "node:child_process";
import {once} from "node:events";
import {randomBytes,createHmac} from "node:crypto";
import {openStore} from "../staging/pharmacy/store.mjs";
const pwd=()=>randomBytes(24).toString("hex");
test("private pharmacy staging: persistent authenticated accounts, tenant-scoped inventory, owner KES renewal, lost connection recovery, signed webhook replay", async()=>{
 const folder=mkdtempSync(join(tmpdir(),"hauzral-pharmacy-stage-"));
 const env={...process.env,PHARMACY_STAGE_MODE:"synthetic",PHARMACY_STAGE_DB:join(folder,"pharmacy-stage.sqlite"),PHARMACY_STAGE_PORT:"0",PHARMACY_STAGE_PRICE_MINOR:"123450"};
 const passwordA=pwd(),passwordB=pwd(),passwordStaff=pwd();
 const st=openStore(env);
 st.provision("demo-eldoret","owner","owner-a@example.com",passwordA);
 st.provision("demo-nairobi","owner","owner-b@example.com",passwordB);
 st.provision("demo-eldoret","staff","staff-a@example.com",passwordStaff);
 const aId=st.inventory("demo-eldoret")[0].id,bId=st.inventory("demo-nairobi")[0].id;
 const secret=st.secret;
 assert.notEqual(st.db.prepare("SELECT password_hash FROM account WHERE email=?").get("owner-a@example.com").password_hash,passwordA);
 assert.equal(st.inventory("demo-eldoret").length,2);
 st.db.close();
 let child,origin;
 async function start(port="0"){
  child=spawn(process.execPath,["staging/pharmacy/server.mjs"],{env:{...env,PHARMACY_STAGE_PORT:port},stdio:["ignore","pipe","pipe"]});
  origin=await new Promise((resolve,reject)=>{
   const timer=setTimeout(()=>reject(Error("Stage startup timed out")),8000);
   let stdout="",stderr="";
   child.stdout.on("data",b=>{stdout+=b;const m=/READY (http:\/\/127\.0\.0\.1:\d+)/.exec(stdout);if(m){clearTimeout(timer);resolve(m[1]);}});
   child.stderr.on("data",b=>{stderr+=b;});
   child.once("exit",()=>{clearTimeout(timer);reject(Error("Stage exited before startup "+stderr));});
  });
 }
 async function stop(){if(child&&child.exitCode===null){child.kill("SIGTERM");await once(child,"exit");}}
 const get=(path,cookie)=>fetch(origin+path,{redirect:"manual",headers:cookie?{Cookie:cookie}:{}});
 const post=(path,body,cookie,override={})=>fetch(origin+path,{method:"POST",redirect:"manual",headers:{Origin:origin,...(cookie?{Cookie:cookie}:{}),...override},body:new URLSearchParams(body)});
 async function login(email,password){
  const r=await post("/login",{email,password});assert.equal(r.status,303);const raw=r.headers.get("set-cookie");
  assert.match(raw,/HttpOnly/);assert.match(raw,/SameSite=Strict/);
  const cookie=raw.split(";")[0];const home=await get("/",cookie);assert.equal(home.status,200);
  const html=await home.text();const csrf=/name="csrf" value="([a-f0-9]{64})"/.exec(html)?.[1];assert.ok(csrf);
  return {cookie,csrf};
 }
 try{
  assert.throws(()=>openStore({...env,PHARMACY_STAGE_MODE:"live"}),/synthetic/);
  await start();
  assert.equal((await get("/")).status,303);
  assert.equal((await post("/login",{email:"owner-a@example.com",password:"wrong"})).status,401);
  const a=await login("owner-a@example.com",passwordA), b=await login("owner-b@example.com",passwordB), sf=await login("staff-a@example.com",passwordStaff);
  const aInventory=await get("/inventory",a.cookie);
  assert.equal(aInventory.status,200);assert.equal(aInventory.headers.get("referrer-policy"),"same-origin");assert.match(aInventory.headers.get("content-security-policy"),/form-action 'self'/);
  const html=await aInventory.text();assert.match(html,/viewport/);assert.match(html,/Reorder at/i);assert.match(html,new RegExp(aId));assert.doesNotMatch(html,new RegExp(bId));
  assert.equal((await post("/inventory/restock",{csrf:a.csrf,id:bId,qty:5},a.cookie)).status,404);
  assert.equal((await post("/inventory/restock",{csrf:"wrong",id:aId,qty:5},a.cookie)).status,403);
  assert.equal((await post("/inventory/restock",{csrf:sf.csrf,id:aId,qty:3},sf.cookie)).status,303);
  assert.equal((await post("/inventory/delete",{csrf:sf.csrf,id:aId},sf.cookie)).status,403);
  assert.equal((await post("/inventory/add",{csrf:a.csrf,name:"local sample",sku:"TEST-1",category:"Sample",price:"99.95",stock:"12",reorderLevel:"2",expiry:"2028-01-01"},a.cookie)).status,303);
  assert.match(await (await get("/inventory?q=TEST-1",a.cookie)).text(),/Demo local sample/);
  assert.doesNotMatch(await (await get("/inventory?q=TEST-1",b.cookie)).text(),/Demo local sample/);
  assert.equal((await get("/billing",sf.cookie)).status,403);
  assert.equal((await post("/billing/initialize",{csrf:sf.csrf,ownerPassword:passwordStaff},sf.cookie)).status,403);
  assert.equal((await post("/billing/initialize",{csrf:a.csrf,ownerPassword:passwordA},a.cookie,{Origin:"https://evil.example"})).status,403);
  assert.equal((await post("/billing/initialize",{csrf:a.csrf,ownerPassword:passwordA},a.cookie,{Origin:"null"})).status,403);
  assert.equal((await post("/billing/initialize",{csrf:a.csrf,ownerPassword:"wrong"},a.cookie)).status,403);
  const bill=await post("/billing/initialize",{csrf:a.csrf,ownerPassword:passwordA,amount:"1",tenant:"demo-nairobi",email:"fake@example.com"},a.cookie);
  assert.equal(bill.status,303);const loc=bill.headers.get("location"),ref=new URL(loc,origin).searchParams.get("reference");assert.match(loc,/^\/mock\/checkout/);
  const checkout=await get(loc,a.cookie);assert.equal(checkout.status,200);assert.match(await checkout.text(),/M-Pesa — one-time manual payment simulation/);
  assert.equal((await get(loc,b.cookie)).status,404);
  assert.equal((await post("/mock/complete",{csrf:b.csrf,reference:ref,channel:"mobile_money",delivery:"normal"},b.cookie)).status,404);
  assert.equal((await post("/billing/check",{csrf:b.csrf,reference:ref},b.cookie)).status,404);
  const pending=await post("/billing/check",{csrf:a.csrf,reference:ref},a.cookie);assert.equal(pending.status,303);
  assert.match(await (await get("/billing",a.cookie)).text(),/Pending verification/);
  const repeated=await post("/billing/initialize",{csrf:a.csrf,ownerPassword:passwordA},a.cookie);assert.equal(repeated.headers.get("location"),loc);
  assert.equal((await post("/mock/complete",{csrf:a.csrf,reference:ref,channel:"mobile_money",delivery:"lost"},a.cookie)).status,303);
  assert.match(await (await get("/billing",a.cookie)).text(),/Pending verification/);
  const event=JSON.stringify({event:"charge.success",data:{domain:"test",reference:ref}});
  assert.equal((await fetch(origin+"/api/billing/webhook",{method:"POST",body:event,headers:{"x-paystack-signature":"00".repeat(64)}})).status,401);
  const oldPort=new URL(origin).port;await stop();await start(oldPort);
  assert.equal((await get("/",a.cookie)).status,200,"persisted session survives process restart");
  assert.match(await (await get("/inventory?q=TEST-1",a.cookie)).text(),/Demo local sample/);
  assert.match(await (await get("/billing",a.cookie)).text(),/Pending verification/);
  assert.equal((await post("/billing/check",{csrf:a.csrf,reference:ref},a.cookie)).status,303);
  const restored=await (await get("/billing",a.cookie)).text();assert.match(restored,/Verified test receipt/);assert.match(restored,/No real license access is granted/);
  assert.doesNotMatch(await (await get("/billing",b.cookie)).text(),new RegExp(ref));
  const signature=createHmac("sha512",secret).update(event).digest("hex");
  for(let i=0;i<2;i++)assert.equal((await fetch(origin+"/api/billing/webhook",{method:"POST",body:event,headers:{"x-paystack-signature":signature}})).status,200);
  assert.match((await post("/billing/initialize",{csrf:a.csrf,ownerPassword:passwordA},a.cookie)).headers.get("location"),/^\/billing\?reference=/);
  const db=openStore(env);const receipts=db.receipts("demo-eldoret");assert.equal(receipts.length,1);assert.equal(receipts[0].status,"paid");assert.equal(receipts[0].amount,123450);assert.equal(db.db.prepare("SELECT count(*) n FROM mock_transaction").get().n,1);assert.equal(db.db.prepare("SELECT channel FROM mock_transaction").get().channel,"mobile_money");
  assert.equal(db.receipts("demo-nairobi").length,0);assert.equal(db.inventory("demo-nairobi").length,2);
  assert.equal(db.inventory("demo-eldoret").find(x=>x.id===aId).stock,10);db.db.close();
  assert.equal((await post("/logout",{csrf:a.csrf},a.cookie)).status,303);
  assert.equal((await get("/",a.cookie)).status,303,"revoked session cannot be replayed");
 } finally {await stop();rmSync(folder,{recursive:true,force:true});}
});
