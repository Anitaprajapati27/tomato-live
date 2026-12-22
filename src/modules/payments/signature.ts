import { createHmac, timingSafeEqual } from "node:crypto";

export type SigResult = { ok: true } | { ok: false; reason: string };

export function verifySignature(
  raw: Buffer,
  header: string | undefined,
  secret: string,
  toleranceSeconds: number,
  nowSeconds = Math.floor(Date.now() / 1000)
): SigResult {
  if (!header) return { ok: false, reason: "missing X-Signature header" };

  let t: string | undefined;
  const candidates: string[] = [];
  for (const part of header.split(",")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (k === "t") t = v;
    else if (k === "v1") candidates.push(v);
  }
  if (!t || !/^\d{1,12}$/.test(t)) return { ok: false, reason: "malformed timestamp" };
  if (candidates.length === 0) return { ok: false, reason: "missing v1 signature" };

  const expected = createHmac("sha256", secret)
    .update(Buffer.concat([Buffer.from(`${t}.`, "utf8"), raw]))
    .digest();

  const match = candidates.some((c) => {
    if (!/^[0-9a-fA-F]{64}$/.test(c)) return false;
    return timingSafeEqual(expected, Buffer.from(c, "hex"));
  });
  if (!match) return { ok: false, reason: "signature mismatch" };

  // Check the timestamp only after the signature is proven authentic
  if (Math.abs(nowSeconds - Number(t)) > toleranceSeconds) {
    return { ok: false, reason: "timestamp outside tolerance" };
  }
  return { ok: true };
}