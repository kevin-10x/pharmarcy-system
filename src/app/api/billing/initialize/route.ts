import type { NextRequest } from "next/server";
import { initialize } from "@/lib/billing-core";
import { billingDeps } from "@/lib/billing-deps";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export async function POST(req: NextRequest) {
  return initialize(req, billingDeps(req));
}
