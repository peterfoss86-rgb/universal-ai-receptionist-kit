import crypto from "node:crypto";

/**
 * Twilio request signature validation (X-Twilio-Signature).
 *
 * Twilio signs: the full public URL of the request, followed by every POST
 * parameter sorted alphabetically by key, with each key immediately followed
 * by its value. The result is HMAC-SHA1 keyed with the account auth token and
 * Base64-encoded.
 * https://www.twilio.com/docs/usage/security#validating-requests
 */

export type TwilioParams = Record<string, unknown>;

export function computeTwilioSignature(authToken: string, url: string, params: TwilioParams = {}): string {
  let data = url;
  for (const key of Object.keys(params).sort()) {
    const value = params[key];
    if (value === undefined || value === null) continue;
    if (Array.isArray(value)) {
      // Repeated keys: Twilio appends each distinct value once, sorted.
      const distinct = Array.from(new Set(value.map((v) => String(v)))).sort();
      for (const v of distinct) data += key + v;
    } else {
      data += key + String(value);
    }
  }
  return crypto.createHmac("sha1", authToken).update(Buffer.from(data, "utf8")).digest("base64");
}

export function isValidTwilioSignature(
  authToken: string,
  signature: string | undefined,
  url: string,
  params: TwilioParams = {}
): boolean {
  if (!signature) return false;
  const expected = Buffer.from(computeTwilioSignature(authToken, url, params));
  const provided = Buffer.from(signature);
  return expected.length === provided.length && crypto.timingSafeEqual(expected, provided);
}

/** Build the URL Twilio signed: public base URL + original path and query string. */
export function buildTwilioSignedUrl(publicBaseUrl: string, originalUrl: string): string {
  return `${publicBaseUrl.replace(/\/+$/, "")}${originalUrl}`;
}
