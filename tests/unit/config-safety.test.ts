import { describe, expect, it } from "vitest";
import {
  isEmergencyNumber,
  normalizeE164,
  parseConfig,
  validateDestinationNumber,
} from "../../src/config.js";

describe("E.164 normalization and emergency number safety", () => {
  it("normalizes valid phone numbers to E.164", () => {
    expect(normalizeE164("+14155551234")).toBe("+14155551234");
    expect(normalizeE164("  +1 (415) 555-1234  ")).toBe("+14155551234");
    expect(normalizeE164("+1-415-555-1234")).toBe("+14155551234");
    expect(normalizeE164("+44 20 7946 0958")).toBe("+442079460958");
  });

  it("rejects malformed numbers, bare non-E.164 numbers, and raw emergency short codes", () => {
    expect(() => normalizeE164("")).toThrow(/required/i);
    expect(() => normalizeE164("   ")).toThrow(/required/i);
    expect(() => normalizeE164("(415) 555-1234")).toThrow(/start with '\+'/i);
    expect(() => normalizeE164("1-415-555-1234")).toThrow(/start with '\+'/i);
    expect(() => normalizeE164("abc")).toThrow(/invalid phone number/i);
    expect(() => normalizeE164("+12345")).toThrow(/E\.164/i);
    expect(() => normalizeE164("+1234567890123456")).toThrow(/E\.164/i);
    expect(() => normalizeE164("+0123456789")).toThrow(/E\.164/i);
    expect(() => normalizeE164("911")).toThrow(/emergency/i);
    expect(() => normalizeE164("988")).toThrow(/emergency/i);
  });

  it("identifies emergency and crisis numbers in raw and prefixed forms", () => {
    for (const num of ["911", "112", "999", "988", "000", "110", "+1911", "1-911", "00112", "00999"]) {
      expect(isEmergencyNumber(num), `expected emergency for "${num}"`).toBe(true);
    }

    for (const safe of ["+14155551234", "+442079460958", "+12125550199"]) {
      expect(isEmergencyNumber(safe), `expected non-emergency for "${safe}"`).toBe(false);
    }
  });

  it("blocks emergency numbers, NANP 911/988 area codes, blocked numbers, and disallowed countries", () => {
    const usOnly = { allowedCountries: ["US", "CA"], blockedNumbers: ["+14155550000"] };

    // Emergency and crisis numbers are always blocked
    for (const blocked of ["911", "112", "999", "988", "+19115551234", "+19885551234"]) {
      expect(() => validateDestinationNumber(blocked, usOnly)).toThrow(/blocked/i);
    }

    // Allowed country passes
    expect(validateDestinationNumber("+1 (415) 555-1234", usOnly)).toBe("+14155551234");

    // Disallowed country is rejected
    expect(() => validateDestinationNumber("+442079460958", usOnly)).toThrow(/ALLOWED_COUNTRIES/i);
    expect(() => validateDestinationNumber("+81312345678", usOnly)).toThrow(/ALLOWED_COUNTRIES/i);

    // Explicit blocked number is rejected even with formatting variations
    expect(() => validateDestinationNumber("+1 (415) 555-0000", usOnly)).toThrow(/blocked numbers/i);

    // Wildcard "*" permits any country while still enforcing emergency and blocked lists
    const wildcard = { allowedCountries: ["*"], blockedNumbers: ["+442079460000"] };
    expect(validateDestinationNumber("+442079460958", wildcard)).toBe("+442079460958");
    expect(validateDestinationNumber("+81312345678", wildcard)).toBe("+81312345678");
    expect(() => validateDestinationNumber("911", wildcard)).toThrow(/blocked/i);
    expect(() => validateDestinationNumber("+19115551234", wildcard)).toThrow(/blocked/i);
    expect(() => validateDestinationNumber("+442079460000", wildcard)).toThrow(/blocked numbers/i);
  });
});

describe("parseConfig", () => {
  const baseTwilioEnv = {
    MCP_AUTH_TOKEN: "tok_test_123",
    CALLER_ID: "+14155550100",
    DEEPGRAM_API_KEY: "dg_key_123",
    TWILIO_ACCOUNT_SID: "AC1234567890",
    TWILIO_AUTH_TOKEN: "twilio_secret_123",
  };

  it("parses a valid Twilio config with expected defaults", () => {
    const cfg = parseConfig(baseTwilioEnv);

    expect(cfg.mcpAuthToken).toBe("tok_test_123");
    expect(cfg.carrier).toBe("twilio");
    expect(cfg.publicBaseUrl).toBe("http://localhost:8787");
    expect(cfg.callerId).toBe("+14155550100");
    expect(cfg.userPhoneNumber).toBe("+14155550100");
    expect(cfg.handoffCallerId).toBe("+14155550100");
    expect(cfg.twilio).toEqual({
      accountSid: "AC1234567890",
      authToken: "twilio_secret_123",
      apiBaseUrl: "https://api.twilio.com",
      dtmfMode: "websocket",
    });
    expect(cfg.telnyx).toBeUndefined();
    expect(cfg.deepgramApiKey).toBe("dg_key_123");
    expect(cfg.deepgramSttUrl).toBe("wss://api.deepgram.com/v1/listen");
    expect(cfg.deepgramTtsUrl).toBe("https://api.deepgram.com/v1/speak");
    expect(cfg.ttsVoice).toBe("aura-2-thalia-en");
    expect(cfg.allowedCountries).toEqual(["US", "CA"]);
    expect(cfg.blockedNumbers).toEqual([]);
    expect(cfg.maxCallDurationS).toBe(3600);
    expect(cfg.verifyWebhookSignatures).toBe(true);
    expect(cfg.port).toBe(8787);
  });

  it("applies custom Twilio overrides, URL trimming, duration clamping, and requestOrigin fallback", () => {
    const cfg = parseConfig(
      {
        ...baseTwilioEnv,
        TWILIO_DTMF_MODE: "inband",
        TWILIO_API_BASE_URL: "https://mock.twilio.local///",
        USER_PHONE_NUMBER: "+1 (415) 555-0199",
        HANDOFF_CALLER_ID: "+14155550155",
        ALLOWED_COUNTRIES: "us, gb , *",
        BLOCKED_NUMBERS: "+14155550001, +442079460002",
        MAX_CALL_DURATION_S: "99999",
        VERIFY_WEBHOOK_SIGNATURES: "false",
        PORT: "9090",
        TTS_VOICE: "aura-2-orion-en",
      },
      "https://worker.dialtone.dev/"
    );

    expect(cfg.publicBaseUrl).toBe("https://worker.dialtone.dev");
    expect(cfg.twilio?.dtmfMode).toBe("inband");
    expect(cfg.twilio?.apiBaseUrl).toBe("https://mock.twilio.local");
    expect(cfg.userPhoneNumber).toBe("+14155550199");
    expect(cfg.handoffCallerId).toBe("+14155550155");
    expect(cfg.allowedCountries).toEqual(["US", "GB", "*"]);
    expect(cfg.blockedNumbers).toEqual(["+14155550001", "+442079460002"]);
    expect(cfg.maxCallDurationS).toBe(14400);
    expect(cfg.verifyWebhookSignatures).toBe(false);
    expect(cfg.port).toBe(9090);
    expect(cfg.ttsVoice).toBe("aura-2-orion-en");

    const minDurationCfg = parseConfig({ ...baseTwilioEnv, MAX_CALL_DURATION_S: "10" });
    expect(minDurationCfg.maxCallDurationS).toBe(60);
  });

  it("parses a valid Telnyx config", () => {
    const cfg = parseConfig({
      MCP_AUTH_TOKEN: "tok_telnyx",
      CARRIER: "telnyx",
      PUBLIC_BASE_URL: "https://dialtone.example.com/",
      CALLER_ID: "+14155550200",
      DEEPGRAM_API_KEY: "dg_key_456",
      TELNYX_API_KEY: "KEY_telnyx_123",
      TELNYX_CONNECTION_ID: "conn_987",
      TELNYX_PUBLIC_KEY: "base64pubkey==",
    });

    expect(cfg.carrier).toBe("telnyx");
    expect(cfg.publicBaseUrl).toBe("https://dialtone.example.com");
    expect(cfg.twilio).toBeUndefined();
    expect(cfg.telnyx).toEqual({
      apiKey: "KEY_telnyx_123",
      connectionId: "conn_987",
      publicKey: "base64pubkey==",
      apiBaseUrl: "https://api.telnyx.com",
    });
  });

  it("throws clear errors when required environment variables are missing or invalid", () => {
    expect(() => parseConfig({})).toThrow(/MCP_AUTH_TOKEN/);

    expect(() =>
      parseConfig({ ...baseTwilioEnv, CARRIER: "vonage" })
    ).toThrow(/Unsupported CARRIER/);

    expect(() =>
      parseConfig({ ...baseTwilioEnv, CALLER_ID: undefined })
    ).toThrow(/CALLER_ID/);

    expect(() =>
      parseConfig({ ...baseTwilioEnv, DEEPGRAM_API_KEY: "" })
    ).toThrow(/DEEPGRAM_API_KEY/);

    expect(() =>
      parseConfig({ ...baseTwilioEnv, TWILIO_AUTH_TOKEN: undefined })
    ).toThrow(/TWILIO_ACCOUNT_SID and TWILIO_AUTH_TOKEN/);

    expect(() =>
      parseConfig({
        MCP_AUTH_TOKEN: "tok",
        CARRIER: "telnyx",
        CALLER_ID: "+14155550100",
        DEEPGRAM_API_KEY: "dg",
        TELNYX_API_KEY: "KEY",
      })
    ).toThrow(/TELNYX_API_KEY and TELNYX_CONNECTION_ID/);
  });
});
