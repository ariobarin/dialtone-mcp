import { describe, expect, it, vi } from "vitest";
import {
  TwilioCarrier,
  escapeXml,
  requestTwilioCallerIdVerification,
} from "../../src/carriers/twilio.js";
import {
  TelnyxCarrier,
  requestTelnyxNumberVerification,
} from "../../src/carriers/telnyx.js";
import { toBase64 } from "../../src/security/auth.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function encodeClientState(state: { callId: string; leg: "callee" | "user"; summary?: string }): string {
  return toBase64(new TextEncoder().encode(JSON.stringify(state)));
}

describe("TwilioCarrier and helpers", () => {
  const twilioConfig = {
    accountSid: "AC_TEST_SID",
    authToken: "test_auth_token",
    apiBaseUrl: "https://api.twilio.test",
    dtmfMode: "websocket" as const,
  };

  it("escapes XML special characters", () => {
    expect(escapeXml(`Tom & Jerry <"cat"> 'mouse'`)).toBe(
      "Tom &amp; Jerry &lt;&quot;cat&quot;&gt; &apos;mouse&apos;"
    );
  });

  it("dials callee with TwiML Stream URL, token Parameter, and repeated StatusCallbackEvent fields", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse({ sid: "CA_CALLEE_1" }));
    const carrier = new TwilioCarrier(twilioConfig, fetchMock);

    const result = await carrier.dialCallee({
      callId: "call_123",
      to: "+14155551234",
      from: "+14155550100",
      publicBaseUrl: "https://dialtone.example.com/",
      streamToken: "agent.1700.sig_tok",
    });

    expect(result).toEqual({ providerCallId: "CA_CALLEE_1" });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("https://api.twilio.test/2010-04-01/Accounts/AC_TEST_SID/Calls.json");
    expect(init?.method).toBe("POST");

    const form = new URLSearchParams(String(init?.body));
    expect(form.get("To")).toBe("+14155551234");
    expect(form.get("From")).toBe("+14155550100");
    expect(form.get("StatusCallback")).toBe(
      "https://dialtone.example.com/webhooks/twilio/status/call_123?leg=callee"
    );
    expect(form.get("StatusCallbackMethod")).toBe("POST");
    expect(form.getAll("StatusCallbackEvent")).toEqual([
      "initiated",
      "ringing",
      "answered",
      "completed",
    ]);

    const twiml = form.get("Twiml") ?? "";
    expect(twiml).toContain(
      '<Stream url="wss://dialtone.example.com/ws/media/call_123/agent/agent.1700.sig_tok">'
    );
    expect(twiml).toContain('<Parameter name="callId" value="call_123" />');
    expect(twiml).toContain('<Parameter name="role" value="agent" />');
    expect(twiml).toContain('<Parameter name="token" value="agent.1700.sig_tok" />');
  });

  it("dials user for handoff screening", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse({ sid: "CA_USER_1" }));
    const carrier = new TwilioCarrier(twilioConfig, fetchMock);

    const result = await carrier.dialUserForHandoff({
      callId: "call_123",
      calleeProviderCallId: "CA_CALLEE_1",
      userPhone: "+14155559999",
      from: "+14155550100",
      summary: "Billing agent is ready",
      publicBaseUrl: "https://dialtone.example.com",
      streamToken: "monitor.1700.sig",
    });

    expect(result).toEqual({ userProviderCallId: "CA_USER_1" });
    const [, init] = fetchMock.mock.calls[0]!;
    const form = new URLSearchParams(String(init?.body));
    expect(form.get("To")).toBe("+14155559999");
    expect(form.get("From")).toBe("+14155550100");
    expect(form.get("Url")).toBe(
      "https://dialtone.example.com/webhooks/twilio/handoff-screen/call_123"
    );
    expect(form.get("StatusCallback")).toBe(
      "https://dialtone.example.com/webhooks/twilio/status/call_123?leg=user"
    );
    expect(form.get("Timeout")).toBe("25");
  });

  it("bridges callee to conference with both_tracks monitor stream and low-latency conference settings", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse({ sid: "CA_CALLEE_1" }));
    const carrier = new TwilioCarrier(twilioConfig, fetchMock);

    const result = await carrier.bridgeCalleeToConference({
      callId: "call_123",
      calleeProviderCallId: "CA_CALLEE_1",
      userProviderCallId: "CA_USER_1",
      publicBaseUrl: "https://dialtone.example.com",
      streamToken: "monitor.1700.sig",
    });

    expect(result).toEqual({ conferenceId: "dialtone-call_123" });
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("https://api.twilio.test/2010-04-01/Accounts/AC_TEST_SID/Calls/CA_CALLEE_1.json");

    const twiml = new URLSearchParams(String(init?.body)).get("Twiml") ?? "";
    expect(twiml).toContain('track="both_tracks"');
    expect(twiml).toContain(
      'url="wss://dialtone.example.com/ws/media/call_123/monitor/monitor.1700.sig"'
    );
    expect(twiml).toContain('endConferenceOnExit="false"');
    expect(twiml).toContain('jitterBufferSize="small"');
    expect(twiml).toContain(">dialtone-call_123</Conference>");
    expect(twiml).toContain(
      'action="https://dialtone.example.com/webhooks/twilio/callee-left/call_123"'
    );
  });

  it("reclaims callee from conference back to agent stream and hangs up user leg", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ sid: "CA_CALLEE_1" }))
      .mockResolvedValueOnce(jsonResponse({ sid: "CA_USER_1", status: "completed" }));
    const carrier = new TwilioCarrier(twilioConfig, fetchMock);

    await carrier.reclaimCalleeFromConference({
      callId: "call_123",
      calleeProviderCallId: "CA_CALLEE_1",
      userProviderCallId: "CA_USER_1",
      publicBaseUrl: "https://dialtone.example.com",
      streamToken: "agent.1800.sig",
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [calleeUrl, calleeInit] = fetchMock.mock.calls[0]!;
    expect(calleeUrl).toBe(
      "https://api.twilio.test/2010-04-01/Accounts/AC_TEST_SID/Calls/CA_CALLEE_1.json"
    );
    const twiml = new URLSearchParams(String(calleeInit?.body)).get("Twiml") ?? "";
    expect(twiml).toContain('<Stop><Stream name="monitor" /></Stop>');
    expect(twiml).toContain(
      '<Stream url="wss://dialtone.example.com/ws/media/call_123/agent/agent.1800.sig">'
    );

    const [userUrl, userInit] = fetchMock.mock.calls[1]!;
    expect(userUrl).toBe(
      "https://api.twilio.test/2010-04-01/Accounts/AC_TEST_SID/Calls/CA_USER_1.json"
    );
    expect(new URLSearchParams(String(userInit?.body)).get("Status")).toBe("completed");
  });

  it("handles Twilio webhooks for status, handoff-screen, handoff-gather, user-left, and callee-left", async () => {
    const carrier = new TwilioCarrier(twilioConfig, vi.fn<typeof fetch>());
    const baseContext = {
      callId: "call_123",
      publicBaseUrl: "https://dialtone.example.com",
      streamToken: "agent.1.sig",
      handoffSummary: "Support & billing rep ready",
    };

    // status webhook
    const statusRes = await carrier.handleWebhook(
      "status",
      new Request("https://dialtone.example.com/webhooks/twilio/status/call_123?leg=callee", {
        method: "POST",
      }),
      "CallSid=CA_CALLEE_1&CallStatus=in-progress&SipResponseCode=200",
      baseContext
    );
    expect(statusRes.status).toBe(200);
    expect(statusRes.events).toEqual([
      {
        kind: "call_status",
        callId: "call_123",
        leg: "callee",
        providerCallId: "CA_CALLEE_1",
        status: "answered",
        reason: "200",
      },
    ]);

    // handoff-screen webhook
    const screenRes = await carrier.handleWebhook(
      "handoff-screen",
      new Request("https://dialtone.example.com/webhooks/twilio/handoff-screen/call_123", {
        method: "POST",
      }),
      "",
      baseContext
    );
    expect(screenRes.status).toBe(200);
    expect(screenRes.body).toContain("Support &amp; billing rep ready. Press 1 to join the call.");
    expect(screenRes.body).toContain(
      'action="https://dialtone.example.com/webhooks/twilio/handoff-gather/call_123"'
    );

    // handoff-gather: press 1 accepts and joins conference
    const acceptRes = await carrier.handleWebhook(
      "handoff-gather",
      new Request("https://dialtone.example.com/webhooks/twilio/handoff-gather/call_123", {
        method: "POST",
      }),
      "Digits=1&CallSid=CA_USER_1",
      baseContext
    );
    expect(acceptRes.status).toBe(200);
    expect(acceptRes.events).toEqual([
      { kind: "handoff_accepted", callId: "call_123", userProviderCallId: "CA_USER_1" },
    ]);
    expect(acceptRes.body).toContain('hangupOnStar="true"');
    expect(acceptRes.body).toContain(">dialtone-call_123</Conference>");

    // handoff-gather: press 2 declines
    const declineRes = await carrier.handleWebhook(
      "handoff-gather",
      new Request("https://dialtone.example.com/webhooks/twilio/handoff-gather/call_123", {
        method: "POST",
      }),
      "Digits=2&CallSid=CA_USER_1",
      baseContext
    );
    expect(declineRes.status).toBe(200);
    expect(declineRes.events).toEqual([
      {
        kind: "handoff_declined",
        callId: "call_123",
        userProviderCallId: "CA_USER_1",
        reason: "pressed_2",
      },
    ]);
    expect(declineRes.body).toContain("<Hangup/>");

    // user-left via star key vs hangup
    const starRes = await carrier.handleWebhook(
      "user-left",
      new Request("https://dialtone.example.com/webhooks/twilio/user-left/call_123", {
        method: "POST",
      }),
      "Digits=*&DialCallStatus=completed&CallStatus=in-progress",
      baseContext
    );
    expect(starRes.events).toEqual([
      { kind: "user_left_conference", callId: "call_123", reason: "star_key" },
    ]);

    const hangupRes = await carrier.handleWebhook(
      "user-left",
      new Request("https://dialtone.example.com/webhooks/twilio/user-left/call_123", {
        method: "POST",
      }),
      "DialCallStatus=completed&CallStatus=completed",
      baseContext
    );
    expect(hangupRes.events).toEqual([
      { kind: "user_left_conference", callId: "call_123", reason: "hangup" },
    ]);

    // callee-left
    const calleeLeftRes = await carrier.handleWebhook(
      "callee-left",
      new Request("https://dialtone.example.com/webhooks/twilio/callee-left/call_123", {
        method: "POST",
      }),
      "DialCallStatus=completed",
      baseContext
    );
    expect(calleeLeftRes.events).toEqual([
      { kind: "callee_left_conference", callId: "call_123", reason: "completed" },
    ]);
  });

  it("parses Twilio media WebSocket messages and formats outbound DTMF by mode", () => {
    const wsCarrier = new TwilioCarrier({ ...twilioConfig, dtmfMode: "websocket" });
    const inbandCarrier = new TwilioCarrier({ ...twilioConfig, dtmfMode: "inband" });

    expect(wsCarrier.parseMediaMessage(JSON.stringify({ event: "connected" }))).toEqual({
      kind: "connected",
    });

    expect(
      wsCarrier.parseMediaMessage(
        JSON.stringify({
          event: "start",
          streamSid: "MZ123",
          start: { callSid: "CA999", tracks: ["inbound", "outbound_track"] },
        })
      )
    ).toEqual({
      kind: "start",
      streamId: "MZ123",
      providerCallId: "CA999",
      tracks: ["inbound", "outbound"],
    });

    const samplePayload = new Uint8Array([0xff, 0x80, 0x00]);
    expect(
      wsCarrier.parseMediaMessage(
        JSON.stringify({
          event: "media",
          media: {
            track: "outbound",
            payload: toBase64(samplePayload),
            timestamp: "420",
          },
        })
      )
    ).toEqual({
      kind: "audio",
      track: "outbound",
      payloadMulaw: samplePayload,
      timestampMs: 420,
    });

    expect(
      wsCarrier.parseMediaMessage(JSON.stringify({ event: "mark", mark: { name: "utt_1" } }))
    ).toEqual({ kind: "mark", name: "utt_1" });

    expect(
      wsCarrier.parseMediaMessage(JSON.stringify({ event: "dtmf", dtmf: { digit: "5" } }))
    ).toEqual({ kind: "dtmf", digit: "5" });

    expect(
      wsCarrier.parseMediaMessage(JSON.stringify({ event: "stop", streamSid: "MZ123" }))
    ).toEqual({ kind: "stop", streamId: "MZ123" });

    expect(wsCarrier.parseMediaMessage("not json")).toBeNull();

    // Outbound DTMF formatting depends on dtmfMode
    expect(wsCarrier.formatOutboundDtmf("MZ123", "123#")).toBe(
      JSON.stringify({ event: "dtmf", streamSid: "MZ123", dtmf: { digits: "123#" } })
    );
    expect(inbandCarrier.formatOutboundDtmf("MZ123", "123#")).toBeNull();
  });

  it("requests Twilio caller ID verification via OutgoingCallerIds API", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      jsonResponse({
        validation_code: 482910,
        call_sid: "CA_VERIFY_1",
        phone_number: "+14155550100",
      })
    );

    const res = await requestTwilioCallerIdVerification(
      {
        accountSid: "AC_TEST",
        authToken: "secret",
        apiBaseUrl: "https://api.twilio.test",
        phoneNumber: "+14155550100",
        friendlyName: "Dialtone Caller",
      },
      fetchMock
    );

    expect(res).toEqual({
      validationCode: "482910",
      callSid: "CA_VERIFY_1",
      phoneNumber: "+14155550100",
    });

    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("https://api.twilio.test/2010-04-01/Accounts/AC_TEST/OutgoingCallerIds.json");
    const form = new URLSearchParams(String(init?.body));
    expect(form.get("PhoneNumber")).toBe("+14155550100");
    expect(form.get("FriendlyName")).toBe("Dialtone Caller");
  });
});

describe("TelnyxCarrier and helpers", () => {
  const telnyxConfig = {
    apiKey: "KEY_TELNYX_TEST",
    connectionId: "conn_12345",
    apiBaseUrl: "https://api.telnyx.test",
  };

  it("dials callee with RTP PCMU bidirectional streaming parameters", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(jsonResponse({ data: { call_control_id: "v3:callee_1" } }));
    const carrier = new TelnyxCarrier(telnyxConfig, fetchMock);

    const result = await carrier.dialCallee({
      callId: "call_789",
      to: "+14155551234",
      from: "+14155550100",
      publicBaseUrl: "https://dialtone.example.com",
      streamToken: "agent.1700.sig",
    });

    expect(result).toEqual({ providerCallId: "v3:callee_1" });
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("https://api.telnyx.test/v2/calls");
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    expect(body.connection_id).toBe("conn_12345");
    expect(body.stream_url).toBe(
      "wss://dialtone.example.com/ws/media/call_789/agent/agent.1700.sig"
    );
    expect(body.stream_track).toBe("both_tracks");
    expect(body.stream_bidirectional_mode).toBe("rtp");
    expect(body.stream_bidirectional_codec).toBe("PCMU");
  });

  it("dials user for handoff, bridges to conference, reclaims callee, and sends REST DTMF", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ data: { call_control_id: "v3:user_1" } }))
      .mockResolvedValueOnce(jsonResponse({ data: { id: "conf_real_id" } }))
      .mockResolvedValueOnce(jsonResponse({ data: { result: "ok" } }))
      .mockResolvedValueOnce(jsonResponse({ data: { result: "ok" } }))
      .mockResolvedValueOnce(jsonResponse({ data: { result: "ok" } }))
      .mockResolvedValueOnce(jsonResponse({ data: { result: "ok" } }))
      .mockResolvedValueOnce(jsonResponse({ data: { result: "ok" } }))
      .mockResolvedValueOnce(jsonResponse({ data: { result: "ok" } }));

    const carrier = new TelnyxCarrier(telnyxConfig, fetchMock);

    // 1. dialUserForHandoff
    const handoff = await carrier.dialUserForHandoff({
      callId: "call_789",
      calleeProviderCallId: "v3:callee_1",
      userPhone: "+14155559999",
      from: "+14155550100",
      summary: "Agent ready",
      publicBaseUrl: "https://dialtone.example.com",
      streamToken: "monitor.1.sig",
    });
    expect(handoff).toEqual({ userProviderCallId: "v3:user_1" });
    const handoffBody = JSON.parse(String(fetchMock.mock.calls[0]![1]?.body)) as Record<
      string,
      unknown
    >;
    expect(handoffBody.timeout_secs).toBe(25);
    expect(handoffBody.to).toBe("+14155559999");

    // 2. bridgeCalleeToConference
    const bridge = await carrier.bridgeCalleeToConference({
      callId: "call_789",
      calleeProviderCallId: "v3:callee_1",
      userProviderCallId: "v3:user_1",
      publicBaseUrl: "https://dialtone.example.com",
      streamToken: "monitor.1.sig",
    });
    expect(bridge).toEqual({ conferenceId: "conf_real_id" });
    expect(fetchMock.mock.calls[1]![0]).toBe("https://api.telnyx.test/v2/conferences");
    expect(fetchMock.mock.calls[2]![0]).toBe(
      "https://api.telnyx.test/v2/conferences/conf_real_id/actions/join"
    );
    const joinBody = JSON.parse(String(fetchMock.mock.calls[2]![1]?.body)) as Record<
      string,
      unknown
    >;
    expect(joinBody.call_control_id).toBe("v3:user_1");
    expect(joinBody.end_conference_on_exit).toBe(false);

    // 3. reclaimCalleeFromConference
    await carrier.reclaimCalleeFromConference({
      callId: "call_789",
      calleeProviderCallId: "v3:callee_1",
      userProviderCallId: "v3:user_1",
      conferenceId: "conf_real_id",
      publicBaseUrl: "https://dialtone.example.com",
      streamToken: "agent.2.sig",
    });
    expect(fetchMock.mock.calls[3]![0]).toBe(
      "https://api.telnyx.test/v2/conferences/conf_real_id/actions/leave"
    );
    expect(fetchMock.mock.calls[4]![0]).toBe(
      "https://api.telnyx.test/v2/calls/v3%3Acallee_1/actions/streaming_stop"
    );
    expect(fetchMock.mock.calls[5]![0]).toBe(
      "https://api.telnyx.test/v2/calls/v3%3Acallee_1/actions/streaming_start"
    );
    const restartBody = JSON.parse(String(fetchMock.mock.calls[5]![1]?.body)) as Record<
      string,
      unknown
    >;
    expect(restartBody.stream_bidirectional_mode).toBe("rtp");
    expect(restartBody.stream_bidirectional_codec).toBe("PCMU");
    expect(fetchMock.mock.calls[6]![0]).toBe(
      "https://api.telnyx.test/v2/calls/v3%3Auser_1/actions/hangup"
    );

    // 4. sendDtmfRest
    const dtmfOk = await carrier.sendDtmfRest("v3:callee_1", "5#");
    expect(dtmfOk).toBe(true);
    expect(fetchMock.mock.calls[7]![0]).toBe(
      "https://api.telnyx.test/v2/calls/v3%3Acallee_1/actions/send_dtmf"
    );
    const dtmfBody = JSON.parse(String(fetchMock.mock.calls[7]![1]?.body)) as Record<
      string,
      unknown
    >;
    expect(dtmfBody).toEqual({ digits: "5#", duration_millis: 160 });
  });

  it("handles Telnyx webhooks including user call.answered auto-gather, gather results, conference left, and streaming.stopped", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse({ data: { result: "ok" } }));
    const carrier = new TelnyxCarrier(telnyxConfig, fetchMock);
    const req = new Request("https://dialtone.example.com/webhooks/telnyx/events/call_789", {
      method: "POST",
    });
    const ctx = {
      callId: "call_789",
      publicBaseUrl: "https://dialtone.example.com",
      streamToken: "agent.1.sig",
    };

    // call.answered on user leg auto-issues gather_using_speak
    const answeredRes = await carrier.handleWebhook(
      "events",
      req,
      JSON.stringify({
        data: {
          event_type: "call.answered",
          payload: {
            call_control_id: "v3:user_1",
            client_state: encodeClientState({
              callId: "call_789",
              leg: "user",
              summary: "Doctor office receptionist is on the line",
            }),
          },
        },
      }),
      ctx
    );
    expect(answeredRes.status).toBe(200);
    expect(answeredRes.events).toEqual([
      {
        kind: "call_status",
        callId: "call_789",
        leg: "user",
        providerCallId: "v3:user_1",
        status: "answered",
      },
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]![0]).toBe(
      "https://api.telnyx.test/v2/calls/v3%3Auser_1/actions/gather_using_speak"
    );
    const gatherBody = JSON.parse(String(fetchMock.mock.calls[0]![1]?.body)) as Record<
      string,
      unknown
    >;
    expect(gatherBody.payload).toBe(
      "Doctor office receptionist is on the line. Press 1 to join the call."
    );

    // call.gather.ended press 1 -> handoff_accepted
    const gatherAccept = await carrier.handleWebhook(
      "events",
      req,
      JSON.stringify({
        data: {
          event_type: "call.gather.ended",
          payload: {
            call_control_id: "v3:user_1",
            digits: "1",
            status: "valid",
            client_state: encodeClientState({ callId: "call_789", leg: "user" }),
          },
        },
      }),
      ctx
    );
    expect(gatherAccept.events).toEqual([
      { kind: "handoff_accepted", callId: "call_789", userProviderCallId: "v3:user_1" },
    ]);

    // call.gather.ended press 2 -> handoff_declined
    const gatherDecline = await carrier.handleWebhook(
      "events",
      req,
      JSON.stringify({
        data: {
          event_type: "call.gather.ended",
          payload: {
            call_control_id: "v3:user_1",
            digits: "2",
            status: "valid",
            client_state: encodeClientState({ callId: "call_789", leg: "user" }),
          },
        },
      }),
      ctx
    );
    expect(gatherDecline.events).toEqual([
      {
        kind: "handoff_declined",
        callId: "call_789",
        userProviderCallId: "v3:user_1",
        reason: "pressed_2",
      },
    ]);

    // conference.participant.left for user vs callee
    const userLeft = await carrier.handleWebhook(
      "events",
      req,
      JSON.stringify({
        data: {
          event_type: "conference.participant.left",
          payload: {
            call_control_id: "v3:user_1",
            client_state: encodeClientState({ callId: "call_789", leg: "user" }),
          },
        },
      }),
      ctx
    );
    expect(userLeft.events).toEqual([
      { kind: "user_left_conference", callId: "call_789", reason: "hangup" },
    ]);

    const calleeLeft = await carrier.handleWebhook(
      "events",
      req,
      JSON.stringify({
        data: {
          event_type: "conference.participant.left",
          payload: {
            call_control_id: "v3:callee_1",
            reason: "call_ended",
            client_state: encodeClientState({ callId: "call_789", leg: "callee" }),
          },
        },
      }),
      ctx
    );
    expect(calleeLeft.events).toEqual([
      { kind: "callee_left_conference", callId: "call_789", reason: "call_ended" },
    ]);

    // streaming.stopped
    const streamStopped = await carrier.handleWebhook(
      "events",
      req,
      JSON.stringify({
        data: {
          event_type: "streaming.stopped",
          payload: {
            call_control_id: "v3:callee_1",
            client_state: encodeClientState({ callId: "call_789", leg: "callee" }),
          },
        },
      }),
      ctx
    );
    expect(streamStopped.events).toEqual([
      { kind: "streaming_stopped", callId: "call_789", providerCallId: "v3:callee_1" },
    ]);
  });

  it("parses Telnyx media WebSocket messages", () => {
    const carrier = new TelnyxCarrier(telnyxConfig);

    expect(carrier.parseMediaMessage(JSON.stringify({ event: "connected" }))).toEqual({
      kind: "connected",
    });

    expect(
      carrier.parseMediaMessage(
        JSON.stringify({
          event: "start",
          stream_id: "str_1",
          start: { call_control_id: "v3:callee_1", tracks: ["inbound"] },
        })
      )
    ).toEqual({
      kind: "start",
      streamId: "str_1",
      providerCallId: "v3:callee_1",
      tracks: ["inbound"],
    });

    const bytes = new Uint8Array([0x10, 0x20, 0x30]);
    expect(
      carrier.parseMediaMessage(
        JSON.stringify({
          event: "media",
          media: { track: "inbound", payload: toBase64(bytes), timestamp: 1200 },
        })
      )
    ).toEqual({
      kind: "audio",
      track: "inbound",
      payloadMulaw: bytes,
      timestampMs: 1200,
    });

    expect(
      carrier.parseMediaMessage(JSON.stringify({ event: "mark", mark: { name: "m1" } }))
    ).toEqual({ kind: "mark", name: "m1" });

    expect(
      carrier.parseMediaMessage(JSON.stringify({ event: "dtmf", dtmf: { digit: "*" } }))
    ).toEqual({ kind: "dtmf", digit: "*" });

    expect(
      carrier.parseMediaMessage(JSON.stringify({ event: "stop", stream_id: "str_1" }))
    ).toEqual({ kind: "stop", streamId: "str_1" });

    expect(carrier.formatOutboundDtmf("str_1", "123")).toBeNull();
  });

  it("requests Telnyx number verification via /v2/verified_numbers", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      jsonResponse({
        data: {
          phone_number: "+14155550100",
          verification_method: "call",
          status: "verification_sent",
        },
      })
    );

    const res = await requestTelnyxNumberVerification(
      {
        apiKey: "KEY_TELNYX",
        apiBaseUrl: "https://api.telnyx.test",
        phoneNumber: "+14155550100",
        method: "call",
      },
      fetchMock
    );

    expect(res).toEqual({
      phoneNumber: "+14155550100",
      method: "call",
      status: "verification_sent",
    });
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("https://api.telnyx.test/v2/verified_numbers");
    expect(JSON.parse(String(init?.body))).toEqual({
      phone_number: "+14155550100",
      verification_method: "call",
    });
  });
});
