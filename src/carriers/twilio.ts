import type { OperatorConfig } from "../types.js";
import type {
  BridgeToConferenceParams,
  BridgeToConferenceResult,
  CarrierAdapter,
  DialLegParams,
  DialLegResult,
  HandoffDialParams,
  HandoffDialResult,
  MediaTrack,
  NormalizedCarrierEvent,
  NormalizedMediaInbound,
  ReclaimCallParams,
  WebhookResult,
} from "./types.js";
import { fromBase64, toBase64 } from "../security/auth.js";
import { verifyTwilioSignature } from "../security/twilio-sig.js";

const textEncoder = new TextEncoder();

export function escapeXml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function buildBasicAuthHeader(accountSid: string, authToken: string): string {
  return `Basic ${toBase64(textEncoder.encode(`${accountSid}:${authToken}`))}`;
}

function stripTrailingSlashes(url: string): string {
  return url.replace(/\/+$/, "");
}

function mapTwilioCallStatus(
  rawStatus: string
): "initiated" | "ringing" | "answered" | "completed" | "busy" | "no_answer" | "failed" | "canceled" | null {
  switch (rawStatus.trim().toLowerCase()) {
    case "queued":
    case "initiated":
      return "initiated";
    case "ringing":
      return "ringing";
    case "in-progress":
    case "answered":
      return "answered";
    case "completed":
      return "completed";
    case "busy":
      return "busy";
    case "no-answer":
      return "no_answer";
    case "failed":
      return "failed";
    case "canceled":
      return "canceled";
    default:
      return null;
  }
}

export async function requestTwilioCallerIdVerification(
  params: {
    accountSid: string;
    authToken: string;
    apiBaseUrl?: string;
    phoneNumber: string;
    friendlyName?: string;
    callDelay?: number;
  },
  fetchFn: typeof fetch = fetch
): Promise<{
  validationCode: string;
  callSid: string;
  phoneNumber: string;
  alreadyVerified?: boolean;
}> {
  const apiBase = stripTrailingSlashes(params.apiBaseUrl ?? "https://api.twilio.com");
  const url = `${apiBase}/2010-04-01/Accounts/${encodeURIComponent(params.accountSid)}/OutgoingCallerIds.json`;

  const form = new URLSearchParams();
  form.set("PhoneNumber", params.phoneNumber);
  if (params.friendlyName) {
    form.set("FriendlyName", params.friendlyName);
  }
  if (params.callDelay !== undefined && params.callDelay > 0) {
    const clamped = Math.max(0, Math.min(60, Math.round(params.callDelay)));
    form.set("CallDelay", String(clamped));
  }

  const response = await fetchFn(url, {
    method: "POST",
    headers: {
      Authorization: buildBasicAuthHeader(params.accountSid, params.authToken),
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: form.toString(),
  });

  const text = await response.text();
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    json = {};
  }

  if (!response.ok) {
    // Twilio error 21450: phone number is already verified for this account.
    if (json.code === 21450 || json.code === "21450") {
      return {
        validationCode: "",
        callSid: "",
        phoneNumber: params.phoneNumber,
        alreadyVerified: true,
      };
    }
    const message =
      typeof json.message === "string" ? json.message : text || `HTTP ${response.status}`;
    throw new Error(`Twilio caller ID verification failed (${response.status}): ${message}`);
  }

  const validationCode =
    typeof json.validation_code === "string" || typeof json.validation_code === "number"
      ? String(json.validation_code)
      : "";
  const callSid = typeof json.call_sid === "string" ? json.call_sid : "";
  const phoneNumber = typeof json.phone_number === "string" ? json.phone_number : params.phoneNumber;

  if (!validationCode || !callSid) {
    throw new Error("Twilio caller ID verification response missing validation_code or call_sid.");
  }

  return { validationCode, callSid, phoneNumber };
}

export class TwilioCarrier implements CarrierAdapter {
  readonly name = "twilio" as const;

  constructor(
    private readonly config: NonNullable<OperatorConfig["twilio"]>,
    // Workers reject the global fetch when it is called as a method, so it is wrapped.
    private readonly fetchFn: typeof fetch = (input, init) => fetch(input, init)
  ) {}

  wsUrl(
    publicBaseUrl: string,
    callId: string,
    role: "agent" | "monitor",
    streamToken: string
  ): string {
    const cleanBase = stripTrailingSlashes(publicBaseUrl);
    let wsBase: string;
    if (cleanBase.startsWith("https://")) {
      wsBase = `wss://${cleanBase.slice("https://".length)}`;
    } else if (cleanBase.startsWith("http://")) {
      wsBase = `ws://${cleanBase.slice("http://".length)}`;
    } else {
      wsBase = cleanBase;
    }
    return `${wsBase}/ws/media/${encodeURIComponent(callId)}/${role}/${encodeURIComponent(streamToken)}`;
  }

  private async postForm(
    path: string,
    form: URLSearchParams,
    options?: { ignoreNotFound?: boolean }
  ): Promise<Record<string, unknown>> {
    const apiBase = stripTrailingSlashes(this.config.apiBaseUrl);
    const url = `${apiBase}${path}`;

    const response = await this.fetchFn(url, {
      method: "POST",
      headers: {
        Authorization: buildBasicAuthHeader(this.config.accountSid, this.config.authToken),
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: form.toString(),
    });

    if (options?.ignoreNotFound && response.status === 404) {
      return {};
    }

    const text = await response.text();
    let json: Record<string, unknown> = {};
    try {
      json = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    } catch {
      json = {};
    }

    if (!response.ok) {
      const detail =
        typeof json.message === "string" ? json.message : text || `HTTP ${response.status}`;
      throw new Error(`Twilio API error (${response.status}) on ${path}: ${detail}`);
    }

    return json;
  }

  async dialCallee(params: DialLegParams): Promise<DialLegResult> {
    const baseUrl = stripTrailingSlashes(params.publicBaseUrl);
    const streamUrl = this.wsUrl(baseUrl, params.callId, "agent", params.streamToken);

    const twiml = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      "<Response>",
      "  <Connect>",
      `    <Stream url="${escapeXml(streamUrl)}">`,
      `      <Parameter name="callId" value="${escapeXml(params.callId)}" />`,
      '      <Parameter name="role" value="agent" />',
      `      <Parameter name="token" value="${escapeXml(params.streamToken)}" />`,
      "    </Stream>",
      "  </Connect>",
      "</Response>",
    ].join("\n");

    const form = new URLSearchParams();
    form.set("To", params.to);
    form.set("From", params.from);
    form.set("Twiml", twiml);
    form.set(
      "StatusCallback",
      `${baseUrl}/webhooks/twilio/status/${encodeURIComponent(params.callId)}?leg=callee`
    );
    form.set("StatusCallbackMethod", "POST");
    form.append("StatusCallbackEvent", "initiated");
    form.append("StatusCallbackEvent", "ringing");
    form.append("StatusCallbackEvent", "answered");
    form.append("StatusCallbackEvent", "completed");
    if (params.maxDurationS !== undefined) {
      form.set("TimeLimit", String(Math.max(60, Math.min(14400, Math.floor(params.maxDurationS)))));
    }

    const result = await this.postForm(
      `/2010-04-01/Accounts/${encodeURIComponent(this.config.accountSid)}/Calls.json`,
      form
    );

    const sid = typeof result.sid === "string" ? result.sid : "";
    if (!sid) {
      throw new Error("Twilio dialCallee response missing call sid.");
    }
    return { providerCallId: sid };
  }

  async dialUserForHandoff(params: HandoffDialParams): Promise<HandoffDialResult> {
    const baseUrl = stripTrailingSlashes(params.publicBaseUrl);

    const form = new URLSearchParams();
    form.set("To", params.userPhone);
    form.set("From", params.from);
    form.set(
      "Url",
      `${baseUrl}/webhooks/twilio/handoff-screen/${encodeURIComponent(params.callId)}`
    );
    form.set("Method", "POST");
    form.set(
      "StatusCallback",
      `${baseUrl}/webhooks/twilio/status/${encodeURIComponent(params.callId)}?leg=user`
    );
    form.set("StatusCallbackMethod", "POST");
    form.append("StatusCallbackEvent", "initiated");
    form.append("StatusCallbackEvent", "ringing");
    form.append("StatusCallbackEvent", "answered");
    form.append("StatusCallbackEvent", "completed");
    if (params.maxDurationS !== undefined) {
      form.set("TimeLimit", String(Math.max(60, Math.min(14400, Math.floor(params.maxDurationS)))));
    }
    form.set("Timeout", "25");

    const result = await this.postForm(
      `/2010-04-01/Accounts/${encodeURIComponent(this.config.accountSid)}/Calls.json`,
      form
    );

    const sid = typeof result.sid === "string" ? result.sid : "";
    if (!sid) {
      throw new Error("Twilio dialUserForHandoff response missing call sid.");
    }
    return { userProviderCallId: sid };
  }

  async bridgeCalleeToConference(
    params: BridgeToConferenceParams
  ): Promise<BridgeToConferenceResult> {
    const baseUrl = stripTrailingSlashes(params.publicBaseUrl);
    const monitorUrl = this.wsUrl(baseUrl, params.callId, "monitor", params.streamToken);
    const calleeLeftUrl = `${baseUrl}/webhooks/twilio/callee-left/${encodeURIComponent(params.callId)}`;
    const conferenceName = `operator-${params.callId}`;

    const twiml = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      "<Response>",
      "  <Start>",
      `    <Stream name="monitor" track="both_tracks" url="${escapeXml(monitorUrl)}">`,
      `      <Parameter name="callId" value="${escapeXml(params.callId)}" />`,
      '      <Parameter name="role" value="monitor" />',
      `      <Parameter name="token" value="${escapeXml(params.streamToken)}" />`,
      "    </Stream>",
      "  </Start>",
      `  <Dial action="${escapeXml(calleeLeftUrl)}">`,
      `    <Conference beep="false" waitUrl="" endConferenceOnExit="false" jitterBufferSize="small">${escapeXml(conferenceName)}</Conference>`,
      "  </Dial>",
      "</Response>",
    ].join("\n");

    const form = new URLSearchParams();
    form.set("Twiml", twiml);

    await this.postForm(
      `/2010-04-01/Accounts/${encodeURIComponent(this.config.accountSid)}/Calls/${encodeURIComponent(params.calleeProviderCallId)}.json`,
      form
    );

    return { conferenceId: conferenceName };
  }

  async reclaimCalleeFromConference(params: ReclaimCallParams): Promise<void> {
    const baseUrl = stripTrailingSlashes(params.publicBaseUrl);
    const agentUrl = this.wsUrl(baseUrl, params.callId, "agent", params.streamToken);

    const twiml = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      "<Response>",
      '  <Stop><Stream name="monitor" /></Stop>',
      "  <Connect>",
      `    <Stream url="${escapeXml(agentUrl)}">`,
      `      <Parameter name="callId" value="${escapeXml(params.callId)}" />`,
      '      <Parameter name="role" value="agent" />',
      `      <Parameter name="token" value="${escapeXml(params.streamToken)}" />`,
      "    </Stream>",
      "  </Connect>",
      "</Response>",
    ].join("\n");

    const form = new URLSearchParams();
    form.set("Twiml", twiml);

    await this.postForm(
      `/2010-04-01/Accounts/${encodeURIComponent(this.config.accountSid)}/Calls/${encodeURIComponent(params.calleeProviderCallId)}.json`,
      form
    );

    if (params.userProviderCallId) {
      try {
        await this.hangupLeg(params.userProviderCallId);
      } catch {
        // Best-effort cleanup when user leg is already completed or gone.
      }
    }
  }

  async hangupLeg(providerCallId: string): Promise<void> {
    const form = new URLSearchParams();
    form.set("Status", "completed");

    await this.postForm(
      `/2010-04-01/Accounts/${encodeURIComponent(this.config.accountSid)}/Calls/${encodeURIComponent(providerCallId)}.json`,
      form,
      { ignoreNotFound: true }
    );
  }

  async verifyWebhookSignature(
    request: Request,
    rawBody: string,
    publicBaseUrl: string
  ): Promise<boolean> {
    const sigHeader = request.headers.get("x-twilio-signature");
    const reqUrl = new URL(request.url);
    const canonicalUrl = `${stripTrailingSlashes(publicBaseUrl)}${reqUrl.pathname}${reqUrl.search}`;

    const formParams: Record<string, string> = {};
    const parsed = new URLSearchParams(rawBody);
    parsed.forEach((value, key) => {
      formParams[key] = value;
    });

    return verifyTwilioSignature(this.config.authToken, sigHeader, canonicalUrl, formParams);
  }

  async handleWebhook(
    subpath: string,
    request: Request,
    rawBody: string,
    context: {
      callId: string;
      publicBaseUrl: string;
      streamToken: string;
      handoffSummary?: string;
      isHandoffPending?: boolean;
      isCallEnded?: boolean;
    }
  ): Promise<WebhookResult> {
    const baseUrl = stripTrailingSlashes(context.publicBaseUrl);
    const reqUrl = new URL(request.url);
    const form = new URLSearchParams(rawBody);
    const action = subpath.replace(/^\/+|\/+$/g, "").split("/")[0] ?? "";
    const events: NormalizedCarrierEvent[] = [];

    if (action === "status") {
      const legParam = reqUrl.searchParams.get("leg");
      const leg: "callee" | "user" = legParam === "user" ? "user" : "callee";
      const providerCallId = form.get("CallSid") ?? "";
      const rawStatus = form.get("CallStatus") ?? "";
      const mapped = mapTwilioCallStatus(rawStatus);

      if (mapped) {
        const sipCode = form.get("SipResponseCode");
        events.push({
          kind: "call_status",
          callId: context.callId,
          leg,
          providerCallId,
          status: mapped,
          reason: sipCode || undefined,
        });
      }

      return {
        status: 200,
        contentType: "text/xml; charset=utf-8",
        body: '<?xml version="1.0" encoding="UTF-8"?><Response/>',
        events,
      };
    }

    if (action === "handoff-screen") {
      if (context.isCallEnded) {
        return {
          status: 200,
          contentType: "text/xml; charset=utf-8",
          body: '<?xml version="1.0" encoding="UTF-8"?><Response><Say>The call has already ended. Goodbye.</Say><Hangup/></Response>',
          events,
        };
      }
      const summary =
        context.handoffSummary?.trim() || "Incoming call handoff from your AI assistant";
      const gatherAction = `${baseUrl}/webhooks/twilio/handoff-gather/${encodeURIComponent(context.callId)}`;
      const twiml = [
        '<?xml version="1.0" encoding="UTF-8"?>',
        "<Response>",
        `  <Gather numDigits="1" timeout="15" action="${escapeXml(gatherAction)}">`,
        `    <Say>${escapeXml(summary)}. Press 1 to join the call.</Say>`,
        "  </Gather>",
        "  <Say>No key pressed. Goodbye.</Say>",
        "  <Hangup/>",
        "</Response>",
      ].join("\n");

      return {
        status: 200,
        contentType: "text/xml; charset=utf-8",
        body: twiml,
        events,
      };
    }

    if (action === "handoff-gather") {
      const digits = (form.get("Digits") ?? "").trim();
      const userProviderCallId = form.get("CallSid") ?? "";

      if (context.isCallEnded) {
        return {
          status: 200,
          contentType: "text/xml; charset=utf-8",
          body: '<?xml version="1.0" encoding="UTF-8"?><Response><Say>The call has already ended. Goodbye.</Say><Hangup/></Response>',
          events,
        };
      }

      if (digits === "1") {
        events.push({
          kind: "handoff_accepted",
          callId: context.callId,
          userProviderCallId,
        });

        const userLeftAction = `${baseUrl}/webhooks/twilio/user-left/${encodeURIComponent(context.callId)}`;
        const conferenceName = `operator-${context.callId}`;
        const twiml = [
          '<?xml version="1.0" encoding="UTF-8"?>',
          "<Response>",
          `  <Dial hangupOnStar="true" action="${escapeXml(userLeftAction)}">`,
          `    <Conference beep="false" waitUrl="" endConferenceOnExit="false" jitterBufferSize="small">${escapeXml(conferenceName)}</Conference>`,
          "  </Dial>",
          "</Response>",
        ].join("\n");

        return {
          status: 200,
          contentType: "text/xml; charset=utf-8",
          body: twiml,
          events,
        };
      }

      events.push({
        kind: "handoff_declined",
        callId: context.callId,
        userProviderCallId: userProviderCallId || undefined,
        reason: digits ? `pressed_${digits}` : "no_input",
      });

      const twiml = [
        '<?xml version="1.0" encoding="UTF-8"?>',
        "<Response>",
        "  <Say>Handoff canceled. Goodbye.</Say>",
        "  <Hangup/>",
        "</Response>",
      ].join("\n");

      return {
        status: 200,
        contentType: "text/xml; charset=utf-8",
        body: twiml,
        events,
      };
    }

    if (action === "user-left") {
      const digits = (form.get("Digits") ?? "").trim();
      const dialCallStatus = (form.get("DialCallStatus") ?? "").trim().toLowerCase();
      const callStatus = (form.get("CallStatus") ?? "").trim().toLowerCase();

      const reason: "hangup" | "star_key" | "completed" =
        digits === "*" || (dialCallStatus === "completed" && callStatus === "in-progress")
          ? "star_key"
          : "hangup";

      events.push({
        kind: "user_left_conference",
        callId: context.callId,
        reason,
      });

      return {
        status: 200,
        contentType: "text/xml; charset=utf-8",
        body: '<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>',
        events,
      };
    }

    if (action === "callee-left") {
      const reason =
        form.get("DialCallStatus") || form.get("CallStatus") || "completed";

      events.push({
        kind: "callee_left_conference",
        callId: context.callId,
        reason,
      });

      return {
        status: 200,
        contentType: "text/xml; charset=utf-8",
        body: '<?xml version="1.0" encoding="UTF-8"?><Response/>',
        events,
      };
    }

    return {
      status: 404,
      contentType: "text/xml; charset=utf-8",
      body: '<?xml version="1.0" encoding="UTF-8"?><Response/>',
      events,
    };
  }

  parseMediaMessage(raw: string): NormalizedMediaInbound | null {
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return null;
    }

    const event = typeof parsed.event === "string" ? parsed.event : "";
    if (event === "connected") {
      return { kind: "connected" };
    }

    if (event === "start") {
      const start = (parsed.start ?? {}) as Record<string, unknown>;
      const streamId =
        typeof parsed.streamSid === "string"
          ? parsed.streamSid
          : typeof start.streamSid === "string"
            ? start.streamSid
            : "";
      const providerCallId = typeof start.callSid === "string" ? start.callSid : undefined;
      const rawTracks = Array.isArray(start.tracks) ? start.tracks : [];
      const tracks: MediaTrack[] = rawTracks
        .filter((t): t is string => typeof t === "string")
        .map((t) => (t.startsWith("outbound") ? "outbound" : "inbound"));

      return {
        kind: "start",
        streamId,
        providerCallId,
        tracks: tracks.length > 0 ? tracks : ["inbound"],
      };
    }

    if (event === "media") {
      const media = (parsed.media ?? {}) as Record<string, unknown>;
      if (typeof media.payload !== "string") {
        return null;
      }
      const rawTrack = typeof media.track === "string" ? media.track : "inbound";
      const track: MediaTrack = rawTrack.startsWith("outbound") ? "outbound" : "inbound";

      let payloadMulaw: Uint8Array;
      try {
        payloadMulaw = fromBase64(media.payload);
      } catch {
        return null;
      }

      let timestampMs: number | undefined;
      if (typeof media.timestamp === "string" || typeof media.timestamp === "number") {
        const ts = Number(media.timestamp);
        if (Number.isFinite(ts)) {
          timestampMs = ts;
        }
      }

      return {
        kind: "audio",
        track,
        payloadMulaw,
        timestampMs,
      };
    }

    if (event === "mark") {
      const mark = (parsed.mark ?? {}) as Record<string, unknown>;
      const name = typeof mark.name === "string" ? mark.name : "";
      return { kind: "mark", name };
    }

    if (event === "dtmf") {
      const dtmf = (parsed.dtmf ?? {}) as Record<string, unknown>;
      const digit = typeof dtmf.digit === "string" ? dtmf.digit : "";
      return { kind: "dtmf", digit };
    }

    if (event === "stop") {
      const stop = (parsed.stop ?? {}) as Record<string, unknown>;
      const streamId =
        typeof parsed.streamSid === "string"
          ? parsed.streamSid
          : typeof stop.streamSid === "string"
            ? stop.streamSid
            : undefined;
      return { kind: "stop", streamId };
    }

    return null;
  }

  formatOutboundAudio(streamId: string, mulawBytes: Uint8Array): string {
    return JSON.stringify({
      event: "media",
      streamSid: streamId,
      media: {
        payload: toBase64(mulawBytes),
      },
    });
  }

  formatClearAudio(streamId: string): string {
    return JSON.stringify({
      event: "clear",
      streamSid: streamId,
    });
  }

  formatMark(streamId: string, name: string): string {
    return JSON.stringify({
      event: "mark",
      streamSid: streamId,
      mark: { name },
    });
  }

  formatOutboundDtmf(streamId: string, digits: string): string | null {
    if (this.config.dtmfMode === "inband") {
      return null;
    }
    return JSON.stringify({
      event: "dtmf",
      streamSid: streamId,
      dtmf: { digits },
    });
  }
}
