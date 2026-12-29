import { timingSafeEqualString, toArrayBuffer, toBase64 } from "./auth.js";

const textEncoder = new TextEncoder();

/**
 * Compute the X-Twilio-Signature header value per the Twilio webhook security spec:
 * concatenate the full URL with alphabetically sorted POST form key/value pairs,
 * sign with HMAC-SHA1 using the Twilio Auth Token, and Base64-encode the digest.
 */
export async function computeTwilioSignature(
  authToken: string,
  url: string,
  formParams: Record<string, string>
): Promise<string> {
  const sortedKeys = Object.keys(formParams).sort();
  let data = url;
  for (const key of sortedKeys) {
    data += key + (formParams[key] ?? "");
  }

  const key = await crypto.subtle.importKey(
    "raw",
    toArrayBuffer(textEncoder.encode(authToken)),
    { name: "HMAC", hash: "SHA-1" },
    false,
    ["sign"]
  );
  const signature = await crypto.subtle.sign("HMAC", key, toArrayBuffer(textEncoder.encode(data)));
  return toBase64(new Uint8Array(signature));
}

/**
 * Verify an incoming X-Twilio-Signature header in constant time.
 */
export async function verifyTwilioSignature(
  authToken: string,
  signatureHeader: string | null,
  url: string,
  formParams: Record<string, string>
): Promise<boolean> {
  if (!authToken || !signatureHeader) {
    return false;
  }
  const trimmedSig = signatureHeader.trim();
  if (!trimmedSig) {
    return false;
  }
  const expected = await computeTwilioSignature(authToken, url, formParams);
  return timingSafeEqualString(expected, trimmedSig);
}
