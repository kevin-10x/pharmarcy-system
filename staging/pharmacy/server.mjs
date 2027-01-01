// Private loopback-only synthetic staging portal. Never start this on a public interface.
import http from "node:http";
import { createHmac, timingSafeEqual } from "node:crypto";
import {openStore} from "./store.mjs";
import {openCentralFixture} from "./central-fixture.mjs";
import {initialize, callback, webhook, validSignature} from "../../src/lib/billing-core.ts";
const store=openStore(), billingMode=process.env.PHARMACY_STAGE_BILLING_MODE??"direct-mock";
if(!["direct-mock","central-fixture"].includes(billingMode))throw Error("Unknown synthetic billing mode");
const central=billingMode==="central-fixture"?await openCentralFixture(process.env):null;
const port=Number(process.env.PHARMACY_STAGE_PORT??41938);
if(!Number.isInteger(port)||port<0||port>65535)throw Error("Invalid local port");
const amount=Number(process.env.PHARMACY_STAGE_PRICE_MINOR??100000);
if(!Number.isInteger(amount)||amount<100||amount>100000000)throw Error("Invalid illustrative KES minor-unit price");
let origin;
const money=cents=>new Intl.NumberFormat("en-KE",{style:"currency",currency:"KES",currencyDisplay:"narrowSymbol"}).format(cents/100);
const esc=value=>String(value??"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const refPattern=/^pharmacy-test-[a-f0-9-]{36}$/;
const styles=`
:root{--ink:#10231c;--paper:#f3f6f4;--leaf:#0e7c5a;--amber:#c77700;--alert:#b3261e}
*{box-sizing:border-box}body{font:16px/1.45 system-ui,sans-serif;color:var(--ink);background:var(--paper);margin:0}
.wrap{max-width:1050px;margin:auto;padding:1rem}.brand{font-size:1.2rem;font-weight:750;color:var(--leaf)}
nav{display:flex;flex-wrap:wrap;gap:.7rem;margin:1rem 0}a{color:var(--leaf);font-weight:650}h1{font-size:clamp(1.4rem,4vw,2rem);line-height:1.2}
.card{background:#fff;border:1px solid #dce5df;border-radius:12px;padding:1.1rem;margin:1rem 0}
.badge{background:#ffedc7;color:#704509;padding:.4rem .6rem;font-weight:700;border-radius:6px;display:inline-block}
.grid{display:grid;gap:1rem;grid-template-columns:repeat(auto-fit,minmax(min(100%,240px),1fr))}
form{display:flex;flex-wrap:wrap;align-items:flex-end;gap:.65rem;margin:.7rem 0}label{display:block;flex:1;min-width:130px}
input,select,button{font:inherit;min-height:44px;border-radius:7px;border:1px solid #b2c4b8;padding:.5rem .65rem;max-width:100%}
input,select{width:100%;background:white}button{background:var(--leaf);color:#fff;font-weight:700;cursor:pointer;min-width:90px}
button.quiet{background:white;color:var(--leaf)}button.alert{background:var(--alert)}
a:focus-visible,button:focus-visible,input:focus-visible{outline:2px solid var(--leaf);outline-offset:2px}
.table{overflow-x:auto}table{border-collapse:collapse;width:100%;min-width:620px}td,th{text-align:left;padding:.75rem;border-bottom:1px solid #e2e9e4;vertical-align:top}
.low{color:#955400;font-weight:700}.muted{color:#4c6256}.receipt{overflow-wrap:anywhere}.stack{display:block}.stack>*{display:block;margin:.7rem 0}.narrow{max-width:500px}.status{font-weight:700}.sr{position:absolute;left:-9999px}
@media(max-width:550px){.wrap{padding:.75rem}.grid{display:block}.grid>*{margin:.6rem 0}button{flex-grow:1}form.stack label{min-width:0}nav a{padding:.4rem}}
`;
const csrfField=actor=>'<input type="hidden" name="csrf" value="'+esc(actor.csrf)+'">';
function page(title,body,actor=null) {
 return '<!doctype html><html lang="en-KE"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>'+esc(title)+' | Hauzral Pharmacy</title><style>'+styles+'</style></head><body><main class="wrap"><header><div class="brand">Hauzral · Pharmacy</div><span class="badge">SYNTHETIC STAGE · NO REAL PAYMENTS</span>'+
 (actor?'<nav><a href="/">Overview</a><a href="/inventory">Inventory</a>'+(actor.role==="owner"?'<a href="/billing">Software license</a>':'')+
 '<form method="post" action="/logout">'+csrfField(actor)+'<button class="quiet">Sign out</button></form></nav><p class="muted">'+esc(actor.label)+' · '+esc(actor.email)+' · '+esc(actor.role)+'</p>':'')+
 '</header><h1>'+esc(title)+'</h1>'+body+'<footer class="muted">Local training pilot. Not the live pharmacy POS; no patients, real sales, SMS or payment prompts.</footer></main></body></html>';
}
function send(res,status,body,headers={}){
 res.writeHead(status,{"content-type":"text/html; charset=utf-8","cache-control":"no-store","x-content-type-options":"nosniff","referrer-policy":"same-origin","content-security-policy":"default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",...headers});
 res.end(body);
}
const redirect=(res,location,headers={})=>send(res,303,"",{location,...headers});
const error=(res,status,message,actor)=>send(res,status,page("Request unavailable","<p>"+esc(message)+"</p>",actor));
const rawCookie=req=>/(?:^|;\s*)pharmacy_stage=([a-f0-9]{64})(?:;|$)/.exec(req.headers.cookie??"")?.[1];
async function raw(req,limit=8192){
 const chunks=[];let length=0;
 for await(const chunk of req){length+=chunk.length;if(length>limit)throw Error("Oversize");chunks.push(chunk);}
 return Buffer.concat(chunks);
}
function same(a,b){return typeof a==="string"&&typeof b==="string"&&/^[a-f0-9]{64}$/.test(a)&&/^[a-f0-9]{64}$/.test(b)&&timingSafeEqual(Buffer.from(a),Buffer.from(b));}
const config=tenant=>({secret:store.secret, tenant,email:store.owner(tenant)?.email, amount, origin, databaseUrl:"separate-local-synthetic-sqlite",ownerPassword:"unused-individual-reauthorization"});
const deps=(tenant,actor)=>({cfg:config(tenant), staff:async()=>actor?.role==="owner"&&actor.tenant===tenant,
 ledger:store.ledger, fetcher:store.mockFetch, ownerPasswordValid:async pw=>store.reauthorize(actor,pw), checkoutChannels:["card","mobile_money"]});
async function coreResponse(res,r,actor) {
 const loc=r.headers.get("location");
 if(loc){
   const m=/^https:\/\/checkout\.paystack\.com\/mock\/(pharmacy-test-[a-f0-9-]{36})$/.exec(loc);
   if(m)return redirect(res,"/mock/checkout?reference="+encodeURIComponent(m[1]));
   if(loc.startsWith(origin+"/billing?reference="))return redirect(res,loc.slice(origin.length));
   return error(res,502,"Unexpected simulated checkout redirect",actor);
 }
 const b=await r.json().catch(()=>({error:"Unavailable"}));
 return error(res,r.status,b.error??"Request unavailable",actor);
}
function overview(actor) {
 const items=store.inventory(actor.tenant), low=items.filter(x=>x.stock<=x.reorderLevel);
 const e=Date.now()+60*864e5, expiring=items.filter(x=>Date.parse(x.expiry)<=e);
 return page("Stock overview",'<section class="grid"><div class="card"><h2>Inventory value</h2><p>'+esc(money(items.reduce((n,x)=>n+x.priceCents*x.stock,0)))+'</p><p>'+items.length+' sample products</p></div><div class="card"><h2>Reorder now</h2>'+low.map(x=>'<p class="low">'+esc(x.name)+' · '+x.stock+' left (reorder at '+x.reorderLevel+')</p>').join("")+'</div><div class="card"><h2>Expiring within 60 days</h2>'+ (expiring.length?expiring.map(x=>'<p>'+esc(x.name)+' · '+esc(x.expiry)+'</p>').join(""):'<p>No sample stock close to expiry.</p>')+'</div></section><p>Search and restock synthetic inventory. Owners manage the SaaS license separately.</p>',actor);
}
function inventory(actor,q) {
 const items=store.inventory(actor.tenant,q);
 const add=actor.role==="owner"?'<section class="card"><h2>Add a sample product</h2><form method="post" action="/inventory/add">'+csrfField(actor)+'<label>Name<input name="name" required maxlength="80" placeholder="Demo pack"></label><label>SKU<input name="sku" required maxlength="40"></label><label>Category<input name="category" maxlength="50"></label><label>Price (KSh)<input name="price" type="number" min="0" max="100000" step="0.01" required></label><label>Stock<input name="stock" type="number" min="0" max="1000000" required></label><label>Reorder at<input name="reorderLevel" type="number" min="0" max="1000000" required></label><label>Expiry date<input name="expiry" type="date" required></label><button>Add product</button></form></section>':'';
 return page("Inventory",add+'<section class="card"><form method="get" action="/inventory"><label>Search by name or SKU<input name="q" maxlength="100" value="'+esc(q)+'"></label><button class="quiet">Search</button></form><div class="table"><table><thead><tr><th>Product</th><th>Price (KSh)</th><th>Stock</th><th>Expiry</th><th>Restock</th><th>Actions</th></tr></thead><tbody>'+
 items.map(x=>'<tr><td><strong>'+esc(x.name)+'</strong><br><small>'+esc(x.sku)+' · '+esc(x.category)+'</small></td><td>'+esc(money(x.priceCents))+'</td><td class="'+(x.stock<=x.reorderLevel?"low":"")+'">'+x.stock+' / reorder at '+x.reorderLevel+'</td><td>'+esc(x.expiry)+'</td><td><form method="post" action="/inventory/restock">'+csrfField(actor)+'<input type="hidden" name="id" value="'+esc(x.id)+'"><label>+Qty<input aria-label="Add stock for '+esc(x.name)+'" type="number" name="qty" min="1" max="1000000" required></label><button class="quiet">Add</button></form></td><td>'+(actor.role==="owner"?'<form method="post" action="/inventory/delete">'+csrfField(actor)+'<input type="hidden" name="id" value="'+esc(x.id)+'"><button class="alert">Delete</button></form>':'')+'</td></tr>').join("")+'</tbody></table></div></section>',actor);
}
function centralBilling(actor,view){
 const header='<section class="card"><h2>Shared Hauzral software billing</h2><p>Private central test fixture only. No public checkout, actual entitlement, merchant money, prescriptions or patient data.</p>';
 if(!view)return page("Software license billing",header+'<p>Central sandbox unavailable. No payment or access presumed.</p></section>',actor);
 const pending=view.pending,receipt=view.receipt,pass=view.testPass;
 let html=header+'<p><strong>'+esc(money(view.amountMinor))+'</strong> / 30 days. Approved private test catalog. Manual one-time renewal only (no auto-debit).</p>';
 if(pass.active)html+='<p class="status">Verified simulated pass until '+esc(new Intl.DateTimeFormat("en-KE",{timeZone:"Africa/Nairobi",dateStyle:"medium",timeStyle:"short"}).format(new Date(pass.expiresAt)))+' EAT.</p>';
 if(receipt)html+='<p class="receipt">Verified test receipt: '+esc(receipt.reference)+' · '+esc(money(receipt.amountMinor))+'</p>';
 if(pending){
  html+='<p class="receipt">Pending central reference: '+esc(pending.reference)+'</p><p>'+ (pending.checkoutUrl?'Resume the existing simulated checkout; do not start another.':'Initialization uncertain. Verify the saved reference; do not start another payment.')+'</p>';
  if(pending.checkoutUrl)html+='<p><a href="/central/mock/checkout?reference='+encodeURIComponent(pending.reference)+'">Resume simulated checkout</a></p>';
  html+='<form method="post" action="/billing/central/check">'+csrfField(actor)+'<input type="hidden" name="reference" value="'+esc(pending.reference)+'"><button>Check saved central payment</button></form>';
 }else if(!pass.active)html+='<form method="post" action="/billing/central/start">'+csrfField(actor)+'<label>Confirm your individual owner password<input type="password" name="ownerPassword" required autocomplete="current-password"></label><label>Simulate payment method<select name="channel"><option value="mobile_money">M-Pesa · manual renewal</option><option value="card">Card simulation</option></select></label><button>Start simulated central renewal</button></form>';
 html+='</section><p>No real license access is granted; pharmacy inventory remains separate.</p>';
 return page("Software license billing",html,actor);
}
function billing(actor) {
 const receipts=store.receipts(actor.tenant);
 return page("Software license billing",'<section class="card"><h2>Hauzral Pharmacy · monthly software license</h2><p><strong>'+esc(money(amount))+'</strong> illustrative per calendar month (East Africa Time).</p><p>Manual one-time renewal. Simulated M-Pesa or card checkout; never a real payment, no automatic debit, no retail or medical sale. A saved reference can be checked after losing connectivity, without initiating a second payment.</p><form action="/billing/initialize" method="post">'+csrfField(actor)+'<label>Confirm your individual owner password<input type="password" name="ownerPassword" required autocomplete="current-password"></label><button>Start or resume simulated renewal</button></form></section><section class="card"><h2>Saved test receipts</h2>'+
 (receipts.length?receipts.map(r=>'<article class="receipt"><p class="status">'+esc(r.period)+' · '+esc(money(r.amount))+' · '+(r.status==="paid"?"Verified test receipt":"Pending verification")+'</p><small>'+esc(r.reference)+'</small><form method="post" action="/billing/check">'+csrfField(actor)+'<input type="hidden" name="reference" value="'+esc(r.reference)+'"><button class="quiet">Check saved payment</button></form></article>').join(""):'<p>No test receipt yet.</p>')+'</section><p>No real license access is granted.</p>',actor);
}
const isInt=(v,min,max)=>/^[0-9]+$/.test(v??"")&&Number.isInteger(Number(v))&&Number(v)>=min&&Number(v)<=max;
function formField(f,key,max){const v=f.get(key);return f.getAll(key).length===1&&typeof v==="string"&&v.trim().length>0&&v.length<=max?v.trim():null;}
async function handle(req,res) {
 if(!origin||req.headers.host!==new URL(origin).host)return error(res,403,"Local loopback only");
 const url=new URL(req.url,origin),path=url.pathname,method=req.method;
 if(!["GET","POST"].includes(method))return error(res,405,"Unsupported method");
 const session=rawCookie(req),actor=store.authenticate(session);
 if(central&&path==="/api/billing/webhook")return error(res,404,"Direct mock disabled in central mode");
 // Test-only webhook. It cannot be routed to any external provider.
 if(path==="/api/billing/webhook"&&method==="POST"){
   const body=await raw(req,128*1024),headers=new Headers(req.headers);
   if(!validSignature(body,headers,{secret:store.secret},new Date()))return error(res,401,"Invalid synthetic signature");
   let event;try{event=JSON.parse(body.toString())}catch{return error(res,400,"Malformed event")}
   const row=refPattern.test(event?.data?.reference??"")?store.findReference(event.data.reference):null;
   if(!row)return send(res,200,'{"received":true}',{"content-type":"application/json"});
   const r=await webhook(new Request(origin+path,{method:"POST",headers,body}),deps(row.tenant,null));
   return send(res,r.status,await r.text(),{"content-type":"application/json"});
 }
 if(path==="/login"&&method==="GET")return actor?redirect(res,"/"):send(res,200,page("Sign in",'<section class="card narrow"><form class="stack" method="post" action="/login"><label>Email<input type="email" name="email" required autocomplete="username"></label><label>Password<input type="password" name="password" required autocomplete="current-password"></label><button>Sign in</button></form><p>Use your individually provisioned synthetic owner or staff account.</p></section>'));
 if(method==="POST"&&req.headers.origin!==origin)return error(res,403,"Invalid request origin",actor);
 let f;
 if(method==="POST"){
   if(!String(req.headers["content-type"]??"").startsWith("application/x-www-form-urlencoded"))return error(res,415,"Use the local form",actor);
   f=new URLSearchParams((await raw(req)).toString());
 }
 if(path==="/login"&&method==="POST"){
   const email=formField(f,"email",254),password=formField(f,"password",256);
   const rawToken=email&&password?store.login(email,password):null;
   if(!rawToken)return error(res,401,"Sign-in unavailable. Check credentials or try later.");
   return redirect(res,"/",{"set-cookie":"pharmacy_stage="+rawToken+"; Path=/; HttpOnly; SameSite=Strict; Max-Age=14400"});
 }
 if(!actor)return method==="GET"?redirect(res,"/login"):error(res,401,"Sign-in required");
 if(method==="POST"&&(f.getAll("csrf").length!==1||!same(actor.csrf,f.get("csrf"))))return error(res,403,"Invalid form token",actor);
 if(path==="/logout"&&method==="POST"){store.logout(session);return redirect(res,"/login",{"set-cookie":"pharmacy_stage=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0"});}
 if(path==="/"&&method==="GET")return send(res,200,overview(actor));
 if(path==="/inventory"&&method==="GET")return send(res,200,inventory(actor,(url.searchParams.get("q")??"").slice(0,100)));
 if(path==="/inventory/restock"&&method==="POST"){
   const id=formField(f,"id",60),qty=f.get("qty");
   if(!id||!isInt(qty,1,1000000))return error(res,400,"Invalid sample stock quantity",actor);
   return store.restock(actor.tenant,id,Number(qty))?redirect(res,"/inventory"):error(res,404,"Sample product unavailable",actor);
 }
 if((path==="/inventory/add"||path==="/inventory/delete")&&method==="POST"){
   if(actor.role!=="owner")return error(res,403,"Owner role required",actor);
   if(path.endsWith("/delete")){
     return store.remove(actor.tenant,formField(f,"id",60)??"")?redirect(res,"/inventory"):error(res,404,"Sample product unavailable",actor);
   }
   const name=formField(f,"name",80),sku=formField(f,"sku",40),category=formField(f,"category",50)??"Sample supplies",price=f.get("price"),stock=f.get("stock"),reorderLevel=f.get("reorderLevel"),expiry=f.get("expiry");
   if(!name||!sku||!/^[0-9]+(?:\.[0-9]{1,2})?$/.test(price??"")||Number(price)>100000||!isInt(stock,0,1000000)||!isInt(reorderLevel,0,1000000)||!/^\d{4}-\d{2}-\d{2}$/.test(expiry??"")||!Number.isFinite(Date.parse(expiry)))return error(res,400,"Invalid sample product",actor);
   const [whole,fraction=""]=price.split(".");
   try{store.add(actor.tenant,{name:"Demo "+name,sku,category,priceCents:Number(whole)*100+Number(fraction.padEnd(2,"0")),stock:Number(stock),reorderLevel:Number(reorderLevel),expiry});}
   catch{return error(res,409,"Sample SKU already exists",actor);}
   return redirect(res,"/inventory");
 }
 if(central&&(path.startsWith("/billing")||path.startsWith("/central/")||path.startsWith("/mock")||path==="/api/billing/callback")){
   if(actor.role!=="owner")return error(res,403,"Billing owner role required",actor);
   if(path==="/billing"&&method==="GET"){
     const r=await central.operate(actor,"status",{});
     return send(res,r.status,centralBilling(actor,r.status===200?r.body:null));
   }
   if(path==="/billing/central/start"&&method==="POST"){
     if([...f.keys()].some(k=>!["csrf","ownerPassword","channel"].includes(k))||f.getAll("channel").length!==1)return error(res,400,"Unexpected billing fields",actor);
     if(!store.reauthorize(actor,formField(f,"ownerPassword",256)))return error(res,403,"Billing owner authorization required",actor);
     const channel=f.get("channel");if(!["mobile_money","card"].includes(channel))return error(res,400,"Invalid synthetic channel",actor);
     const status=await central.operate(actor,"status",{});
     if(status.status!==200)return error(res,status.status,status.body.error,actor);
     if(status.body.testPass.active||status.body.pending)return redirect(res,"/billing");
     let key;try{key=store.centralKey(actor,channel,status.body);}catch{return error(res,409,"Existing request must be verified",actor);}
     const r=await central.operate(actor,"checkout",{idempotencyKey:key,channel});
     // Even on an ambiguous response, do not create another checkout. Show the saved reference.
     if(r.status!==200)return redirect(res,"/billing");
     return redirect(res,r.body.pending?.checkoutUrl?"/central/mock/checkout?reference="+encodeURIComponent(r.body.pending.reference):"/billing");
   }
   if(path==="/billing/central/check"&&method==="POST"){
     if([...f.keys()].some(k=>!["csrf","reference"].includes(k)))return error(res,400,"Unexpected billing fields",actor);
     const ref=formField(f,"reference",60),r=await central.operate(actor,"verify",{reference:ref});
     return r.status===200?redirect(res,"/billing"):error(res,r.status,r.body.error,actor);
   }
   if(path==="/central/mock/checkout"||path==="/central/mock/complete"){
     const ref=method==="POST"?f.get("reference"):url.searchParams.get("reference");
     const status=await central.operate(actor,"status",{});
     if(status.status!==200||status.body.pending?.reference!==ref||!status.body.pending.checkoutUrl)return error(res,404,"Unknown central fixture reference",actor);
     if(path.endsWith("/checkout")&&method==="GET")return send(res,200,page("Simulated central checkout",'<section class="card"><p>'+esc(money(status.body.amountMinor))+' / 30 days software license only · '+esc(status.body.pending.channel==="mobile_money"?"M-Pesa manual":"card")+' simulation. No real phone/card or SMS.</p><form method="post" action="/central/mock/complete">'+csrfField(actor)+'<input type="hidden" name="reference" value="'+esc(ref)+'"><label>Connectivity scenario<select name="delivery"><option value="normal">Normal synthetic notification</option><option value="lost">Lost notification; verify later</option></select></label><button>Simulate successful test payment</button></form></section>',actor));
     if(path.endsWith("/complete")&&method==="POST"){
       if(!["normal","lost"].includes(f.get("delivery")))return error(res,400,"Invalid simulation",actor);
       return await central.complete(actor,ref,f.get("delivery"))?redirect(res,"/billing"):error(res,503,"Central notification pending; verify saved reference",actor);
     }
   }
   return error(res,404,"Direct mock disabled in central mode",actor);
 }
 if(path.startsWith("/billing")||path.startsWith("/mock")||path==="/api/billing/callback"){
   if(actor.role!=="owner")return error(res,403,"Billing owner role required",actor);
   if(path==="/billing"&&method==="GET")return send(res,200,billing(actor));
   if(path==="/billing/initialize"&&method==="POST") {
     const r=await initialize(new Request(origin+"/api/billing/initialize",{method:"POST",headers:{Origin:origin},body:f}),deps(actor.tenant,actor));
     return coreResponse(res,r,actor);
   }
   if((path==="/billing/check"&&method==="POST")||(path==="/api/billing/callback"&&method==="GET")){
     const ref=method==="POST"?f.get("reference"):url.searchParams.get("reference");
     if(!refPattern.test(ref??""))return error(res,400,"Invalid reference",actor);
     const r=await callback(new Request(origin+"/api/billing/callback?reference="+encodeURIComponent(ref)),deps(actor.tenant,actor));
     return coreResponse(res,r,actor);
   }
   const ref=method==="POST"?f.get("reference"):url.searchParams.get("reference");
   const row=refPattern.test(ref??"")?await store.ledger().find(actor.tenant,ref):null;
   if(!row)return error(res,404,"Unknown test reference",actor);
   if(path==="/mock/checkout"&&method==="GET"){
     if(row.status==="paid")return redirect(res,"/billing");
     return send(res,200,page("Simulated checkout",'<section class="card narrow"><p>'+esc(money(row.amount))+' software license. No real card, phone number, M-Pesa STK prompt or transaction.</p><form class="stack" method="post" action="/mock/complete">'+csrfField(actor)+'<input type="hidden" name="reference" value="'+esc(ref)+'"><label>Simulate payment method<select name="channel"><option value="mobile_money">M-Pesa — one-time manual payment simulation</option><option value="card">Card — simulation</option></select></label><label>Connectivity scenario<select name="delivery"><option value="normal">Normal test notification</option><option value="lost">Simulate lost notification; verify later</option></select></label><button>Simulate successful test payment</button></form><p><a href="/billing">Return without payment</a></p></section>',actor));
   }
   if(path==="/mock/complete"&&method==="POST"){
     if(!store.complete(actor.tenant,ref,f.get("channel")))return error(res,400,"Simulation unavailable",actor);
     if(f.get("delivery")==="lost")return redirect(res,"/billing");
     const body=JSON.stringify({event:"charge.success",data:{domain:"test",reference:ref}});
     const signature=createHmac("sha512",store.secret).update(body).digest("hex");
     const r=await webhook(new Request(origin+"/api/billing/webhook",{method:"POST",body,headers:{"x-paystack-signature":signature}}),deps(actor.tenant,null));
     if(r.status!==200)return error(res,503,"Test notification pending; use Check saved payment",actor);
     return redirect(res,"/billing");
   }
 }
 return error(res,404,"No such synthetic stage route",actor);
}
const server=http.createServer((req,res)=>handle(req,res).catch(()=>{if(!res.headersSent)error(res,503,"Synthetic stage unavailable");else res.end();}));
server.listen(port,"127.0.0.1",()=>{origin="http://127.0.0.1:"+server.address().port;console.log("READY "+origin);});
for(const signal of ["SIGTERM","SIGINT"])process.on(signal,()=>server.close(()=>{central?.close();store.db.close();process.exit(0);}));
