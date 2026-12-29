const textEncoder = new TextEncoder();
const CHUNK_SIZE = 0x8000;
const STREAM_TOKEN_TTL_SEC = 4 * 60 * 60;
const STREAM_TOKEN_MAX_FUTURE_SKEW_SEC = 60;

export type StreamTokenRole = "agent" | "monitor";

export type BearerAuthResult =
  | { ok: true }
  | { ok: false; status: number; error: string };

export interface StreamTokenVerification {
  valid: boolean;
  role?: StreamTokenRole;
}

/**
 * Copy a Uint8Array view into a standalone ArrayBuffer for Web Crypto API calls.
 */
export function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(copy).set(bytes);
  return copy;
}

/**
 * Chunked Web Standard Base64 encoder that avoids call stack overflow on large payloads.
 */
export function toBase64(bytes: Uint8Array): string {
  if (bytes.length === 0) return "";
  const chunks: string[] = [];
  for (let i = 0; i < bytes.length; i += CHUNK_SIZE) {
    const end = Math.min(i + CHUNK_SIZE, bytes.length);
    let chunk = "";
    for (let j = i; j < end; j++) {
      chunk += String.fromCharCode(bytes[j] ?? 0);
    }
    chunks.push(chunk);
  }
  return btoa(chunks.join(""));
}

/**
 * Web Standard Base64 decoder.
 */
export function fromBase64(b64: string): Uint8Array {
  const cleaned = b64.replace(/\s+/g, "");
  if (cleaned.length === 0) return new Uint8Array(0);
  const binary = atob(cleaned);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

/**
 * Web Standard Base64url encoder (RFC 4648 section 5, without padding).
 */
export function toBase64Url(bytes: Uint8Array): string {
  return toBase64(bytes)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

/**
 * Web Standard Base64url decoder.
 */
export function fromBase64Url(b64url: string): Uint8Array {
  const cleaned = b64url.replace(/\s+/g, "").replace(/-/g, "+").replace(/_/g, "/");
  if (cleaned.length === 0) return new Uint8Array(0);
  const remainder = cleaned.length % 4;
  if (remainder === 1) {
    throw new Error("Invalid base64url string length.");
  }
  const padded = remainder === 0 ? cleaned : cleaned + "=".repeat(4 - remainder);
  return fromBase64(padded);
}

/**
 * Constant-time byte array comparison.
 */
export function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  const len = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < len; i++) {
    const byteA = i < a.length ? (a[i] ?? 0) : 0;
    const byteB = i < b.length ? (b[i] ?? 0) : 0;
    diff |= byteA ^ byteB;
  }
  return diff === 0;
}

/**
 * Constant-time UTF-8 string comparison.
 */
export function timingSafeEqualString(a: string, b: string): boolean {
  return timingSafeEqual(textEncoder.encode(a), textEncoder.encode(b));
}

/**
 * Verify MCP HTTP bearer authentication.
 * Explicitly rejects query string tokens per the MCP specification.
 */
export function verifyBearerAuth(request: Request, expectedToken: string): BearerAuthResult {
  const url = new URL(request.url);
  if (url.searchParams.has("token") || url.searchParams.has("access_token")) {
    return {
      ok: false,
      status: 400,
      error:
        "Query string tokens (?token= or ?access_token=) are forbidden per the MCP specification. Pass the token in the Authorization: Bearer header.",
    };
  }

  if (!expectedToken) {
    return {
      ok: false,
      status: 401,
      error: "Server authentication token is not configured.",
    };
  }

  const authHeader = request.headers.get("authorization");
  if (!authHeader) {
    return {
      ok: false,
      status: 401,
      error: "Missing Authorization header. Expected Authorization: Bearer <token>.",
    };
  }

  const match = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
  if (!match || !match[1]) {
    return {
      ok: false,
      status: 401,
      error: "Invalid Authorization header format. Expected Authorization: Bearer <token>.",
    };
  }

  if (!timingSafeEqualString(match[1], expectedToken)) {
    return {
      ok: false,
      status: 401,
      error: "Invalid bearer token.",
    };
  }

  return { ok: true };
}

async function computeHmacSha256(secret: string, message: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    "raw",
    toArrayBuffer(textEncoder.encode(secret)),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, toArrayBuffer(textEncoder.encode(message)));
  return new Uint8Array(sig);
}

/**
 * Sign a media stream WebSocket authentication token bound to callId, role, and issue time.
 */
export async function signStreamToken(
  callId: string,
  secret: string,
  role: StreamTokenRole = "agent",
  nowSec: number = Math.floor(Date.now() / 1000)
): Promise<string> {
  const issuedAtSec = Math.floor(nowSec);
  const payload = `${callId}:${role}:${issuedAtSec}`;
  const sigBytes = await computeHmacSha256(secret, payload);
  return `${role}.${issuedAtSec}.${toBase64Url(sigBytes)}`;
}

/**
 * Verify a signed media stream token against callId, secret, and the 4-hour validity window.
 */
export async function verifyStreamToken(
  token: string,
  callId: string,
  secret: string,
  nowSec: number = Math.floor(Date.now() / 1000)
): Promise<StreamTokenVerification> {
  if (!token || !callId || !secret) {
    return { valid: false };
  }

  const parts = token.split(".");
  if (parts.length !== 3) {
    return { valid: false };
  }

  const [roleRaw, issuedAtRaw, sigB64Url] = parts;
  if (roleRaw !== "agent" && roleRaw !== "monitor") {
    return { valid: false };
  }
  if (!issuedAtRaw || !/^\d+$/.test(issuedAtRaw) || !sigB64Url) {
    return { valid: false };
  }

  const issuedAtSec = Number.parseInt(issuedAtRaw, 10);
  if (!Number.isSafeInteger(issuedAtSec)) {
    return { valid: false };
  }

  const ageSec = Math.floor(nowSec) - issuedAtSec;
  if (ageSec > STREAM_TOKEN_TTL_SEC || ageSec < -STREAM_TOKEN_MAX_FUTURE_SKEW_SEC) {
    return { valid: false };
  }

  let providedSig: Uint8Array;
  try {
    providedSig = fromBase64Url(sigB64Url);
  } catch {
    return { valid: false };
  }

  if (providedSig.byteLength !== 32) {
    return { valid: false };
  }

  const expectedSig = await computeHmacSha256(secret, `${callId}:${roleRaw}:${issuedAtSec}`);
  if (!timingSafeEqual(expectedSig, providedSig)) {
    return { valid: false };
  }

  return { valid: true, role: roleRaw };
}

/**
 * Generate a cryptographically secure random URL-safe token.
 */
export function generateRandomToken(bytes: number = 32): string {
  const length = Math.max(1, Math.floor(bytes));
  const buf = new Uint8Array(length);
  crypto.getRandomValues(buf);
  return toBase64Url(buf);
}
