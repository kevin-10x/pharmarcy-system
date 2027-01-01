import type { NextRequest } from "next/server";
import { webhook } from "@/lib/billing-core";
import { billingDeps } from "@/lib/billing-deps";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export async function POST(req: NextRequest) {
  return webhook(req, billingDeps(req));
}
