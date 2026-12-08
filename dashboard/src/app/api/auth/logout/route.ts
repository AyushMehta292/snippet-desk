import { bearerToken, clearSessionCookie, deleteToken, guardOrigin } from "@/lib/auth";
import { cookies } from "next/headers";
import { withJsonErrors } from "@/lib/api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const POST = withJsonErrors(async (request: Request) => {
  const blocked = guardOrigin(request);
  if (blocked) return blocked;
  const token = bearerToken(request);
  if (token) {
    await deleteToken(token);
    return Response.json({ ok: true });
  }
  const jar = await cookies();
  await deleteToken(jar.get("session")?.value);
  await clearSessionCookie();
  return Response.json({ ok: true });
});
