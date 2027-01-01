import { parseConfig } from "../../config.js";
import { createCarrierAdapter } from "../../core/call-manager.js";
import { parseMediaWsPath, routeHttpRequest } from "../../http/router.js";
import { renderSetupRequiredPage } from "../../http/status-page.js";
import type {
  DialToolInput,
  OperatorBackend,
  HandoffResult,
  HandoffToUserToolInput,
  HangupToolInput,
  ListenToolInput,
  PressKeysToolInput,
  ReclaimCallToolInput,
  SpeakToolInput,
} from "../../mcp/tools.js";
import { generateRandomToken, verifyStreamToken } from "../../security/auth.js";
import type { CallSummary, OperatorConfig, ListenResult, ProgressCallback } from "../../types.js";
import {
  CallSessionDO,
  extractEnvStrings,
  type CloudflareEnv,
  type DurableObjectStubLike,
} from "./call-do.js";

export { CallSessionDO };

class DurableObjectBackend implements OperatorBackend {
  constructor(
    private readonly env: CloudflareEnv,
    private readonly config: OperatorConfig
  ) {}

  private stubFor(callId: string): DurableObjectStubLike {
    const id = this.env.CALL_SESSIONS.idFromName(callId);
    return this.env.CALL_SESSIONS.get(id);
  }

  private async invokeRpc<T>(
    callId: string,
    action: string,
    input: unknown,
    onProgress?: ProgressCallback,
    signal?: AbortSignal
  ): Promise<T> {
    const stub = this.stubFor(callId);
    const res = await stub.fetch(`${this.config.publicBaseUrl}/internal/rpc/${action}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        callId,
        publicBaseUrl: this.config.publicBaseUrl,
        input,
      }),
      ...(signal ? { signal } : {}),
    });

    if (!res.ok || !res.body) {
      const text = await res.text().catch(() => "");
      throw new Error(`Call session error (${res.status}): ${text}`);
    }

    const reader = res.body.getReader();
    const onAbort = (): void => {
      void reader.cancel().catch(() => undefined);
    };
    if (signal?.aborted) {
      onAbort();
    } else {
      signal?.addEventListener("abort", onAbort, { once: true });
    }

    const decoder = new TextDecoder();
    let buffer = "";
    let finalResult: T | undefined;
    let hasResult = false;

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let newlineIdx: number;
        while ((newlineIdx = buffer.indexOf("\n")) !== -1) {
          const line = buffer.slice(0, newlineIdx).trim();
          buffer = buffer.slice(newlineIdx + 1);
          if (!line) continue;
          const msg = JSON.parse(line) as {
            type: "progress" | "result" | "error";
            progress?: number;
            total?: number;
            message?: string;
            data?: T;
          };
          if (msg.type === "progress" && onProgress) {
            await onProgress(msg.progress ?? 0, msg.total, msg.message ?? "");
          } else if (msg.type === "error") {
            throw new Error(msg.message ?? "Call room execution error");
          } else if (msg.type === "result") {
            finalResult = msg.data as T;
            hasResult = true;
          }
        }
      }
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }

    if (!hasResult) {
      throw new Error("Call session closed without returning a result.");
    }
    return finalResult as T;
  }

  async dial(
    input: DialToolInput,
    onProgress?: ProgressCallback,
    signal?: AbortSignal
  ): Promise<ListenResult> {
    const callId = `call_${generateRandomToken(8)}`;
    return this.invokeRpc<ListenResult>(callId, "dial", input, onProgress, signal);
  }

  async speak(
    input: SpeakToolInput,
    onProgress?: ProgressCallback,
    signal?: AbortSignal
  ): Promise<ListenResult> {
    return this.invokeRpc<ListenResult>(input.call_id, "speak", input, onProgress, signal);
  }

  async listen(
    input: ListenToolInput,
    onProgress?: ProgressCallback,
    signal?: AbortSignal
  ): Promise<ListenResult> {
    return this.invokeRpc<ListenResult>(input.call_id, "listen", input, onProgress, signal);
  }

  async pressKeys(
    input: PressKeysToolInput,
    onProgress?: ProgressCallback,
    signal?: AbortSignal
  ): Promise<ListenResult> {
    return this.invokeRpc<ListenResult>(input.call_id, "press_keys", input, onProgress, signal);
  }

  async handoffToUser(
    input: HandoffToUserToolInput,
    onProgress?: ProgressCallback
  ): Promise<HandoffResult> {
    return this.invokeRpc<HandoffResult>(input.call_id, "handoff_to_user", input, onProgress);
  }

  async reclaimCall(
    input: ReclaimCallToolInput,
    onProgress?: ProgressCallback,
    signal?: AbortSignal
  ): Promise<ListenResult> {
    return this.invokeRpc<ListenResult>(input.call_id, "reclaim_call", input, onProgress, signal);
  }

  async hangup(input: HangupToolInput): Promise<CallSummary> {
    return this.invokeRpc<CallSummary>(input.call_id, "hangup", input);
  }

  async getCallSummary(callId: string): Promise<CallSummary | null> {
    const stub = this.stubFor(callId);
    const res = await stub.fetch(`${this.config.publicBaseUrl}/internal/summary`);
    if (!res.ok) return null;
    return (await res.json()) as CallSummary;
  }

  async listCalls(): Promise<CallSummary[]> {
    // Stateless Cloudflare edge workers address calls directly by call_id via resources/read.
    return [];
  }
}

export default {
  async fetch(request: Request, env: CloudflareEnv): Promise<Response> {
    const url = new URL(request.url);
    let config: OperatorConfig;
    try {
      config = parseConfig(extractEnvStrings(env), url.origin);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const accept = request.headers.get("accept") ?? "";
      if (url.pathname === "/" && request.method === "GET" && accept.includes("text/html")) {
        return new Response(renderSetupRequiredPage(msg), {
          status: 503,
          headers: { "Content-Type": "text/html; charset=utf-8" },
        });
      }
      return new Response(JSON.stringify({ error: `Configuration error: ${msg}` }), {
        status: 500,
        headers: { "Content-Type": "application/json; charset=utf-8" },
      });
    }

    // Carrier Media Stream WebSocket upgrade -> route straight to CallSessionDO
    if (request.headers.get("upgrade")?.toLowerCase() === "websocket") {
      const parsed = parseMediaWsPath(url);
      if (!parsed) {
        return new Response("Invalid media stream path", { status: 400 });
      }
      const verified = await verifyStreamToken(parsed.token, parsed.callId, config.mcpAuthToken);
      if (!verified.valid || verified.role !== parsed.role) {
        return new Response("Invalid or expired stream token", { status: 403 });
      }

      const id = env.CALL_SESSIONS.idFromName(parsed.callId);
      const stub = env.CALL_SESSIONS.get(id);
      const headers = new Headers(request.headers);
      headers.set("x-operator-call-id", parsed.callId);
      headers.set("x-operator-role", parsed.role);
      return stub.fetch(
        new Request(request.url, {
          method: request.method,
          headers,
        })
      );
    }

    const backend = new DurableObjectBackend(env, config);

    return routeHttpRequest(request, {
      config,
      backend,
      handleWebhook: async (carrierName, subpath, callId, req) => {
        if (carrierName !== config.carrier) {
          return new Response("Carrier mismatch", { status: 404 });
        }

        const rawBody = req.method === "POST" ? await req.text() : "";
        if (config.verifyWebhookSignatures) {
          const carrier = createCarrierAdapter(config);
          const valid = await carrier.verifyWebhookSignature(req, rawBody, config.publicBaseUrl);
          if (!valid) {
            return new Response("Invalid webhook signature", { status: 403 });
          }
        }

        const id = env.CALL_SESSIONS.idFromName(callId);
        const stub = env.CALL_SESSIONS.get(id);
        const headers = new Headers(req.headers);
        headers.set("x-operator-carrier", carrierName);
        headers.set("x-operator-subpath", subpath);
        headers.set("x-operator-call-id", callId);
        headers.set("x-operator-original-url", req.url);
        headers.set("x-operator-sig-verified", "1");
        return stub.fetch(`${config.publicBaseUrl}/internal/webhook/${carrierName}/${subpath}`, {
          method: req.method,
          headers,
          body: req.method === "POST" ? rawBody : undefined,
        });
      },
    });
  },
};
