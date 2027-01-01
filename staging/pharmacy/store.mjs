// Local synthetic-only persistent store. No production database or real provider.
import { DatabaseSync } from "node:sqlite";
import { randomBytes, scryptSync, createHash, timingSafeEqual, randomUUID } from "node:crypto";
import { basename, dirname, isAbsolute } from "node:path";
import { existsSync, lstatSync, openSync, closeSync, chmodSync } from "node:fs";
const hash = value => createHash("sha256").update(value).digest("hex");
const token = () => randomBytes(32).toString("hex");
const validEmail = email => /^[a-z0-9._+-]+@example\.(com|org|net)$/.test(email);
function passwordHash(password, salt) { return scryptSync(password, salt, 64); }
const dummySalt = "synthetic-account-timing-placeholder";
const dummyHash = passwordHash("not-the-password", dummySalt);
export function openStore(env = process.env) {
  if (env.PHARMACY_STAGE_MODE !== "synthetic") throw Error("Explicit synthetic staging mode required");
  const path = env.PHARMACY_STAGE_DB;
  if (!path || !isAbsolute(path) || basename(path) !== "pharmacy-stage.sqlite" || !existsSync(dirname(path)))
    throw Error("Provide a dedicated absolute pharmacy-stage.sqlite path");
  const exists = existsSync(path);
  if (exists && (!lstatSync(path).isFile() || lstatSync(path).isSymbolicLink())) throw Error("Invalid stage file");
  if (!exists) closeSync(openSync(path, "wx", 0o600));
  const db = new DatabaseSync(path);
  db.exec("PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA trusted_schema=OFF;");
  if (exists) {
    let marker;
    try { marker = db.prepare("SELECT value FROM stage_meta WHERE key='purpose'").get()?.value; } catch {}
    if (marker !== "Hauzral pharmacy synthetic stage v1") { db.close(); throw Error("Not the synthetic stage database"); }
  }
  chmodSync(path, 0o600);
  db.exec(`
    CREATE TABLE IF NOT EXISTS stage_meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS tenant(id TEXT PRIMARY KEY,label TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS account(id TEXT PRIMARY KEY,tenant TEXT NOT NULL REFERENCES tenant(id),email TEXT UNIQUE NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('owner','staff')),salt TEXT NOT NULL,password_hash TEXT NOT NULL);
    CREATE UNIQUE INDEX IF NOT EXISTS one_owner ON account(tenant) WHERE role='owner';
    CREATE TABLE IF NOT EXISTS session(token_hash TEXT PRIMARY KEY,account TEXT NOT NULL REFERENCES account(id),
      csrf TEXT NOT NULL,expires INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS login_attempt(key TEXT PRIMARY KEY,attempts INTEGER NOT NULL,window_start INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS inventory(tenant TEXT NOT NULL REFERENCES tenant(id), id TEXT NOT NULL,sku TEXT NOT NULL,
      name TEXT NOT NULL,category TEXT NOT NULL,priceCents INTEGER NOT NULL CHECK(priceCents>=0),
      stock INTEGER NOT NULL CHECK(stock>=0),reorderLevel INTEGER NOT NULL CHECK(reorderLevel>=0),expiry TEXT NOT NULL,
      PRIMARY KEY(tenant,id),UNIQUE(tenant,sku));
    CREATE TABLE IF NOT EXISTS license_checkout(reference TEXT PRIMARY KEY,tenant TEXT NOT NULL REFERENCES tenant(id),
      period TEXT NOT NULL,amount INTEGER NOT NULL CHECK(amount>=100),email TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('pending','paid')),authorizationUrl TEXT,
      providerTransactionId TEXT UNIQUE,verifiedAt INTEGER,
      UNIQUE(tenant,period),CHECK((status='paid')=(providerTransactionId IS NOT NULL AND verifiedAt IS NOT NULL)));
    CREATE TABLE IF NOT EXISTS central_request(tenant TEXT PRIMARY KEY REFERENCES tenant(id), actor TEXT NOT NULL REFERENCES account(id), key TEXT NOT NULL UNIQUE, channel TEXT NOT NULL, priorReceipt TEXT, settled INTEGER NOT NULL DEFAULT 0 CHECK(settled IN (0,1)));
    CREATE TABLE IF NOT EXISTS mock_transaction(id INTEGER PRIMARY KEY AUTOINCREMENT,reference TEXT UNIQUE NOT NULL REFERENCES license_checkout(reference),
      amount INTEGER NOT NULL,email TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('pending','success')),channel TEXT);
  `);
  const meta = (key,value) => db.prepare("INSERT OR IGNORE INTO stage_meta(key,value) VALUES(?,?)").run(key,value);
  meta("purpose","Hauzral pharmacy synthetic stage v1");
  meta("mock_secret","sk_test_"+token());
  const secret = db.prepare("SELECT value FROM stage_meta WHERE key='mock_secret'").get().value;
  const transaction = fn => {
    db.exec("BEGIN IMMEDIATE");
    try { const result=fn();db.exec("COMMIT");return result; }
    catch(e){db.exec("ROLLBACK");throw e;}
  };
  const owner = tenant => db.prepare("SELECT email FROM account WHERE tenant=? AND role='owner'").get(tenant);
  function provision(tenant, role, email, password) {
    email = email.toLowerCase();
    if (!/^demo-[a-z0-9-]{1,30}$/.test(tenant) || !["owner","staff"].includes(role) || !validEmail(email) ||
        typeof password!=="string" || password.length<16 || password.length>256) throw Error("Use a demo-* tenant, example email and >=16 character synthetic password");
    transaction(()=>{
      db.prepare("INSERT OR IGNORE INTO tenant(id,label) VALUES(?,?)").run(tenant,"Pharmacy " + tenant);
      if (role==="staff"&&!owner(tenant)) throw Error("Provision the tenant owner first");
      const salt=token();
      db.prepare("INSERT INTO account VALUES(?,?,?,?,?,?)").run(randomUUID(),tenant,email,role,salt,passwordHash(password,salt).toString("hex"));
      if(role==="owner") {
        for(const [sku,name,category,price,stock,reorder] of [
          ["DRESS-001","Demo dressing pack","Sample supplies",18000,7,10],
          ["SOAP-002","Demo hygiene pack","Sample hygiene",12000,20,8]
        ]) db.prepare("INSERT INTO inventory VALUES(?,?,?,?,?,?,?,?,?)").run(tenant,randomUUID(),sku,name,category,price,stock,reorder,"2027-12-31");
      }
    });
  }
  function rate(key) {
    const now=Date.now(), row=db.prepare("SELECT * FROM login_attempt WHERE key=?").get(key);
    if(row&&now-row.window_start<300000&&row.attempts>=5) return false;
    if(!row||now-row.window_start>=300000) db.prepare("INSERT INTO login_attempt VALUES(?,1,?) ON CONFLICT(key) DO UPDATE SET attempts=1,window_start=excluded.window_start").run(key,now);
    else db.prepare("UPDATE login_attempt SET attempts=attempts+1 WHERE key=?").run(key);
    return true;
  }
  function passwordOk(account,password) {
    if(typeof password!=="string"||password.length>256) return false;
    const result=passwordHash(password,account?.salt??dummySalt);
    return !!account && timingSafeEqual(result,Buffer.from(account.password_hash,"hex")) || (timingSafeEqual(result,dummyHash)&&false);
  }
  function login(email,password) {
    email=String(email).slice(0,254).toLowerCase();
    // One loopback peer; bound both global spray and individual brute force.
    if(!rate("login-peer")||!rate(hash(email))) return null;
    const actor=db.prepare("SELECT * FROM account WHERE email=?").get(email);
    if(!passwordOk(actor,password)) return null;
    db.prepare("DELETE FROM login_attempt WHERE key IN (?,?)").run("login-peer",hash(email));
    db.prepare("DELETE FROM session WHERE expires<=?").run(Date.now());
    const raw=token(),csrf=token();
    db.prepare("INSERT INTO session VALUES(?,?,?,?)").run(hash(raw),actor.id,csrf,Date.now()+4*3600e3);
    return raw;
  }
  const authenticate=raw=>typeof raw==="string"&&/^[a-f0-9]{64}$/.test(raw)?
    db.prepare("SELECT account.id,account.tenant,account.role,account.email,session.csrf,tenant.label FROM session JOIN account ON account.id=session.account JOIN tenant ON tenant.id=account.tenant WHERE token_hash=? AND expires>?").get(hash(raw),Date.now())??null:null;
  const logout=raw=>db.prepare("DELETE FROM session WHERE token_hash=?").run(hash(raw));
  function reauthorize(actor,password) {
    if(actor?.role!=="owner"||!rate("owner:"+actor.id))return false;
    const account=db.prepare("SELECT * FROM account WHERE id=? AND tenant=? AND role='owner'").get(actor.id,actor.tenant);
    if(!passwordOk(account,password))return false;
    db.prepare("DELETE FROM login_attempt WHERE key=?").run("owner:"+actor.id);
    return true;
  }
  const inventory=(tenant,q="")=>db.prepare("SELECT * FROM inventory WHERE tenant=? AND (instr(lower(name),lower(?))>0 OR instr(lower(sku),lower(?))>0 OR ?='') ORDER BY name").all(tenant,q,q,q);
  const restock=(tenant,id,qty)=>Number(db.prepare("UPDATE inventory SET stock=stock+? WHERE tenant=? AND id=? AND stock<=1000000-?").run(qty,tenant,id,qty).changes)===1;
  const remove=(tenant,id)=>Number(db.prepare("DELETE FROM inventory WHERE tenant=? AND id=?").run(tenant,id).changes)===1;
  const add=(tenant,row)=>db.prepare("INSERT INTO inventory VALUES(?,?,?,?,?,?,?,?,?)").run(tenant,randomUUID(),row.sku,row.name,row.category,row.priceCents,row.stock,row.reorderLevel,row.expiry);
  const findReference=reference=>db.prepare("SELECT * FROM license_checkout WHERE reference=?").get(reference);
  const receipts=tenant=>db.prepare("SELECT * FROM license_checkout WHERE tenant=? ORDER BY period DESC").all(tenant);
  const ledger=()=>({
    async reserve(row){return transaction(()=>{
      const result=db.prepare("INSERT INTO license_checkout(reference,tenant,period,amount,email,status) VALUES(?,?,?,?,?,'pending') ON CONFLICT(tenant,period) DO NOTHING").run(row.reference,row.tenant,row.period,row.amount,row.email);
      return {row:db.prepare("SELECT * FROM license_checkout WHERE tenant=? AND period=?").get(row.tenant,row.period),inserted:Number(result.changes)===1};
    });},
    async find(tenant,ref){return db.prepare("SELECT * FROM license_checkout WHERE tenant=? AND reference=?").get(tenant,ref)??null;},
    async recordUrl(tenant,ref,url){if(Number(db.prepare("UPDATE license_checkout SET authorizationUrl=? WHERE tenant=? AND reference=? AND status='pending'").run(url,tenant,ref).changes)!==1)throw Error("Unavailable");},
    async markPaid(tenant,ref,providerId){return transaction(()=>{
      const n=db.prepare("UPDATE license_checkout SET status='paid',providerTransactionId=?,verifiedAt=? WHERE tenant=? AND reference=? AND status='pending'").run(providerId,Date.now(),tenant,ref);
      if(Number(n.changes)===1)return true;
      const row=db.prepare("SELECT * FROM license_checkout WHERE tenant=? AND reference=?").get(tenant,ref);
      if(row?.status!=="paid"||row.providerTransactionId!==providerId)throw Error("Conflict");
      return false;
    });}
  });
  async function mockFetch(url,options) {
    if(options.headers?.Authorization!=="Bearer "+secret)throw Error("Synthetic key mismatch");
    if(url==="https://api.paystack.co/transaction/initialize"&&options.method==="POST"){
      const p=JSON.parse(options.body),row=findReference(p.reference);
      if(!row||p.currency!=="KES"||String(row.amount)!==p.amount||p.email!==row.email||
        !Array.isArray(p.channels)||p.channels.some(c=>!["card","mobile_money"].includes(c))||p.plan)throw Error("Malformed mock checkout");
      db.prepare("INSERT INTO mock_transaction(reference,amount,email,status) VALUES(?,?,?,'pending') ON CONFLICT(reference) DO NOTHING").run(row.reference,row.amount,row.email);
      return Response.json({status:true,data:{reference:row.reference,authorization_url:"https://checkout.paystack.com/mock/"+row.reference}});
    }
    const m=/^https:\/\/api\.paystack\.co\/transaction\/verify\/(pharmacy-test-[a-f0-9-]{36})$/.exec(url);
    if(m){
      const row=db.prepare("SELECT * FROM mock_transaction WHERE reference=?").get(m[1]);
      if(!row)return Response.json({status:false},{status:404});
      return Response.json({status:true,data:{id:row.id,reference:row.reference,domain:"test",currency:"KES",amount:row.amount,status:row.status,customer:{email:row.email}}});
    }
    throw Error("External provider calls forbidden");
  }
  function complete(tenant,ref,channel) {
    if(!["card","mobile_money"].includes(channel))return false;
    return Number(db.prepare("UPDATE mock_transaction SET status='success', channel=coalesce(channel,?) WHERE reference=? AND EXISTS(SELECT 1 FROM license_checkout WHERE reference=? AND tenant=?)").run(channel,ref,ref,tenant).changes)===1;
  }
  // Reuse a persisted logical key if the response was lost; retire only after a
  // newly verified central receipt, never after a timeout or a browser claim.
  function centralKey(actor,channel,view) {
    return transaction(()=>{
      let row=db.prepare("SELECT * FROM central_request WHERE tenant=?").get(actor.tenant);
      if(row&&!row.settled&&view.receipt&&view.receipt.reference!==row.priorReceipt){
        db.prepare("UPDATE central_request SET settled=1 WHERE tenant=?").run(actor.tenant);row={...row,settled:1};
      }
      if(row&&!row.settled){
        if(row.actor!==actor.id||row.channel!==channel)throw Error("Existing central request needs verification");
        return row.key;
      }
      const key=randomUUID();
      db.prepare("INSERT INTO central_request(tenant,actor,key,channel,priorReceipt,settled) VALUES(?,?,?,?,?,0) ON CONFLICT(tenant) DO UPDATE SET actor=excluded.actor,key=excluded.key,channel=excluded.channel,priorReceipt=excluded.priorReceipt,settled=0").run(actor.tenant,actor.id,key,channel,view.receipt?.reference??null);
      return key;
    });
  }
  return {centralKey,db,secret,provision,owner,login,authenticate,logout,reauthorize,inventory,restock,remove,add,findReference,receipts,ledger,mockFetch,complete};
}
