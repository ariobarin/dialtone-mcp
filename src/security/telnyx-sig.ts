import { fromBase64, toArrayBuffer } from "./auth.js";

const textEncoder = new TextEncoder();
const REPLAY_TOLERANCE_SEC = 300;
const ED25519_PUBLIC_KEY_BYTES = 32;
const ED25519_SIGNATURE_BYTES = 64;

/**
 * Verify a Telnyx Ed25519 webhook signature with 300-second replay protection.
 * Gracefully returns false on malformed keys, signatures, timestamps, or payloads.
 */
export async function verifyTelnyxSignature(
  publicKeyBase64: string,
  signatureBase64: string | null,
  timestampHeader: string | null,
  rawBody: string,
  nowSec: number = Math.floor(Date.now() / 1000)
): Promise<boolean> {
  if (!publicKeyBase64 || !signatureBase64 || !timestampHeader) {
    return false;
  }

  const trimmedTimestamp = timestampHeader.trim();
  if (!/^\d+$/.test(trimmedTimestamp)) {
    return false;
  }

  const timestampSec = Number.parseInt(trimmedTimestamp, 10);
  if (!Number.isSafeInteger(timestampSec)) {
    return false;
  }

  if (Math.abs(Math.floor(nowSec) - timestampSec) > REPLAY_TOLERANCE_SEC) {
    return false;
  }

  try {
    const pubKeyBytes = fromBase64(publicKeyBase64.trim());
    const sigBytes = fromBase64(signatureBase64.trim());

    if (
      pubKeyBytes.byteLength !== ED25519_PUBLIC_KEY_BYTES ||
      sigBytes.byteLength !== ED25519_SIGNATURE_BYTES
    ) {
      return false;
    }

    const cryptoKey = await crypto.subtle.importKey(
      "raw",
      toArrayBuffer(pubKeyBytes),
      { name: "Ed25519" },
      false,
      ["verify"]
    );

    const payloadBytes = textEncoder.encode(`${trimmedTimestamp}|${rawBody}`);
    return await crypto.subtle.verify(
      "Ed25519",
      cryptoKey,
      toArrayBuffer(sigBytes),
      toArrayBuffer(payloadBytes)
    );
  } catch {
    return false;
  }
}
