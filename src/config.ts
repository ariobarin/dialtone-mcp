import type { CarrierName, DialtoneConfig } from "./types.js";

const E164_REGEX = /^\+[1-9]\d{6,14}$/;
const PLACEHOLDER_AUTH_TOKENS = new Set([
  "replace-with-strong-random-token",
  "changeme",
  "your-token-here",
]);

/**
 * Hardcoded emergency and crisis numbers that Dialtone will never dial.
 */
const EMERGENCY_NUMBERS = new Set([
  "911",
  "112",
  "999",
  "000",
  "110",
  "119",
  "118",
  "988",
  "100",
  "101",
  "102",
  "108",
  "111",
  "15",
  "17",
  "18",
  "060",
  "065",
  "066",
]);

/**
 * NANP (+1) premium-rate and non-US/CA Caribbean/Atlantic area codes blocked
 * when ALLOWED_COUNTRIES is restricted to US/CA (prevents toll-fraud exposure).
 */
const BLOCKED_NANP_AREA_CODES = new Set([
  "900", // Premium rate
  "976", // Premium rate
  "911", // Emergency
  "988", // Crisis hotline
  "242", // Bahamas
  "246", // Barbados
  "264", // Anguilla
  "268", // Antigua and Barbuda
  "284", // British Virgin Islands
  "345", // Cayman Islands
  "441", // Bermuda
  "473", // Grenada
  "649", // Turks and Caicos
  "664", // Montserrat
  "721", // Sint Maarten
  "758", // Saint Lucia
  "767", // Dominica
  "784", // Saint Vincent
  "809", // Dominican Republic
  "829", // Dominican Republic
  "849", // Dominican Republic
  "868", // Trinidad and Tobago
  "869", // Saint Kitts and Nevis
  "876", // Jamaica
  "658", // Jamaica
]);

const COUNTRY_CALLING_CODES: Record<string, string[]> = {
  US: ["1"],
  CA: ["1"],
  GB: ["44"],
  UK: ["44"],
  AU: ["61"],
  NZ: ["64"],
  DE: ["49"],
  FR: ["33"],
  ES: ["34"],
  IT: ["39"],
  NL: ["31"],
  SE: ["46"],
  NO: ["47"],
  DK: ["45"],
  IE: ["353"],
  CH: ["41"],
  JP: ["81"],
  SG: ["65"],
  IN: ["91"],
  BR: ["55"],
  MX: ["52"],
};

export interface EnvRecord {
  [key: string]: string | undefined;
}

export function normalizeE164(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("Phone number is required.");
  }
  const digits = trimmed.replace(/[^\d]/g, "");
  if (!digits) {
    throw new Error(`Invalid phone number: "${raw}"`);
  }
  if (isEmergencyNumber(trimmed)) {
    throw new Error(`Refusing to dial emergency or crisis number: "${raw}"`);
  }
  if (!trimmed.startsWith("+")) {
    throw new Error(
      `Phone number "${raw}" must start with '+' in E.164 format (for example +14155551234).`
    );
  }
  const normalized = `+${digits}`;
  if (!E164_REGEX.test(normalized)) {
    throw new Error(
      `Phone number "${raw}" must be valid E.164 format (for example +14155551234).`
    );
  }
  return normalized;
}

export function isEmergencyNumber(raw: string): boolean {
  const digits = raw.replace(/[^\d]/g, "");
  if (!digits) return false;
  if (EMERGENCY_NUMBERS.has(digits)) return true;
  if (digits.startsWith("1") && EMERGENCY_NUMBERS.has(digits.slice(1))) return true;
  if (digits.startsWith("00") && EMERGENCY_NUMBERS.has(digits.slice(2))) return true;
  // Block any +1911... or +1988... sequence regardless of trailing digits
  if (digits.startsWith("1911") || digits.startsWith("1988")) return true;
  return false;
}

export function validateDestinationNumber(
  raw: string,
  config: Pick<DialtoneConfig, "allowedCountries" | "blockedNumbers">
): string {
  if (isEmergencyNumber(raw)) {
    throw new Error(`Blocked destination: emergency numbers cannot be dialed (${raw}).`);
  }
  const e164 = normalizeE164(raw);
  const digits = e164.slice(1);

  if (config.blockedNumbers.includes(e164)) {
    throw new Error(`Destination ${e164} is on the blocked numbers list.`);
  }

  // NANP (+1) structure and emergency/premium-rate checks
  if (digits.startsWith("1")) {
    if (digits.length !== 11) {
      throw new Error(`Invalid North American (+1) phone number length: ${e164}`);
    }
    const areaCode = digits.slice(1, 4);
    if (areaCode === "911" || areaCode === "988") {
      throw new Error(`Blocked destination: emergency or crisis code (${e164}).`);
    }
    if (areaCode === "900" || areaCode === "976") {
      throw new Error(`Blocked destination: premium-rate number (${e164}).`);
    }
  }

  if (!config.allowedCountries.includes("*")) {
    if (config.allowedCountries.length === 0) {
      throw new Error("ALLOWED_COUNTRIES is empty; refusing outbound call (set US,CA or *).");
    }

    const allowedPrefixes: string[] = [];
    for (const code of config.allowedCountries) {
      const prefixes = COUNTRY_CALLING_CODES[code.toUpperCase()];
      if (!prefixes) {
        throw new Error(`Unknown country code "${code}" in ALLOWED_COUNTRIES.`);
      }
      allowedPrefixes.push(...prefixes);
    }

    const matched = allowedPrefixes.some((prefix) => digits.startsWith(prefix));
    if (!matched) {
      throw new Error(
        `Destination ${e164} is outside ALLOWED_COUNTRIES (${config.allowedCountries.join(", ")}).`
      );
    }

    // When +1 is permitted via US/CA, block non-US/CA Caribbean/Atlantic NANP toll-fraud area codes
    if (digits.startsWith("1")) {
      const areaCode = digits.slice(1, 4);
      if (BLOCKED_NANP_AREA_CODES.has(areaCode)) {
        throw new Error(
          `Destination ${e164} (area code ${areaCode}) is blocked under US/CA allowlist.`
        );
      }
    }
  }

  return e164;
}

export function parseConfig(env: EnvRecord, requestOrigin?: string): DialtoneConfig {
  const carrierRaw = (env.CARRIER?.trim() || "twilio").toLowerCase();
  if (carrierRaw !== "twilio" && carrierRaw !== "telnyx") {
    throw new Error(`Unsupported CARRIER "${carrierRaw}". Use "twilio" or "telnyx".`);
  }
  const carrier: CarrierName = carrierRaw;

  const verifyWebhookSignatures =
    (env.VERIFY_WEBHOOK_SIGNATURES?.trim() || "true").toLowerCase() !== "false";

  const missing: string[] = [];
  const mcpAuthToken = (env.MCP_AUTH_TOKEN ?? "").trim();
  if (!mcpAuthToken) {
    missing.push("MCP_AUTH_TOKEN");
  } else if (PLACEHOLDER_AUTH_TOKENS.has(mcpAuthToken.toLowerCase())) {
    throw new Error("MCP_AUTH_TOKEN is still set to an example placeholder. Generate a random secret.");
  }

  const callerIdRaw = (env.CALLER_ID ?? "").trim();
  if (!callerIdRaw) {
    missing.push("CALLER_ID");
  }

  const deepgramApiKey = (env.DEEPGRAM_API_KEY ?? "").trim();
  if (!deepgramApiKey) {
    missing.push("DEEPGRAM_API_KEY");
  }

  const twilioAccountSid = (env.TWILIO_ACCOUNT_SID ?? "").trim();
  const twilioAuthToken = (env.TWILIO_AUTH_TOKEN ?? "").trim();
  if (carrier === "twilio" && (!twilioAccountSid || !twilioAuthToken)) {
    if (!twilioAccountSid) missing.push("TWILIO_ACCOUNT_SID");
    if (!twilioAuthToken) missing.push("TWILIO_AUTH_TOKEN");
  }

  const telnyxApiKey = (env.TELNYX_API_KEY ?? "").trim();
  const telnyxConnectionId = (env.TELNYX_CONNECTION_ID ?? "").trim();
  const telnyxPublicKey = env.TELNYX_PUBLIC_KEY?.trim() || undefined;
  if (carrier === "telnyx") {
    if (!telnyxApiKey) missing.push("TELNYX_API_KEY");
    if (!telnyxConnectionId) missing.push("TELNYX_CONNECTION_ID");
    if (verifyWebhookSignatures && !telnyxPublicKey) missing.push("TELNYX_PUBLIC_KEY");
  }

  if (missing.length > 0) {
    const carrierHint =
      carrier === "twilio" && (!twilioAccountSid || !twilioAuthToken)
        ? " (CARRIER=twilio requires TWILIO_ACCOUNT_SID and TWILIO_AUTH_TOKEN)"
        : carrier === "telnyx" && (!telnyxApiKey || !telnyxConnectionId)
          ? " (CARRIER=telnyx requires TELNYX_API_KEY and TELNYX_CONNECTION_ID)"
          : "";
    throw new Error(
      `Missing required environment variable${missing.length > 1 ? "s" : ""}: ${missing.join(", ")}${carrierHint}.`
    );
  }

  const publicBaseUrl = (
    env.PUBLIC_BASE_URL?.trim() ||
    requestOrigin?.trim() ||
    "http://localhost:8787"
  ).replace(/\/+$/, "");

  const callerId = normalizeE164(callerIdRaw);

  const userPhoneRaw = env.USER_PHONE_NUMBER?.trim() || callerId;
  const userPhoneNumber = normalizeE164(userPhoneRaw);

  const handoffCallerIdRaw = env.HANDOFF_CALLER_ID?.trim() || callerId;
  const handoffCallerId = normalizeE164(handoffCallerIdRaw);

  let twilio: DialtoneConfig["twilio"];
  if (carrier === "twilio") {
    const dtmfModeRaw = (env.TWILIO_DTMF_MODE?.trim() || "websocket").toLowerCase();
    if (dtmfModeRaw !== "websocket" && dtmfModeRaw !== "inband") {
      throw new Error(
        `Unsupported TWILIO_DTMF_MODE "${dtmfModeRaw}". Use "websocket" or "inband".`
      );
    }
    twilio = {
      accountSid: twilioAccountSid,
      authToken: twilioAuthToken,
      apiBaseUrl: (env.TWILIO_API_BASE_URL?.trim() || "https://api.twilio.com").replace(/\/+$/, ""),
      dtmfMode: dtmfModeRaw,
    };
  }

  let telnyx: DialtoneConfig["telnyx"];
  if (carrier === "telnyx") {
    telnyx = {
      apiKey: telnyxApiKey,
      connectionId: telnyxConnectionId,
      publicKey: telnyxPublicKey,
      apiBaseUrl: (env.TELNYX_API_BASE_URL?.trim() || "https://api.telnyx.com").replace(/\/+$/, ""),
    };
  }

  const allowedCountriesRaw = env.ALLOWED_COUNTRIES === undefined ? "US,CA" : env.ALLOWED_COUNTRIES.trim();
  const allowedCountries = allowedCountriesRaw
    .split(",")
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean);

  if (allowedCountries.length === 0) {
    throw new Error("ALLOWED_COUNTRIES cannot be empty. Use comma-separated ISO codes (e.g. US,CA) or *.");
  }
  if (!allowedCountries.includes("*")) {
    for (const code of allowedCountries) {
      if (!COUNTRY_CALLING_CODES[code]) {
        throw new Error(
          `Unknown country code "${code}" in ALLOWED_COUNTRIES. Supported: ${Object.keys(COUNTRY_CALLING_CODES).join(", ")}, or *.`
        );
      }
    }
  }

  const blockedNumbers = (env.BLOCKED_NUMBERS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((n) => {
      try {
        return normalizeE164(n);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new Error(`Invalid entry in BLOCKED_NUMBERS ("${n}"): ${msg}`);
      }
    });

  const maxCallDurationS = Math.max(
    60,
    Math.min(14400, Number.parseInt(env.MAX_CALL_DURATION_S?.trim() || "3600", 10) || 3600)
  );

  const port = Number.parseInt(env.PORT?.trim() || "8787", 10) || 8787;

  return {
    mcpAuthToken,
    publicBaseUrl,
    carrier,
    callerId,
    userPhoneNumber,
    handoffCallerId,
    twilio,
    telnyx,
    deepgramApiKey,
    deepgramSttUrl: env.DEEPGRAM_STT_URL?.trim() || "wss://api.deepgram.com/v1/listen",
    deepgramTtsUrl: env.DEEPGRAM_TTS_URL?.trim() || "https://api.deepgram.com/v1/speak",
    ttsVoice: env.TTS_VOICE?.trim() || "aura-2-thalia-en",
    allowedCountries,
    blockedNumbers,
    maxCallDurationS,
    verifyWebhookSignatures,
    port,
  };
}
