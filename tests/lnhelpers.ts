import { secp256k1 } from "@noble/curves/secp256k1";
import { bech32 } from "@scure/base";
import { createHash } from "node:crypto";

const T0 = 1700000000;
const HASH_A = "0d6623f775e025501fa7f0a30b54da25aad62b6ccfe35c85da38016711e6c018";

export /** Signs a BOLT11 invoice with `priv` (test-only), for cases the specification's vector does not cover. */
function makeInvoice(o: { priv?: bigint; hrp?: string; timestamp?: number; expiry?: number; descriptionHash?: string; paymentHash?: string }) {
  const toWords = (bytes: Uint8Array) => bech32.toWords(bytes);
  const intWords = (n: number, len: number) => {
    const w: number[] = [];
    for (let i = 0; i < len; i++) w.unshift(Math.floor(n / 32 ** i) % 32);
    return w;
  };
  const tag = (type: number, data: number[]) => [type, Math.floor(data.length / 32), data.length % 32, ...data];
  const ph = o.paymentHash ?? "a".repeat(64);
  const words = [
    ...intWords(o.timestamp ?? T0, 7),
    ...tag(1, toWords(Buffer.from(ph, "hex"))),
    ...tag(23, toWords(Buffer.from(o.descriptionHash ?? HASH_A, "hex"))),
    ...tag(6, intWords(o.expiry ?? 300, 2)),
  ];
  const hrp = o.hrp ?? "lnbc250n";
  const pad = (ws: number[]) => {
    let acc = 0, bits = 0;
    const out: number[] = [];
    for (const w of ws) { acc = (acc << 5) | w; bits += 5; while (bits >= 8) { bits -= 8; out.push((acc >> bits) & 0xff); } acc &= (1 << bits) - 1; }
    if (bits) out.push((acc << (8 - bits)) & 0xff);
    return Uint8Array.from(out);
  };
  const msg = createHash("sha256").update(Buffer.concat([Buffer.from(hrp), pad(words)])).digest();
  const sig = secp256k1.sign(msg, (o.priv ?? 1n).toString(16).padStart(64, "0"));
  const sigBytes = Uint8Array.from([...sig.toCompactRawBytes(), sig.recovery!]);
  return bech32.encode(hrp, [...words, ...toWords(sigBytes)], false);
}

