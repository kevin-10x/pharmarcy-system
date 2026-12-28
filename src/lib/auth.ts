import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { verifySession } from "@/lib/token";

export async function requireStaff() {
  if (!(await verifySession((await cookies()).get("session")?.value))) redirect("/login");
}
