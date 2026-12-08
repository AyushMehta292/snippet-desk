import { getUserFromRequest } from "@/lib/auth";
import { withJsonErrors } from "@/lib/api";
import { listDevices } from "@/lib/devices";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = withJsonErrors(async (request: Request) => {
  const user = await getUserFromRequest(request);
  if (!user) return Response.json({ error: "Sign in required." }, { status: 401 });
  return Response.json({ devices: await listDevices(user.id), now: Date.now() });
});
