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
import { verifyTelnyxSignature } from "../security/telnyx-sig.js";

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

interface TelnyxClientState {
  callId: string;
  leg: "callee" | "user";
  summary?: string;
}

function stripTrailingSlashes(url: string): string {
  return url.replace(/\/+$/, "");
}

function encodeClientState(state: TelnyxClientState): string {
  return toBase64(textEncoder.encode(JSON.stringify(state)));
}

function decodeClientState(raw: unknown): TelnyxClientState | null {
  if (typeof raw !== "string" || !raw.trim()) {
    return null;
  }
  try {
    const json = textDecoder.decode(fromBase64(raw));
    const parsed = JSON.parse(json) as Record<string, unknown>;
    if (typeof parsed.callId !== "string") {
      return null;
    }
    const leg: "callee" | "user" = parsed.leg === "user" ? "user" : "callee";
    const summary = typeof parsed.summary === "string" ? parsed.summary : undefined;
    return { callId: parsed.callId, leg, summary };
  } catch {
    return null;
  }
}

function mapTelnyxHangupCause(
  cause: string | undefined
): "completed" | "busy" | "no_answer" | "failed" | "canceled" {
  switch ((cause ?? "").trim().toLowerCase()) {
    case "user_busy":
    case "busy":
      return "busy";
    case "no_answer":
    case "timeout":
    case "recovery_on_timer_expire":
      return "no_answer";
    case "originator_cancel":
    case "canceled":
      return "canceled";
    case "call_rejected":
    case "unallocated_number":
    case "service_unavailable":
    case "network_out_of_order":
    case "error":
      return "failed";
    default:
      return "completed";
  }
}

export async function requestTelnyxNumberVerification(
  params: {
    apiKey: string;
    apiBaseUrl?: string;
    phoneNumber: string;
    method?: "sms" | "call" | "dtmf";
  },
  fetchFn: typeof fetch = fetch
): Promise<{ phoneNumber: string; method: string; status: string }> {
  const apiBase = stripTrailingSlashes(params.apiBaseUrl ?? "https://api.telnyx.com");
  const url = `${apiBase}/v2/verified_numbers`;
  const method = params.method ?? "call";

  const response = await fetchFn(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${params.apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      phone_number: params.phoneNumber,
      verification_method: method,
    }),
  });

  const text = await response.text();
  let json: Record<string, unknown> = {};
  try {
    json = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    json = {};
  }

  if (!response.ok) {
    const errors = Array.isArray(json.errors) ? json.errors : [];
    const firstErr = (errors[0] ?? {}) as Record<string, unknown>;
    const detail =
      typeof firstErr.detail === "string"
        ? firstErr.detail
        : typeof firstErr.title === "string"
          ? firstErr.title
          : text || `HTTP ${response.status}`;
    throw new Error(`Telnyx number verification failed (${response.status}): ${detail}`);
  }

  const data = (json.data ?? json) as Record<string, unknown>;
  const phoneNumber =
    typeof data.phone_number === "string" ? data.phone_number : params.phoneNumber;
  const resolvedMethod =
    typeof data.verification_method === "string" ? data.verification_method : method;
  const status = typeof data.status === "string" ? data.status : "verification_sent";

  return {
    phoneNumber,
    method: resolvedMethod,
    status,
  };
}

export async function confirmTelnyxNumberVerification(
  params: {
    apiKey: string;
    apiBaseUrl?: string;
    phoneNumber: string;
    verificationCode: string;
  },
  fetchFn: typeof fetch = (input, init) => fetch(input, init)
): Promise<{ phoneNumber: string; verified: boolean }> {
  const apiBase = stripTrailingSlashes(params.apiBaseUrl ?? "https://api.telnyx.com");
  const url = `${apiBase}/v2/verified_numbers/${encodeURIComponent(params.phoneNumber)}/actions/verify`;

  const response = await fetchFn(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${params.apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      verification_code: params.verificationCode.trim(),
    }),
  });

  const text = await response.text();
  if (!response.ok) {
    throw new Error(`Telnyx verification code check failed (${response.status}): ${text}`);
  }
  return { phoneNumber: params.phoneNumber, verified: true };
}

export class TelnyxCarrier implements CarrierAdapter {
  readonly name = "telnyx" as const;

  constructor(
    private readonly config: NonNullable<OperatorConfig["telnyx"]>,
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

  private async postJson(
    path: string,
    body: Record<string, unknown>,
    options?: { ignoreNotFound?: boolean }
  ): Promise<Record<string, unknown>> {
    const apiBase = stripTrailingSlashes(this.config.apiBaseUrl);
    const url = `${apiBase}${path}`;

    const response = await this.fetchFn(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.config.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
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
      const errors = Array.isArray(json.errors) ? json.errors : [];
      const firstErr = (errors[0] ?? {}) as Record<string, unknown>;
      const detail =
        typeof firstErr.detail === "string"
          ? firstErr.detail
          : typeof firstErr.title === "string"
            ? firstErr.title
            : text || `HTTP ${response.status}`;
      throw new Error(`Telnyx API error (${response.status}) on ${path}: ${detail}`);
    }

    return json;
  }

  async dialCallee(params: DialLegParams): Promise<DialLegResult> {
    const baseUrl = stripTrailingSlashes(params.publicBaseUrl);
    const streamUrl = this.wsUrl(baseUrl, params.callId, "agent", params.streamToken);

    const result = await this.postJson("/v2/calls", {
      connection_id: this.config.connectionId,
      to: params.to,
      from: params.from,
      webhook_url: `${baseUrl}/webhooks/telnyx/events/${encodeURIComponent(params.callId)}`,
      stream_url: streamUrl,
      stream_track: "both_tracks",
      stream_bidirectional_mode: "rtp",
      stream_bidirectional_codec: "PCMU",
      ...(params.maxDurationS !== undefined
        ? { time_limit_secs: Math.max(60, Math.min(14400, Math.floor(params.maxDurationS))) }
        : {}),
      client_state: encodeClientState({ callId: params.callId, leg: "callee" }),
    });

    const data = (result.data ?? {}) as Record<string, unknown>;
    const callControlId = typeof data.call_control_id === "string" ? data.call_control_id : "";
    if (!callControlId) {
      throw new Error("Telnyx dialCallee response missing data.call_control_id.");
    }
    return { providerCallId: callControlId };
  }

  async dialUserForHandoff(params: HandoffDialParams): Promise<HandoffDialResult> {
    const baseUrl = stripTrailingSlashes(params.publicBaseUrl);

    const result = await this.postJson("/v2/calls", {
      connection_id: this.config.connectionId,
      to: params.userPhone,
      from: params.from,
      webhook_url: `${baseUrl}/webhooks/telnyx/events/${encodeURIComponent(params.callId)}`,
      timeout_secs: 25,
      client_state: encodeClientState({
        callId: params.callId,
        leg: "user",
        summary: params.summary,
      }),
    });

    const data = (result.data ?? {}) as Record<string, unknown>;
    const callControlId = typeof data.call_control_id === "string" ? data.call_control_id : "";
    if (!callControlId) {
      throw new Error("Telnyx dialUserForHandoff response missing data.call_control_id.");
    }
    return { userProviderCallId: callControlId };
  }

  async bridgeCalleeToConference(
    params: BridgeToConferenceParams
  ): Promise<BridgeToConferenceResult> {
    const conferenceName = `operator-${params.callId}`;

    const confResult = await this.postJson("/v2/conferences", {
      call_control_id: params.calleeProviderCallId,
      name: conferenceName,
      beep_enabled: "never",
    });

    const confData = (confResult.data ?? {}) as Record<string, unknown>;
    const conferenceId =
      typeof confData.id === "string" && confData.id ? confData.id : conferenceName;

    await this.postJson(`/v2/conferences/${encodeURIComponent(conferenceId)}/actions/join`, {
      call_control_id: params.userProviderCallId,
      end_conference_on_exit: false,
      soft_end_conference_on_exit: false,
    });

    return { conferenceId };
  }

  async reclaimCalleeFromConference(params: ReclaimCallParams): Promise<void> {
    if (params.conferenceId) {
      await this.postJson(
        `/v2/conferences/${encodeURIComponent(params.conferenceId)}/actions/leave`,
        {
          call_control_id: params.calleeProviderCallId,
        },
        { ignoreNotFound: true }
      );
    }

    const baseUrl = stripTrailingSlashes(params.publicBaseUrl);
    const agentStreamUrl = this.wsUrl(baseUrl, params.callId, "agent", params.streamToken);

    // Best-effort stop of any existing stream first so Telnyx's 1-stream-per-call limit
    // does not reject the new bidirectional agent stream.
    await this.postJson(
      `/v2/calls/${encodeURIComponent(params.calleeProviderCallId)}/actions/streaming_stop`,
      {},
      { ignoreNotFound: true }
    ).catch(() => undefined);

    await this.postJson(
      `/v2/calls/${encodeURIComponent(params.calleeProviderCallId)}/actions/streaming_start`,
      {
        stream_url: agentStreamUrl,
        stream_track: "both_tracks",
        stream_bidirectional_mode: "rtp",
        stream_bidirectional_codec: "PCMU",
      }
    );

    if (params.userProviderCallId) {
      try {
        await this.hangupLeg(params.userProviderCallId);
      } catch {
        // Best-effort cleanup when user leg has already disconnected.
      }
    }
  }

  async sendDtmfRest(providerCallId: string, digits: string): Promise<boolean> {
    await this.postJson(`/v2/calls/${encodeURIComponent(providerCallId)}/actions/send_dtmf`, {
      digits,
      duration_millis: 160,
    });
    return true;
  }

  async hangupLeg(providerCallId: string): Promise<void> {
    await this.postJson(
      `/v2/calls/${encodeURIComponent(providerCallId)}/actions/hangup`,
      {},
      { ignoreNotFound: true }
    );
  }

  async verifyWebhookSignature(
    request: Request,
    rawBody: string,
    _publicBaseUrl: string
  ): Promise<boolean> {
    if (!this.config.publicKey) {
      return false;
    }
    const sigHeader = request.headers.get("telnyx-signature-ed25519");
    const tsHeader = request.headers.get("telnyx-timestamp");
    return verifyTelnyxSignature(this.config.publicKey, sigHeader, tsHeader, rawBody);
  }

  async handleWebhook(
    _subpath: string,
    _request: Request,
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
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(rawBody) as Record<string, unknown>;
    } catch {
      return {
        status: 400,
        contentType: "application/json",
        body: JSON.stringify({ error: "Invalid JSON payload" }),
        events: [],
      };
    }

    const data = (parsed.data ?? {}) as Record<string, unknown>;
    const eventType = typeof data.event_type === "string" ? data.event_type : "";
    const payload = (data.payload ?? {}) as Record<string, unknown>;
    const clientState = decodeClientState(payload.client_state);

    const callId = clientState?.callId || context.callId;
    const leg: "callee" | "user" = clientState?.leg === "user" ? "user" : "callee";
    const providerCallId =
      typeof payload.call_control_id === "string" ? payload.call_control_id : "";

    const events: NormalizedCarrierEvent[] = [];

    if (eventType === "call.initiated") {
      events.push({
        kind: "call_status",
        callId,
        leg,
        providerCallId,
        status: "initiated",
      });
    } else if (eventType === "call.ringing") {
      events.push({
        kind: "call_status",
        callId,
        leg,
        providerCallId,
        status: "ringing",
      });
    } else if (eventType === "call.answered") {
      events.push({
        kind: "call_status",
        callId,
        leg,
        providerCallId,
        status: "answered",
      });

      if (leg === "user" && providerCallId && context.isHandoffPending !== false && !context.isCallEnded) {
        const summary =
          clientState?.summary?.trim() ||
          context.handoffSummary?.trim() ||
          "Incoming call handoff from your AI assistant";
        await this.postJson(
          `/v2/calls/${encodeURIComponent(providerCallId)}/actions/gather_using_speak`,
          {
            payload: `${summary}. Press 1 to join the call.`,
            voice: "female",
            language: "en-US",
            minimum_digits: 1,
            maximum_digits: 1,
            timeout_millis: 15000,
            valid_digits: "0123456789*#",
            client_state: encodeClientState({ callId, leg: "user", summary }),
          }
        );
      } else if (leg === "user" && providerCallId && context.isCallEnded) {
        await this.hangupLeg(providerCallId).catch(() => undefined);
      }
    } else if (eventType === "call.hangup") {
      const hangupCause =
        typeof payload.hangup_cause === "string" ? payload.hangup_cause : undefined;
      events.push({
        kind: "call_status",
        callId,
        leg,
        providerCallId,
        status: mapTelnyxHangupCause(hangupCause),
        reason: hangupCause,
      });
    } else if (eventType === "call.gather.ended") {
      const digits = typeof payload.digits === "string" ? payload.digits.trim() : "";
      const gatherStatus = typeof payload.status === "string" ? payload.status : "";

      if (digits === "1") {
        events.push({
          kind: "handoff_accepted",
          callId,
          userProviderCallId: providerCallId,
        });
      } else {
        events.push({
          kind: "handoff_declined",
          callId,
          userProviderCallId: providerCallId || undefined,
          reason: digits ? `pressed_${digits}` : gatherStatus || "no_input",
        });
      }
    } else if (eventType === "call.dtmf.received") {
      const digit = typeof payload.digit === "string" ? payload.digit.trim() : "";
      if (leg === "user" && digit === "*") {
        events.push({
          kind: "user_left_conference",
          callId,
          reason: "star_key",
        });
        if (providerCallId) {
          await this.hangupLeg(providerCallId).catch(() => undefined);
        }
      }
    } else if (eventType === "conference.participant.left") {
      if (leg === "user") {
        events.push({
          kind: "user_left_conference",
          callId,
          reason: "hangup",
        });
      } else {
        const reason = typeof payload.reason === "string" ? payload.reason : "left";
        events.push({
          kind: "callee_left_conference",
          callId,
          reason,
        });
      }
    } else if (eventType === "streaming.stopped") {
      events.push({
        kind: "streaming_stopped",
        callId,
        providerCallId,
      });
    }

    return {
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ received: true }),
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
        typeof parsed.stream_id === "string"
          ? parsed.stream_id
          : typeof start.stream_id === "string"
            ? start.stream_id
            : "";
      const providerCallId =
        typeof start.call_control_id === "string" ? start.call_control_id : undefined;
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
        typeof parsed.stream_id === "string"
          ? parsed.stream_id
          : typeof stop.stream_id === "string"
            ? stop.stream_id
            : undefined;
      return { kind: "stop", streamId };
    }

    return null;
  }

  formatOutboundAudio(streamId: string, mulawBytes: Uint8Array): string {
    return JSON.stringify({
      event: "media",
      stream_id: streamId,
      media: {
        payload: toBase64(mulawBytes),
      },
    });
  }

  formatClearAudio(streamId: string): string {
    return JSON.stringify({
      event: "clear",
      stream_id: streamId,
    });
  }

  formatMark(streamId: string, name: string): string {
    return JSON.stringify({
      event: "mark",
      stream_id: streamId,
      mark: { name },
    });
  }

  formatOutboundDtmf(_streamId: string, _digits: string): string | null {
    return null;
  }
}
