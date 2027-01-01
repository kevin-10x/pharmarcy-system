import { billingConfig } from "@/lib/billing-core";
import { billingLedger } from "@/lib/billing-ledger";
import { requireStaff } from "@/lib/auth";
export const dynamic = "force-dynamic";

export default async function BillingPage({searchParams}: {searchParams: Promise<{reference?: string}>}) {
  await requireStaff();
  const cfg = billingConfig();
  const {reference} = await searchParams;
  let receipt = null;
  let unavailable = false;
  if (cfg && typeof reference === "string" && /^pharmacy-test-[a-f0-9-]{36}$/.test(reference)) {
    try { receipt = await billingLedger(cfg.databaseUrl).find(cfg.tenant, reference); } catch { unavailable = true; }
  }
  return (
    <section className="space-y-4 max-w-xl py-8">
      <h1 className="text-2xl font-bold">Software license billing</h1>
      <p className="font-semibold">SANDBOX · NO REAL PAYMENTS</p>
      <p>This test is for a pharmacy's Hauzral software license only. It is not a prescription, retail sale, or medical payment. No automatic renewal and no real access changes.</p>
      {!cfg ? <p>Test billing is disabled until a dedicated test database and Paystack test configuration are provisioned.</p> :
        <form action="/api/billing/initialize" method="POST" className="space-y-3">
          <p>Illustrative test monthly license: KES {(cfg.amount/100).toFixed(2)}. A verified test receipt is recorded separately from pharmacy inventory and sales.</p>
          <label className="block">Billing owner password
            <input type="password" name="ownerPassword" required autoComplete="current-password" className="block border rounded px-3 py-2 w-full" />
          </label>
          <button type="submit" className="btn">Open Paystack test checkout</button>
        </form>}
      {receipt && <p role="status">Test receipt for {receipt.period}: {receipt.status === "paid" ? "verified" : "pending verification"} (KES {(receipt.amount/100).toFixed(2)}). No real access granted.</p>}
      {unavailable && <p>Test receipt status unavailable.</p>}
      <p>Returning from checkout is not evidence of payment. The server reconciles the saved reference with Paystack.</p>
    </section>
  );
}
