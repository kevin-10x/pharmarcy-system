import { NextRequest, NextResponse } from "next/server";
import { verifySession } from "@/lib/token";

export async function middleware(req: NextRequest) {
  if ((req.nextUrl.pathname === "/login" || req.nextUrl.pathname === "/login/")) return NextResponse.next();
  const ok = await verifySession(req.cookies.get("session")?.value);
  return ok ? NextResponse.next() : NextResponse.redirect(new URL("/login", req.url));
}

export const config = { matcher: ["/((?!_next|favicon.ico).*)"] };
