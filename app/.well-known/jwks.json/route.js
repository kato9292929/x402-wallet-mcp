// The public key Crossmint uses to check AgentPay402's login JWT (Bring Your Own Auth, custom JWT).
import { handleJwks } from "../../../dist/remote/http.js";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  return handleJwks();
}
