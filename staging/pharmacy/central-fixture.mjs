// Exact pinned central Worker runs locally in-process against a separate synthetic SQLite DB.
// It never makes an external network request and never reads real payment/provider credentials.
import {DatabaseSync} from "node:sqlite";
import {createHash,randomBytes,createHmac} from "node:crypto";
import {readFileSync,existsSync,lstatSync,openSync,closeSync,chmodSync} from "node:fs";
import {join,dirname,isAbsolute} from "node:path";
import {pathToFileURL} from "node:url";
import {createPharmacyCentralAdapter} from "./central-adapter.mjs";
const fingerprints={
 "src/auth.mjs":"cb3a9787013b338876c3206b9b3170ab714a5dc86018dd91019c6cea9ba1e486",
 "src/catalog.mjs":"5a382c37cd69b77968a486d61836eace5187955443cd1df5b429a2b4e4a75ec2",
 "src/worker.mjs":"74e3c0c8bfeaa16338c3d458479ceed80c847f98bc4407ad58db58bdc25ae30d",
 "migrations/0001_billing.sql":"ff06b3f2b6aa71bed7ae094c4a20f62900b0794ab417a1d8ecd59d9db937f01a"
};
export async function openCentralFixture(env){
 if(env.PHARMACY_STAGE_MODE!=="synthetic"||env.PHARMACY_STAGE_BILLING_MODE!=="central-fixture")throw Error("Explicit local central fixture mode required");
 const dir=env.PHARMACY_STAGE_CENTRAL_CANDIDATE_DIR;
 if(!dir||!isAbsolute(dir))throw Error("Explicit pinned central candidate directory required");
 for(const [file,sha] of Object.entries(fingerprints))if(createHash("sha256").update(readFileSync(join(dir,file))).digest("hex")!==sha)throw Error("Central candidate fingerprint mismatch");
 const {createHandler}=await import(pathToFileURL(join(dir,"src/worker.mjs")).href);
 const {CATALOG}=await import(pathToFileURL(join(dir,"src/catalog.mjs")).href);
 if(CATALOG["pharmacy-pos"].amount!==50000)throw Error("Pharmacy catalog mismatch");
 const path=join(dirname(env.PHARMACY_STAGE_DB),"pharmacy-central-stage.sqlite");
 const exists=existsSync(path);
 if(exists&&(!lstatSync(path).isFile()||lstatSync(path).isSymbolicLink()))throw Error("Invalid central fixture path");
 if(!exists)closeSync(openSync(path,"wx",0o600));
 const sqlite=new DatabaseSync(path);
 try{
  sqlite.exec("PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;");
  if(exists){let tag;try{tag=sqlite.prepare("SELECT value FROM fixture_meta WHERE key='purpose'").get()?.value;}catch{}if(tag!=="Pharmacy central synthetic fixture v1")throw Error("Not a central fixture database");}
  else {
   sqlite.exec(readFileSync(join(dir,"migrations/0001_billing.sql"),"utf8"));
   sqlite.exec("CREATE TABLE fixture_meta(key TEXT PRIMARY KEY,value TEXT NOT NULL); CREATE TABLE fixture_provider(id INTEGER PRIMARY KEY AUTOINCREMENT,reference TEXT UNIQUE NOT NULL,product TEXT NOT NULL,amount INTEGER NOT NULL,email TEXT NOT NULL,channel TEXT NOT NULL,status TEXT NOT NULL CHECK(status IN ('pending','success')));");
   sqlite.prepare("INSERT INTO fixture_meta VALUES('purpose','Pharmacy central synthetic fixture v1')").run();
  }
  chmodSync(path,0o600);
  const meta=(key,value)=>{sqlite.prepare("INSERT OR IGNORE INTO fixture_meta VALUES(?,?)").run(key,value);return sqlite.prepare("SELECT value FROM fixture_meta WHERE key=?").get(key).value;};
  const keys=Object.fromEntries(Object.values(CATALOG).map(p=>[p.key,meta(p.key,randomBytes(32).toString("base64url"))]));
  const providerKey=meta("mock_provider_key","sk_test_"+randomBytes(32).toString("hex"));
  const DB={prepare(sql){return {bind(...values){const st=sqlite.prepare(sql);return {async first(column){const row=st.get(...values)??null;return column?row?.[column]??null:row;},async run(){return st.run(...values);}};}};}};
  const config={DB,BILLING_MODE:"test",ALLOW_TEST_CHECKOUT:"1",ALLOW_LIVE_PAYMENTS:"0",PUBLISH_APPROVED_PRICES:"0",BILLING_TEST_PRODUCTS:Object.keys(CATALOG).join(","),BILLING_CALLBACK_ORIGIN:"https://billing.example.test",PAYSTACK_TEST_SECRET_KEY:providerKey,PAYSTACK_WEBHOOK_MODE:"legacy-test",...keys};
  let loseNext=env.PHARMACY_STAGE_CENTRAL_LOSE_FIRST_INIT==="1";
  const providerFetch=async(url,opts)=>{
   if(opts.headers?.Authorization!=="Bearer "+providerKey||opts.redirect!=="error")throw Error("Mock provider auth mismatch");
   if(url==="https://api.paystack.co/transaction/initialize"&&opts.method==="POST"){
    const p=JSON.parse(opts.body),product=JSON.parse(p.metadata).product;
    if(!Object.hasOwn(CATALOG,product)||p.amount!==CATALOG[product].amount||p.currency!=="KES"||p.callback_url!=="https://billing.example.test/return"||!/^hzb-test-[a-f0-9-]{36}$/.test(p.reference)||!/^[A-Za-z0-9._+-]+@example\.(com|org|net)$/.test(p.email)||!["card","mobile_money"].includes(p.channels?.[0])||p.channels.length!==1)throw Error("Invalid synthetic provider payload");
    sqlite.prepare("INSERT INTO fixture_provider(reference,product,amount,email,channel,status) VALUES(?,?,?,?,?,'pending')").run(p.reference,product,p.amount,p.email,p.channels[0]);
    if(loseNext){loseNext=false;throw Error("Simulated lost initialize reply");}
    return Response.json({status:true,data:{reference:p.reference,authorization_url:"https://checkout.paystack.com/local-"+p.reference}});
   }
   const ref=/^https:\/\/api\.paystack\.co\/transaction\/verify\/(hzb-test-[a-f0-9-]{36})$/.exec(url)?.[1];
   if(!ref)throw Error("External provider network forbidden");
   const row=sqlite.prepare("SELECT * FROM fixture_provider WHERE reference=?").get(ref);
   return row?Response.json({status:true,data:{id:row.id,reference:row.reference,domain:"test",currency:"KES",amount:row.amount,status:row.status,channel:row.channel,customer:{email:row.email}}}):Response.json({status:false},{status:404});
  };
  const handler=createHandler({providerFetch}),requestCentral=req=>handler(req,config);
  const operate=createPharmacyCentralAdapter({assertionKey:env.PHARMACY_STAGE_CENTRAL_NO_KEY==="1"?undefined:keys.PHARMACY_ASSERTION_KEY,requestCentral});
  async function complete(actor,ref,delivery){
   const status=await operate(actor,"status",{});
   if(status.status!==200||status.body.pending?.reference!==ref||!status.body.pending.checkoutUrl)return false;
   const n=sqlite.prepare("UPDATE fixture_provider SET status='success' WHERE reference=? AND product='pharmacy-pos'").run(ref);
   if(Number(n.changes)!==1)return false;
   if(delivery==="lost")return true;
   const body=JSON.stringify({event:"charge.success",data:{reference:ref}});
   const signature=createHmac("sha512",providerKey).update(body).digest("hex");
   const r=await requestCentral(new Request("https://billing.example.test/webhooks/paystack",{method:"POST",body,headers:{"x-paystack-signature":signature}}));
   return r.status===200;
  }
  return {operate,complete,close:()=>sqlite.close()};
 }catch(e){sqlite.close();throw e;}
}
