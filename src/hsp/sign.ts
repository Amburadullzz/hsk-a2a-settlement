/**
 * Request signing for the HSP Merchant API.
 *
 * Two independent things are signed, and they protect different attacks:
 *
 *  - Every request carries an HMAC-SHA256 signature over the method, path, timestamp, nonce and a
 *    digest of the body. The gateway rejects a timestamp that is too old and a nonce it has seen
 *    before, so a captured request cannot be replayed and a body cannot be edited in flight.
 *  - Merchant identity is an ES256K (secp256k1) JWT. This is what ties a request to a merchant
 *    account, and it is the same curve HSK Chain uses, so one key does both jobs.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { SigningKey, getBytes } from "ethers";

export interface MerchantCredentials {
  /** Merchant id issued by HSP. */
  merchantId: string;
  /** Shared secret for HMAC request signing. */
  apiSecret: string;
  /** secp256k1 private key used for the ES256K JWT. */
  signingKey: string;
}

export interface SignedRequest {
  headers: Record<string, string>;
}

const b64url = (input: Buffer | string): string =>
  Buffer.from(input).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/** A JWT signed with ES256K, in the compact r||s form JOSE expects (not DER). */
export function signJwt(credentials: MerchantCredentials, ttlSeconds = 60, now = Math.floor(Date.now() / 1000)): string {
  const header = b64url(JSON.stringify({ alg: "ES256K", typ: "JWT" }));
  const payload = b64url(
    JSON.stringify({ iss: credentials.merchantId, sub: credentials.merchantId, iat: now, exp: now + ttlSeconds }),
  );
  const signingInput = `${header}.${payload}`;
  const digest = createHash("sha256").update(signingInput).digest();
  const key = new SigningKey(credentials.signingKey);
  const sig = key.sign(digest);
  // JOSE wants r||s with no recovery byte; serialized is r||s||v, so drop the last byte.
  const raw = Buffer.from(getBytes(sig.serialized).slice(0, 64));
  return `${signingInput}.${b64url(raw)}`;
}

/**
 * Sign one request. The canonical string is newline-joined so no field can be shifted into
 * another: a body digest that moved into the nonce slot would change the signature.
 */
export function signRequest(
  credentials: MerchantCredentials,
  method: string,
  path: string,
  body: string,
  now = Math.floor(Date.now() / 1000),
  nonce = randomBytes(16).toString("hex"),
): SignedRequest {
  const bodyDigest = createHmac("sha256", credentials.apiSecret).update(body).digest("hex");
  const canonical = [method.toUpperCase(), path, String(now), nonce, bodyDigest].join("\n");
  const signature = createHmac("sha256", credentials.apiSecret).update(canonical).digest("hex");
  return {
    headers: {
      "content-type": "application/json",
      "x-hsp-merchant": credentials.merchantId,
      "x-hsp-timestamp": String(now),
      "x-hsp-nonce": nonce,
      "x-hsp-signature": signature,
      authorization: `Bearer ${signJwt(credentials, 60, now)}`,
    },
  };
}

/** Constant-time compare, so a wrong signature cannot be found byte by byte. */
export function signatureMatches(expected: string, received: string): boolean {
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(received, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Webhook verification: the gateway signs the raw body with the merchant's secret. */
export function verifyWebhook(apiSecret: string, rawBody: string, header: string): boolean {
  const expected = createHmac("sha256", apiSecret).update(rawBody).digest("hex");
  return signatureMatches(expected, header.trim().toLowerCase());
}
