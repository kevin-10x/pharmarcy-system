import { createHmac, timingSafeEqual, createHash, randomUUID } from "node:crypto";

export type BillingConfig = {
  secret: string; signingSecret?: string; tenant: string; email: string;
  amount: number; origin: string; databaseUrl: string; ownerPassword: string;
};
export type Checkout = {
  reference: string; tenant: string; period: string; amount: number; email: string;
  status: string; authorizationUrl: string | null;
};
export interface Ledger {
  reserve(row: Checkout): Promise<{row: Checkout; inserted: boolean}>;
  find(tenant: string, reference: string): Promise<Checkout | null>;
  recordUrl(tenant: string, reference: string, url: string): Promise<void>;
  markPaid(tenant: string, reference: string, transactionId: string): Promise<boolean>;
}
export type BillingDeps = {
  cfg: BillingConfig | null;
  staff: (req: Request) => Promise<boolean>;
  ledger: () => Ledger;
  fetcher?: typeof fetch;
  ownerPasswordValid?: (password: string) => Promise<boolean>;
  checkoutChannels?: ('card' | 'mobile_money')[];
  now?: () => Date;
};

export function billingConfig(env: NodeJS.ProcessEnv = process.env): BillingConfig | null {
  if (env.BILLING_MODE !== "test") return null;
  const { PAYSTACK_TEST_SECRET_KEY: secret, PAYSTACK_TEST_WEBHOOK_SECRET: signingSecret,
    BILLING_TEST_TENANT_ID: tenant, BILLING_TEST_EMAIL: email, BILLING_TEST_ORIGIN: origin,
    BILLING_TEST_DATABASE_URL: databaseUrl, BILLING_TEST_OWNER_PASSWORD: ownerPassword } = env;
  const amount = Number(env.BILLING_TEST_MONTHLY_MINOR);
  if (!secret || !/^sk_test_[A-Za-z0-9]{12,}$/.test(secret) ||
      (signingSecret && !/^whsec_[A-Za-z0-9_-]{12,}$/.test(signingSecret)) ||
      !tenant || !/^[A-Za-z0-9-]{1,48}$/.test(tenant) ||
      !email || !/^[A-Za-z0-9._+-]+@example\.(?:com|org|net)$/.test(email) ||
      !/^[0-9]+$/.test(env.BILLING_TEST_MONTHLY_MINOR ?? "") ||
      !Number.isInteger(amount) || amount < 100 || amount > 2_147_483_647 ||
      !origin || !databaseUrl || !ownerPassword || ownerPassword.length < 32 ||
      !env.ADMIN_PASSWORD || !env.AUTH_SECRET || env.AUTH_SECRET.length < 32 || ownerPassword === env.ADMIN_PASSWORD ||
      !env.DATABASE_URL || !env.DIRECT_URL) return null;
  try {
    const site = new URL(origin);
    if (site.origin !== origin || (site.protocol !== "https:" &&
        !(site.protocol === "http:" && ["localhost", "127.0.0.1"].includes(site.hostname)))) return null;
    const database = new URL(databaseUrl);
    if (!["postgresql:", "postgres:"].includes(database.protocol) ||
        !database.pathname.endsWith("_billing_test")) return null;
    const identity = (url: string) => {
      const db = new URL(url);
      return db.hostname.toLowerCase() + ":" + (db.port || "5432") + db.pathname;
    };
    if ([env.DATABASE_URL, env.DIRECT_URL].some(url => identity(url) === identity(databaseUrl))) return null;
  } catch { return null; }
  return { secret, signingSecret, tenant, email, amount, origin, databaseUrl, ownerPassword };
}

function equals(a: string, b: string) {
  return timingSafeEqual(createHash("sha256").update(a).digest(), createHash("sha256").update(b).digest());
}
function hexEquals(expected: string, actual: string) {
  return /^[a-f0-9]{128}$/.test(actual) &&
    timingSafeEqual(Buffer.from(expected, "hex"), Buffer.from(actual, "hex"));
}

export function validSignature(body: Buffer, headers: Headers, cfg: BillingConfig, now: Date) {
  const modern = headers.get("paystack-signature");
  if (cfg.signingSecret || modern) {
    if (!cfg.signingSecret || !modern) return false;
    const fields = modern.split(",").map(s => s.trim());
    const stamps = fields.filter(s => s.startsWith("t="));
    if (stamps.length !== 1 || !/^t=\d{1,12}$/.test(stamps[0])) return false;
    const stamp = stamps[0].slice(2);
    if (Math.abs(Math.floor(now.getTime()/1000) - Number(stamp)) > 300) return false;
    const expected = createHmac("sha512", cfg.signingSecret).update(stamp + ".").update(body).digest("hex");
    return fields.some(part => {
      const m = /^v1=whk_[A-Za-z0-9_-]+:([a-f0-9]{128})$/.exec(part);
      return !!m && hexEquals(expected, m[1]);
    });
  }
  const signature = headers.get("x-paystack-signature") ?? "";
  return hexEquals(createHmac("sha512", cfg.secret).update(body).digest("hex"), signature);
}

async function rawBody(req: Request, limit: number) {
  if (!req.body) return Buffer.alloc(0);
  const reader = req.body.getReader();
  let length = 0; const chunks: Uint8Array[] = [];
  try {
    while (true) {
      const {done, value} = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > limit) { await reader.cancel(); throw new Error("Oversized request"); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  return Buffer.concat(chunks);
}
const referencePattern = /^pharmacy-test-[a-f0-9-]{36}$/;
function json(status: number, result: object) {
  return Response.json(result, {status, headers: {"Cache-Control": "no-store"}});
}
function redirectTo(destination: string) {
  return new Response(null, { status: 303, headers: { Location: destination, "Cache-Control": "no-store" } });
}
function safeCheckoutUrl(raw: unknown): raw is string {
  if (typeof raw !== "string") return false;
  try {
    const url = new URL(raw);
    return url.origin === "https://checkout.paystack.com" && !url.username && !url.password;
  } catch { return false; }
}
async function provider(deps: BillingDeps, path: string, init?: RequestInit) {
  const result = await (deps.fetcher ?? fetch)("https://api.paystack.co" + path, {
    ...init, headers: {"Authorization": "Bearer " + deps.cfg!.secret, "Content-Type": "application/json"},
    cache: "no-store", redirect: "error", signal: AbortSignal.timeout(8000),
  });
  if (!result.ok) throw new Error("Provider unavailable");
  const data = await result.json();
  if (data.status !== true || !data.data || typeof data.data !== "object") throw new Error("Provider unavailable");
  return data.data;
}

export async function initialize(req: Request, deps: BillingDeps): Promise<Response> {
  const cfg = deps.cfg;
  if (!cfg) return json(503, {error: "Test billing disabled"});
  if (!(await deps.staff(req))) return json(401, {error: "Sign-in required"});
  if (req.headers.get("origin") !== cfg.origin) return json(403, {error:"Invalid origin"});
  try {
    const body = new URLSearchParams((await rawBody(req, 4096)).toString("utf8"));
    if (body.getAll("ownerPassword").length !== 1 || !(deps.ownerPasswordValid ? await deps.ownerPasswordValid(body.get("ownerPassword")!) : equals(body.get("ownerPassword")!, cfg.ownerPassword)))
      return json(403, {error:"Billing owner authorization required"});
    // Prices, owner email and tenant come exclusively from server configuration.
    const parts = new Intl.DateTimeFormat("en-CA", {timeZone:"Africa/Nairobi",year:"numeric",month:"2-digit"}).formatToParts(deps.now?.() ?? new Date());
    const period = parts.find(p=>p.type==="year")!.value + "-" + parts.find(p=>p.type==="month")!.value;
    const ledger = deps.ledger();
    const pending: Checkout = { reference: "pharmacy-test-" + randomUUID(), tenant: cfg.tenant,
      period, amount: cfg.amount, email: cfg.email, status: "pending", authorizationUrl: null };
    const {row, inserted} = await ledger.reserve(pending);
    if (row.status === "paid") return redirectTo(cfg.origin + "/billing?reference=" + encodeURIComponent(row.reference));
    if (row.amount !== pending.amount || row.email !== pending.email)
      return json(409, {error:"Existing test invoice needs review"});
    if (!inserted) {
      if (safeCheckoutUrl(row.authorizationUrl)) return redirectTo(row.authorizationUrl);
      return json(409, {error:"Existing test checkout is pending review; do not retry payment"});
    }
    const data = await provider(deps, "/transaction/initialize", {
      method:"POST",
      body:JSON.stringify({
        reference:row.reference, amount:String(row.amount), currency:"KES", email:row.email,
        callback_url: cfg.origin + "/api/billing/callback",
        channels:deps.checkoutChannels ?? ["card"], // local simulator can model mobile money; no mandates
        metadata: { purpose:"pharmacy-software-license-test", period:row.period },
      }),
    });
    if (data.reference !== row.reference || !safeCheckoutUrl(data.authorization_url))
      throw new Error("Invalid checkout response");
    await ledger.recordUrl(cfg.tenant, row.reference, data.authorization_url);
    return redirectTo(data.authorization_url);
  } catch {
    return json(503, {error:"Test checkout unavailable; existing reference must be reconciled before retrying"});
  }
}
async function confirm(reference: string, deps: BillingDeps): Promise<"unknown"|"pending"|"paid"|"mismatch"> {
  const cfg = deps.cfg!;
  const ledger = deps.ledger();
  const row = await ledger.find(cfg.tenant, reference);
  if (!row) return "unknown";
  if (row.status === "paid") return "paid";
  const data = await provider(deps, "/transaction/verify/" + encodeURIComponent(reference));
  // An HTTP 200 or top-level status is not proof of payment.
  if (data.domain !== "test" || data.reference !== row.reference ||
      data.amount !== row.amount || data.currency !== "KES" ||
      data.customer?.email?.toLowerCase() !== row.email.toLowerCase()) return "mismatch";
  if (data.status !== "success") return "pending";
  if (!Number.isSafeInteger(data.id) || data.id <= 0) return "mismatch";
  await ledger.markPaid(cfg.tenant, reference, String(data.id));
  return "paid";
}
export async function callback(req: Request, deps: BillingDeps): Promise<Response> {
  if (!deps.cfg) return json(503,{error:"Test billing disabled"});
  if (!(await deps.staff(req))) return json(401,{error:"Sign-in required"});
  const url = new URL(req.url);
  const refs = url.searchParams.getAll("reference");
  if (refs.length !== 1 || !referencePattern.test(refs[0])) return json(400,{error:"Invalid reference"});
  try {
    const state = await confirm(refs[0], deps);
    if (state === "unknown") return json(404,{error:"Unknown test reference"});
    if (state === "mismatch") return json(409,{error:"Verification mismatch"});
    return redirectTo(deps.cfg.origin + "/billing?reference=" + encodeURIComponent(refs[0]));
  } catch { return json(503,{error:"Verification unavailable"}); }
}
export async function webhook(req: Request, deps: BillingDeps): Promise<Response> {
  if (!deps.cfg) return json(503,{error:"Test billing disabled"});
  let body: Buffer;
  try { body = await rawBody(req, 128*1024); } catch { return json(413,{error:"Request too large"}); }
  if (!validSignature(body, req.headers, deps.cfg, deps.now?.() ?? new Date())) return json(401,{error:"Invalid signature"});
  let event;
  try { event = JSON.parse(body.toString("utf8")); } catch { return json(400,{error:"Invalid event"}); }
  if (event?.event !== "charge.success") return json(200,{received:true});
  const reference = event?.data?.reference;
  if (event?.data?.domain !== "test" || typeof reference !== "string" || !referencePattern.test(reference))
    return json(200,{received:true});
  try {
    const state = await confirm(reference, deps);
    if (state === "mismatch") return json(409,{error:"Verification mismatch"});
    if (state === "pending") return json(503,{error:"Verification pending"});
    return json(200,{received:true});
  } catch { return json(503,{error:"Verification unavailable"}); }
}
