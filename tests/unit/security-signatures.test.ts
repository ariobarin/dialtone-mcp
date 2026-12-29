import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  signStreamToken,
  timingSafeEqual,
  timingSafeEqualString,
  toBase64,
  verifyBearerAuth,
  verifyStreamToken,
} from "../../src/security/auth.js";
import {
  computeTwilioSignature,
  verifyTwilioSignature,
} from "../../src/security/twilio-sig.js";
import { verifyTelnyxSignature } from "../../src/security/telnyx-sig.js";

describe("auth helpers, bearer auth, and stream tokens", () => {
  it("compares byte arrays and strings in constant time", () => {
    expect(timingSafeEqual(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2, 3]))).toBe(true);
    expect(timingSafeEqual(new Uint8Array(0), new Uint8Array(0))).toBe(true);
    expect(timingSafeEqual(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2, 4]))).toBe(false);
    expect(timingSafeEqual(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2]))).toBe(false);

    expect(timingSafeEqualString("secret-token", "secret-token")).toBe(true);
    expect(timingSafeEqualString("secret-token", "secret-tokeN")).toBe(false);
    expect(timingSafeEqualString("short", "shorter")).toBe(false);
    expect(timingSafeEqualString("cafe\u00e9", "cafe\u00e9")).toBe(true);
    expect(timingSafeEqualString("cafe\u00e9", "cafee")).toBe(false);
  });

  it("verifies Bearer auth and forbids query string tokens with HTTP 400", () => {
    const token = "dialtone_super_secret_token";

    // Valid Bearer header
    const validReq = new Request("https://dialtone.example.com/mcp", {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(verifyBearerAuth(validReq, token)).toEqual({ ok: true });

    // Case-insensitive Bearer prefix
    const lowerReq = new Request("https://dialtone.example.com/mcp", {
      headers: { Authorization: `bearer ${token}` },
    });
    expect(verifyBearerAuth(lowerReq, token)).toEqual({ ok: true });

    // Missing Authorization header
    const missingReq = new Request("https://dialtone.example.com/mcp");
    const missingRes = verifyBearerAuth(missingReq, token);
    expect(missingRes.ok).toBe(false);
    if (!missingRes.ok) expect(missingRes.status).toBe(401);

    // Wrong Bearer token
    const wrongReq = new Request("https://dialtone.example.com/mcp", {
      headers: { Authorization: "Bearer wrong_token" },
    });
    const wrongRes = verifyBearerAuth(wrongReq, token);
    expect(wrongRes.ok).toBe(false);
    if (!wrongRes.ok) expect(wrongRes.status).toBe(401);

    // Malformed Authorization header
    const basicReq = new Request("https://dialtone.example.com/mcp", {
      headers: { Authorization: "Basic dXNlcjpwYXNz" },
    });
    const basicRes = verifyBearerAuth(basicReq, token);
    expect(basicRes.ok).toBe(false);
    if (!basicRes.ok) expect(basicRes.status).toBe(401);

    // Query string ?token= is explicitly forbidden with HTTP 400 even if Bearer header is present
    const queryTokenReq = new Request(`https://dialtone.example.com/mcp?token=${token}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const queryTokenRes = verifyBearerAuth(queryTokenReq, token);
    expect(queryTokenRes.ok).toBe(false);
    if (!queryTokenRes.ok) expect(queryTokenRes.status).toBe(400);

    // Query string ?access_token= is also explicitly forbidden with HTTP 400
    const queryAccessReq = new Request(`https://dialtone.example.com/mcp?access_token=${token}`);
    const queryAccessRes = verifyBearerAuth(queryAccessReq, token);
    expect(queryAccessRes.ok).toBe(false);
    if (!queryAccessRes.ok) expect(queryAccessRes.status).toBe(400);
  });

  it("signs and verifies stream tokens for agent and monitor roles", async () => {
    const secret = "hmac-signing-secret";
    const callId = "call_abc123";
    const nowSec = 1_750_000_000;

    const agentToken = await signStreamToken(callId, secret, "agent", nowSec);
    const monitorToken = await signStreamToken(callId, secret, "monitor", nowSec);

    expect(await verifyStreamToken(agentToken, callId, secret, nowSec + 10)).toEqual({
      valid: true,
      role: "agent",
    });
    expect(await verifyStreamToken(monitorToken, callId, secret, nowSec + 10)).toEqual({
      valid: true,
      role: "monitor",
    });

    // Rejects tampered signature (flip first character of the base64url signature part)
    const [rolePart, tsPart, sigPart] = agentToken.split(".");
    const flippedSig = (sigPart!.startsWith("A") ? "B" : "A") + sigPart!.slice(1);
    const tamperedSig = `${rolePart}.${tsPart}.${flippedSig}`;
    expect(await verifyStreamToken(tamperedSig, callId, secret, nowSec + 10)).toEqual({
      valid: false,
    });

    // Rejects tampered role
    const tamperedRole = monitorToken.replace(/^monitor\./, "agent.");
    expect(await verifyStreamToken(tamperedRole, callId, secret, nowSec + 10)).toEqual({
      valid: false,
    });

    // Rejects wrong callId
    expect(await verifyStreamToken(agentToken, "call_other", secret, nowSec + 10)).toEqual({
      valid: false,
    });

    // Rejects wrong secret
    expect(await verifyStreamToken(agentToken, callId, "wrong-secret", nowSec + 10)).toEqual({
      valid: false,
    });

    // Rejects expired token (> 4 hours = 14400 seconds)
    expect(await verifyStreamToken(agentToken, callId, secret, nowSec + 14401)).toEqual({
      valid: false,
    });

    // Rejects future-skewed token (> 60 seconds ahead)
    expect(await verifyStreamToken(agentToken, callId, secret, nowSec - 61)).toEqual({
      valid: false,
    });

    // Rejects malformed tokens
    for (const bad of [
      "",
      "not-a-token",
      "admin.1750000000.AAAA",
      "agent.notanumber.AAAA",
      "agent.1750000000.!!!invalid!!!",
      "agent.1750000000.c2hvcnQ",
    ]) {
      expect(await verifyStreamToken(bad, callId, secret, nowSec + 10)).toEqual({ valid: false });
    }
  });
});

describe("Twilio HMAC-SHA1 webhook signatures", () => {
  it("matches the Twilio specification with alphabetical parameter sorting", async () => {
    const authToken = "12345";
    const url = "https://mycompany.com/myapp.php?foo=1&bar=2";
    const unsortedParams = {
      To: "+18005551212",
      Digits: "1234",
      CallSid: "CA1234567890ABCDE",
      From: "+14158675310",
      Caller: "+14158675310",
    };
    const sortedParams = {
      CallSid: "CA1234567890ABCDE",
      Caller: "+14158675310",
      Digits: "1234",
      From: "+14158675310",
      To: "+18005551212",
    };

    // Independent reference HMAC-SHA1 per Twilio webhook security spec
    const canonicalString =
      url +
      "CallSidCA1234567890ABCDE" +
      "Caller+14158675310" +
      "Digits1234" +
      "From+14158675310" +
      "To+18005551212";
    const expectedSig = createHmac("sha1", authToken).update(canonicalString).digest("base64");

    const sigFromUnsorted = await computeTwilioSignature(authToken, url, unsortedParams);
    const sigFromSorted = await computeTwilioSignature(authToken, url, sortedParams);
    expect(sigFromUnsorted).toBe(expectedSig);
    expect(sigFromSorted).toBe(expectedSig);

    expect(await verifyTwilioSignature(authToken, sigFromUnsorted, url, unsortedParams)).toBe(true);
    expect(await verifyTwilioSignature(authToken, `  ${sigFromUnsorted}  `, url, sortedParams)).toBe(
      true
    );
  });

  it("rejects altered params, URL, auth token, or missing signature", async () => {
    const authToken = "twilio_auth_token_test";
    const url = "https://dialtone.example.com/webhooks/twilio/status/call_1?leg=callee";
    const params = {
      CallSid: "CA111",
      CallStatus: "in-progress",
      From: "+14155550100",
    };

    const sig = await computeTwilioSignature(authToken, url, params);
    expect(await verifyTwilioSignature(authToken, sig, url, params)).toBe(true);

    // Altered param value
    expect(
      await verifyTwilioSignature(authToken, sig, url, { ...params, CallStatus: "completed" })
    ).toBe(false);

    // Altered URL
    expect(
      await verifyTwilioSignature(
        authToken,
        sig,
        "https://dialtone.example.com/webhooks/twilio/status/call_2?leg=callee",
        params
      )
    ).toBe(false);

    // Wrong auth token
    expect(await verifyTwilioSignature("wrong_token", sig, url, params)).toBe(false);

    // Null or empty header
    expect(await verifyTwilioSignature(authToken, null, url, params)).toBe(false);
    expect(await verifyTwilioSignature(authToken, "   ", url, params)).toBe(false);
  });
});

describe("Telnyx Ed25519 webhook signatures", () => {
  it("verifies real Web Crypto Ed25519 signatures and rejects tampered, expired, or malformed inputs", async () => {
    const keyPair = (await crypto.subtle.generateKey(
      { name: "Ed25519" },
      true,
      ["sign", "verify"]
    )) as CryptoKeyPair;

    const rawPubKey = new Uint8Array(await crypto.subtle.exportKey("raw", keyPair.publicKey));
    const publicKeyBase64 = toBase64(rawPubKey);

    const nowSec = 1_750_000_000;
    const timestamp = String(nowSec - 15);
    const rawBody = JSON.stringify({
      data: { event_type: "call.answered", payload: { call_control_id: "v3:abc" } },
    });

    const payloadBytes = new TextEncoder().encode(`${timestamp}|${rawBody}`);
    const sigBuffer = await crypto.subtle.sign("Ed25519", keyPair.privateKey, payloadBytes);
    const signatureBase64 = toBase64(new Uint8Array(sigBuffer));

    // Valid signature within 300s replay window
    expect(
      await verifyTelnyxSignature(publicKeyBase64, signatureBase64, timestamp, rawBody, nowSec)
    ).toBe(true);

    // Tampered body
    expect(
      await verifyTelnyxSignature(
        publicKeyBase64,
        signatureBase64,
        timestamp,
        rawBody.replace("call.answered", "call.hangup"),
        nowSec
      )
    ).toBe(false);

    // Expired timestamp (> 300 seconds old)
    expect(
      await verifyTelnyxSignature(
        publicKeyBase64,
        signatureBase64,
        timestamp,
        rawBody,
        Number(timestamp) + 301
      )
    ).toBe(false);

    // Timestamp too far in the future (> 300 seconds ahead)
    expect(
      await verifyTelnyxSignature(
        publicKeyBase64,
        signatureBase64,
        timestamp,
        rawBody,
        Number(timestamp) - 301
      )
    ).toBe(false);

    // Malformed base64 and bad inputs return false without throwing
    await expect(
      verifyTelnyxSignature("%%%bad-key%%%", signatureBase64, timestamp, rawBody, nowSec)
    ).resolves.toBe(false);
    await expect(
      verifyTelnyxSignature(publicKeyBase64, "%%%bad-sig%%%", timestamp, rawBody, nowSec)
    ).resolves.toBe(false);
    await expect(
      verifyTelnyxSignature(publicKeyBase64, toBase64(new Uint8Array(10)), timestamp, rawBody, nowSec)
    ).resolves.toBe(false);
    await expect(
      verifyTelnyxSignature(publicKeyBase64, signatureBase64, "not-a-timestamp", rawBody, nowSec)
    ).resolves.toBe(false);
    await expect(
      verifyTelnyxSignature(publicKeyBase64, null, timestamp, rawBody, nowSec)
    ).resolves.toBe(false);
    await expect(
      verifyTelnyxSignature(publicKeyBase64, signatureBase64, null, rawBody, nowSec)
    ).resolves.toBe(false);
  });
});
