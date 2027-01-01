import type { NextRequest } from "next/server";
import { callback } from "@/lib/billing-core";
import { billingDeps } from "@/lib/billing-deps";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export async function GET(req: NextRequest) {
  return callback(req, billingDeps(req));
}
