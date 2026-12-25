// Called by the wallet page: passkey-challenge | passkey-login
import { handleWalletAction } from "../../../../dist/remote/http.js";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req, { params }) {
  const { action } = await params;
  return handleWalletAction(req, action);
}
