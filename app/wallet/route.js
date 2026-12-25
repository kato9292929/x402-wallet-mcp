// The user's Crossmint wallet: /wallet
import { handleWalletPage } from "../../dist/remote/http.js";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  return handleWalletPage();
}
