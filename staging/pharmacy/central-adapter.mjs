// Server-only adapter; no real provider key, browser authority, or network client.
import {createHmac, randomUUID} from "node:crypto";
const PRODUCT="pharmacy-pos";
const referenceOK=v=>typeof v==="string"&&/^hzb-test-[a-f0-9-]{36}$/.test(v);
const fixtureEmail=v=>typeof v==="string"&&v.length<=120&&/^[a-zA-Z0-9._+-]+@example\.(com|org|net)$/.test(v);
const keyOK=v=>typeof v==="string"&&/^[A-Za-z0-9_-]{43,128}$/.test(v);
const response=(status,body)=>({status,body});
const b64=value=>Buffer.from(JSON.stringify(value)).toString("base64url");
export function pharmacyIdentity(actor){
 if(actor?.role!=="owner"||!/^demo-[a-z0-9-]{1,30}$/.test(actor.tenant??"")||!/^([a-f0-9]{8}-){1}[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(actor.id??"")||!fixtureEmail(actor.email))return null;
 return {product:PRODUCT,tenant:"test-"+actor.tenant,actor:"test-"+actor.id,email:actor.email.toLowerCase()};
}
function token(identity,key,now){
 const h=b64({alg:"HS256",typ:"JWT"}),p=b64({iss:identity.product,aud:"hauzral-central-billing-test",scope:"billing:admin",sub:identity.actor,tenant:identity.tenant,email:identity.email,jti:"test-"+randomUUID(),iat:now,exp:now+90});
 return h+"."+p+"."+createHmac("sha256",key).update(h+"."+p).digest("base64url");
}
const channelOK=v=>["card","mobile_money"].includes(v);
const dateOK=v=>typeof v==="string"&&Number.isFinite(Date.parse(v));
function safeView(b){
 if(!b||b.mode!=="test"||b.product!==PRODUCT||b.priceStatus!=="approved-private-test-only"||b.amountMinor!==50000||b.currency!=="KES"||b.intervalDays!==30||b.autoRenew!==false||b.productionEntitlement!==false||typeof b.testPass?.active!=="boolean"||
   !(b.testPass.expiresAt===null||dateOK(b.testPass.expiresAt)))return null;
 const receipt=b.receipt;
 if(receipt!==null&&(!referenceOK(receipt?.reference)||receipt.amountMinor!==50000||receipt.currency!=="KES"||!channelOK(receipt.channel)||!dateOK(receipt.verifiedAt)))return null;
 const pending=b.pending;
 if(pending!==null&&(!referenceOK(pending?.reference)||pending.amountMinor!==50000||!channelOK(pending.channel)||
   !["awaiting-verification","initialization-uncertain"].includes(pending.status)||
   !(pending.checkoutUrl===null||pending.checkoutUrl==="https://checkout.paystack.com/local-"+pending.reference)))return null;
 if(b.testPass.active&&(!receipt||!b.testPass.expiresAt))return null;
 return {mode:"test",product:PRODUCT,amountMinor:50000,currency:"KES",intervalDays:30,autoRenew:false,productionEntitlement:false,
  testPass:{active:b.testPass.active,expiresAt:b.testPass.expiresAt},receipt:receipt?{reference:receipt.reference,amountMinor:receipt.amountMinor,channel:receipt.channel,verifiedAt:receipt.verifiedAt}:null,
  pending:pending?{reference:pending.reference,checkoutUrl:pending.checkoutUrl,channel:pending.channel,status:pending.status}:null,
  ...(b.verification==="confirmed"||b.verification==="pending"?{verification:b.verification}:{})};
}
export function createPharmacyCentralAdapter({assertionKey,requestCentral,clock=()=>Math.floor(Date.now()/1000)}){
 return async function operate(actor,action,payload={}){
  const identity=pharmacyIdentity(actor);
  if(!identity)return response(403,{error:"Synthetic pharmacy owner required"});
  if(!keyOK(assertionKey)||typeof requestCentral!=="function")return response(503,{error:"Central test billing is disabled"});
  if(!payload||typeof payload!=="object"||Array.isArray(payload))return response(400,{error:"Invalid billing request"});
  const keys=Object.keys(payload);
  if(!(action==="status"&&keys.length===0||action==="checkout"&&keys.length===2&&keys.every(k=>["idempotencyKey","channel"].includes(k))&&/^[A-Za-z0-9_-]{16,100}$/.test(payload.idempotencyKey??"")&&channelOK(payload.channel)||action==="verify"&&keys.length===1&&referenceOK(payload.reference)))
   return response(400,{error:"Invalid billing request"});
  try{
   const r=await requestCentral(new Request("https://billing.example.test/v1/products/"+PRODUCT+"/"+action,{method:"POST",headers:{authorization:"Bearer "+token(identity,assertionKey,clock()),"content-type":"application/json"},body:JSON.stringify(payload)}));
   if(!r.ok)return response(r.status,{error:"Central test billing unavailable or reference not accessible"});
   const b=safeView(await r.json());
   return b?response(200,b):response(503,{error:"Unexpected central test response; no access granted"});
  }catch{return response(503,{error:"Central test billing unavailable; check saved reference"});}
 };
}
