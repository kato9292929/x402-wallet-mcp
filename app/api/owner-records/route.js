// The owner's own wallet payments of the last 7 days, for Seller Probe (bearer token only; no values,
// no payer address).
import { handleOwnerRecords } from "../../../dist/remote/http.js";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = handleOwnerRecords;
