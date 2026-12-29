import { parseConfig, type EnvRecord } from "../../config.js";
import { createCarrierAdapter, createDefaultSpeechProviders } from "../../core/call-manager.js";
import { CallRoom, type PersistedCallLegs } from "../../core/call-room.js";
import type {
  DialToolInput,
  HandoffToUserToolInput,
  HangupToolInput,
  ListenToolInput,
  PressKeysToolInput,
  ReclaimCallToolInput,
  SpeakToolInput,
} from "../../mcp/tools.js";
import type { CallSummary, DialtoneConfig, ProgressCallback } from "../../types.js";

export interface CfWebSocketLike {
  accept(): void;
  send(data: string | ArrayBuffer | ArrayBufferView): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "message" | "close" | "error", listener: (event: any) => void): void;
}

export interface DurableObjectStubLike {
  fetch(input: Request | string, init?: RequestInit): Promise<Response>;
}

export interface DurableObjectNamespaceLike {
  idFromName(name: string): unknown;
  get(id: unknown): DurableObjectStubLike;
}

export interface DurableObjectStateLike {
  storage: {
    get<T = unknown>(key: string): Promise<T | undefined>;
    put(key: string, value: unknown): Promise<void>;
  };
}

export interface CloudflareEnv {
  CALL_SESSIONS: DurableObjectNamespaceLike;
  [key: string]: unknown;
}

export function extractEnvStrings(env: CloudflareEnv): EnvRecord {
  const out: EnvRecord = {};
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === "string") {
      out[key] = value;
    }
  }
  return out;
}

const encoder = new TextEncoder();

function ndjsonLine(obj: Record<string, unknown>): Uint8Array {
  return encoder.encode(`${JSON.stringify(obj)}\n`);
}

/**
 * Durable Object hosting one stateful CallRoom and its carrier Media Stream WebSocket.
 * Each call_id maps 1:1 to a dedicated Durable Object instance.
 */
export class CallSessionDO {
  private room: CallRoom | null = null;
  private config: DialtoneConfig | null = null;

  constructor(
    private readonly state: DurableObjectStateLike,
    private readonly env: CloudflareEnv
  ) {}

  private ensureConfig(origin: string): DialtoneConfig {
    if (!this.config) {
      this.config = parseConfig(extractEnvStrings(this.env), origin);
    }
    return this.config;
  }

  private ensureRoom(callId: string, origin: string): { room: CallRoom; config: DialtoneConfig } {
    const config = this.ensureConfig(origin);
    if (!this.room) {
      const carrier = createCarrierAdapter(config);
      const { sttProvider, ttsProvider } = createDefaultSpeechProviders(config);
      this.room = new CallRoom({
        callId,
        config,
        carrier,
        sttProvider,
        ttsProvider,
      });
    }
    return { room: this.room, config };
  }

  /**
   * Summary of the call this instance placed. A late webhook or tool call can wake an evicted
   * object with a blank room, which must not hide or overwrite the stored summary.
   */
  private liveSummary(): CallSummary | null {
    const summary = this.room?.getSummary();
    return summary && summary.started_at_ms > 0 ? summary : null;
  }

  private async persistState(): Promise<void> {
    const summary = this.liveSummary();
    if (!summary || !this.room) return;
    try {
      await Promise.all([
        this.state.storage.put("summary", summary),
        this.state.storage.put("legs", this.room.getPersistedLegs()),
      ]);
    } catch {
      // Non-fatal storage error
    }
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const origin = url.origin;

    // 1. Carrier Media Stream WebSocket upgrade
    if (request.headers.get("upgrade")?.toLowerCase() === "websocket") {
      const callId = request.headers.get("x-dialtone-call-id") ?? "";
      const roleHeader = request.headers.get("x-dialtone-role") ?? "agent";
      const role: "agent" | "monitor" = roleHeader === "monitor" ? "monitor" : "agent";
      if (!callId) {
        return new Response("Missing call ID", { status: 400 });
      }

      const { room } = this.ensureRoom(callId, origin);
      const WebSocketPairCtor = (globalThis as unknown as {
        WebSocketPair: new () => { 0: CfWebSocketLike; 1: CfWebSocketLike };
      }).WebSocketPair;
      const pair = new WebSocketPairCtor();
      const client = pair[0];
      const server = pair[1];
      server.accept();

      const socketAdapter = {
        send: (data: string) => server.send(data),
        close: (code?: number, reason?: string) => server.close(code, reason),
      };

      room.attachMediaSocket(socketAdapter, role);

      server.addEventListener("message", (event) => {
        if (typeof event.data === "string") {
          room.handleMediaMessage(event.data);
        }
      });

      server.addEventListener("close", (event) => {
        room.detachMediaSocket(socketAdapter);
        try {
          const code = typeof event?.code === "number" ? event.code : 1000;
          server.close(code);
        } catch {
          // Already closed
        }
        void this.persistState();
      });

      server.addEventListener("error", () => {
        room.detachMediaSocket(socketAdapter);
      });

      return new Response(null, {
        status: 101,
        webSocket: client,
      } as ResponseInit & { webSocket: CfWebSocketLike });
    }

    // 2. Carrier webhook delivery
    if (url.pathname.startsWith("/internal/webhook/")) {
      const carrierName = request.headers.get("x-dialtone-carrier") ?? "";
      const subpath = request.headers.get("x-dialtone-subpath") ?? "";
      const callId = request.headers.get("x-dialtone-call-id") ?? "";
      const originalUrl = request.headers.get("x-dialtone-original-url") ?? request.url;
      const preVerified = request.headers.get("x-dialtone-sig-verified") === "1";

      const config = this.ensureConfig(origin);
      const carrier = createCarrierAdapter(config);
      if (carrierName !== carrier.name) {
        return new Response("Carrier mismatch", { status: 404 });
      }

      const rawBody = await request.text();
      const reconstructedReq = new Request(originalUrl, {
        method: request.method,
        headers: request.headers,
      });

      if (config.verifyWebhookSignatures && !preVerified) {
        const valid = await carrier.verifyWebhookSignature(
          reconstructedReq,
          rawBody,
          config.publicBaseUrl
        );
        if (!valid) {
          return new Response("Invalid webhook signature", { status: 403 });
        }
      }

      const live = this.liveSummary();
      const storedSummary = live ?? (await this.state.storage.get<CallSummary>("summary"));
      const isCallEnded =
        live !== null
          ? this.room!.currentPhase === "ended"
          : !storedSummary || storedSummary.phase === "ended";

      const result = await carrier.handleWebhook(subpath, reconstructedReq, rawBody, {
        callId,
        publicBaseUrl: config.publicBaseUrl,
        streamToken: "",
        handoffSummary: this.room?.currentHandoffSummary,
        isHandoffPending: this.room?.currentPhase === "handoff_ringing",
        isCallEnded,
      });

      if (this.room && live !== null) {
        for (const ev of result.events) {
          await this.room.handleCarrierEvent(ev);
        }
        await this.persistState();
      }

      return new Response(result.body, {
        status: result.status,
        headers: { "Content-Type": result.contentType },
      });
    }

    // 3. Call summary lookup (survives DO eviction via SQLite storage)
    if (url.pathname === "/internal/summary" && request.method === "GET") {
      const live = this.liveSummary();
      if (live) {
        return new Response(JSON.stringify(live), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      const stored = await this.state.storage.get<CallSummary>("summary");
      if (!stored) {
        return new Response("Not Found", { status: 404 });
      }
      return new Response(JSON.stringify(stored), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }

    // 4. Streaming NDJSON RPC for MCP tool execution with live progress notifications
    if (url.pathname.startsWith("/internal/rpc/") && request.method === "POST") {
      const action = url.pathname.slice("/internal/rpc/".length);
      const body = (await request.json()) as {
        callId: string;
        publicBaseUrl?: string;
        input: unknown;
      };
      const baseOrigin = body.publicBaseUrl ?? origin;

      const rpcAbort = new AbortController();
      const onReqAbort = (): void => rpcAbort.abort();
      if (request.signal.aborted) {
        rpcAbort.abort();
      } else {
        request.signal.addEventListener("abort", onReqAbort, { once: true });
      }

      const stream = new ReadableStream<Uint8Array>({
        start: async (controller) => {
          const onProgress: ProgressCallback = (progress, total, message) => {
            if (rpcAbort.signal.aborted) return;
            try {
              controller.enqueue(
                ndjsonLine({
                  type: "progress",
                  progress,
                  ...(total !== undefined ? { total } : {}),
                  message,
                })
              );
            } catch {
              rpcAbort.abort();
            }
          };

          try {
            let data: unknown;
            if (action === "dial") {
              const { room } = this.ensureRoom(body.callId, baseOrigin);
              data = await room.dial(body.input as DialToolInput, onProgress, rpcAbort.signal);
              await this.persistState();
            } else {
              // For non-dial actions, check if a live call exists or recover legs from storage.
              const live = this.liveSummary();
              if (!live) {
                const storedLegs = await this.state.storage.get<PersistedCallLegs>("legs");
                const storedSummary = await this.state.storage.get<CallSummary>("summary");
                if (!storedLegs && !storedSummary) {
                  throw new Error(
                    `Call not found: "${body.callId}". Check the call_id returned by dial().`
                  );
                }
                if (action === "hangup") {
                  const config = this.ensureConfig(baseOrigin);
                  const carrier = createCarrierAdapter(config);
                  const legIds = [
                    storedLegs?.calleeProviderCallId,
                    storedLegs?.userProviderCallId,
                  ].filter((id): id is string => Boolean(id));
                  if (storedLegs && storedLegs.phase !== "ended" && legIds.length > 0) {
                    await Promise.all(legIds.map((id) => carrier.hangupLeg(id)));
                    const updatedSummary: CallSummary = {
                      ...(storedSummary ?? {
                        call_id: body.callId,
                        to: "",
                        from: "",
                        purpose: "",
                        carrier: config.carrier,
                        phase: "ended",
                        audio_state: "silence",
                        started_at_ms: Date.now(),
                        duration_s: 0,
                        transcript: [],
                      }),
                      phase: "ended",
                      ended_at_ms: Date.now(),
                      end_reason: "agent_hangup_after_restart",
                    };
                    await Promise.all([
                      this.state.storage.put("summary", updatedSummary),
                      this.state.storage.put("legs", { ...storedLegs, phase: "ended" }),
                    ]);
                    data = updatedSummary;
                  } else {
                    data = storedSummary;
                  }
                } else {
                  throw new Error(
                    `Call ${body.callId} is no longer live in memory (phase: ${storedSummary?.phase ?? storedLegs?.phase ?? "ended"}). Call hangup() to ensure carrier legs are closed.`
                  );
                }
              } else {
                const room = this.room!;
                switch (action) {
                  case "speak":
                    data = await room.speak(body.input as SpeakToolInput, onProgress, rpcAbort.signal);
                    break;
                  case "listen":
                    data = await room.listen(body.input as ListenToolInput, onProgress, rpcAbort.signal);
                    break;
                  case "press_keys":
                    data = await room.pressKeys(
                      body.input as PressKeysToolInput,
                      onProgress,
                      rpcAbort.signal
                    );
                    break;
                  case "handoff_to_user":
                    data = await room.handoffToUser(body.input as HandoffToUserToolInput, onProgress);
                    break;
                  case "reclaim_call":
                    data = await room.reclaimCall(
                      body.input as ReclaimCallToolInput,
                      onProgress,
                      rpcAbort.signal
                    );
                    break;
                  case "hangup":
                    data = await room.hangup(body.input as HangupToolInput);
                    break;
                  default:
                    throw new Error(`Unknown DO RPC action: ${action}`);
                }
                await this.persistState();
              }
            }
            if (!rpcAbort.signal.aborted) {
              controller.enqueue(ndjsonLine({ type: "result", data }));
            }
          } catch (err) {
            if (!rpcAbort.signal.aborted) {
              const message = err instanceof Error ? err.message : String(err);
              try {
                controller.enqueue(ndjsonLine({ type: "error", message }));
              } catch {
                // Client disconnected
              }
            }
          } finally {
            request.signal.removeEventListener("abort", onReqAbort);
            try {
              controller.close();
            } catch {
              // Already closed
            }
          }
        },
        cancel() {
          rpcAbort.abort();
        },
      });

      return new Response(stream, {
        status: 200,
        headers: { "Content-Type": "application/x-ndjson" },
      });
    }

    return new Response("Not Found", { status: 404 });
  }
}
