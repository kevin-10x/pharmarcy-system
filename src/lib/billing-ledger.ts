import { PrismaClient } from "@prisma/client";
import type { Checkout, Ledger } from "./billing-core";

const globalBilling = globalThis as unknown as { pharmacyTestBilling?: {url: string; client: PrismaClient} };
export function billingLedger(url: string): Ledger {
  if (!globalBilling.pharmacyTestBilling || globalBilling.pharmacyTestBilling.url !== url) {
    globalBilling.pharmacyTestBilling = {url, client:new PrismaClient({datasourceUrl:url})};
  }
  const db = globalBilling.pharmacyTestBilling.client;
  return {
    async reserve(row) {
      const inserted = await db.$queryRaw<Checkout[]>`
        INSERT INTO pharmacy_license_checkout (reference,tenant,period,amount,email,status)
        VALUES (${row.reference},${row.tenant},${row.period},${row.amount},${row.email},'pending')
        ON CONFLICT (tenant,period) DO NOTHING
        RETURNING reference,tenant,period,amount,email,status,authorization_url AS "authorizationUrl"`;
      if (inserted[0]) return {row:inserted[0], inserted:true};
      const rows = await db.$queryRaw<Checkout[]>`
        SELECT reference,tenant,period,amount,email,status,authorization_url AS "authorizationUrl"
        FROM pharmacy_license_checkout WHERE tenant=${row.tenant} AND period=${row.period}`;
      if (!rows[0]) throw new Error("Invoice unavailable");
      return {row:rows[0], inserted:false};
    },
    async find(tenant, reference) {
      const rows = await db.$queryRaw<Checkout[]>`
        SELECT reference,tenant,period,amount,email,status,authorization_url AS "authorizationUrl"
        FROM pharmacy_license_checkout WHERE tenant=${tenant} AND reference=${reference}`;
      return rows[0] ?? null;
    },
    async recordUrl(tenant,reference,url) {
      const n = await db.$executeRaw`
        UPDATE pharmacy_license_checkout SET authorization_url=${url}
        WHERE tenant=${tenant} AND reference=${reference} AND status='pending'`;
      if (n !== 1) throw new Error("Invoice unavailable");
    },
    async markPaid(tenant,reference,transactionId) {
      // Atomic status transition and unique provider transaction ID prevent double fulfillment.
      const n = await db.$executeRaw`
        UPDATE pharmacy_license_checkout SET status='paid', verified_at=now(), provider_transaction_id=${transactionId}
        WHERE tenant=${tenant} AND reference=${reference} AND status='pending'`;
      if (n === 1) return true;
      const rows = await db.$queryRaw<{status:string; provider_transaction_id:string}[]>`
        SELECT status,provider_transaction_id FROM pharmacy_license_checkout
        WHERE tenant=${tenant} AND reference=${reference}`;
      if (rows[0]?.status !== "paid" || rows[0].provider_transaction_id !== transactionId)
        throw new Error("Invoice verification conflict");
      return false;
    },
  };
}
