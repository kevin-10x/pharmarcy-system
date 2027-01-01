import type { NextRequest } from "next/server";
import { billingConfig, type BillingDeps } from "./billing-core";
import { billingLedger } from "./billing-ledger";
import { verifySession } from "./token";
export function billingDeps(req: NextRequest): BillingDeps {
  const cfg = billingConfig();
  return {cfg, staff: () => verifySession(req.cookies.get("session")?.value),
    ledger: () => {
      if (!cfg) throw new Error("Test billing disabled");
      return billingLedger(cfg.databaseUrl);
    }};
}
