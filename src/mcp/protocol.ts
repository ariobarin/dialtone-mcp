import type { ProgressCallback } from "../types.js";
import {
  MCP_SERVER_INSTRUCTIONS,
  MCP_TOOL_DEFINITIONS,
  dispatchToolCall,
  type DialtoneBackend,
} from "./tools.js";

export const SERVER_NAME = "dialtone";
export const SERVER_VERSION = "0.1.0";
export const SUPPORTED_PROTOCOL_VERSIONS = [
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
] as const;

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: {
    code: number;
    message: string;
    data?: unknown;
  };
}

function jsonRpcError(
  id: string | number | null,
  code: number,
  message: string,
  data?: unknown
): JsonRpcResponse {
  return {
    jsonrpc: "2.0",
    id,
    error: data === undefined ? { code, message } : { code, message, data },
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

function formatSseMessage(payload: unknown): Uint8Array {
  const encoder = new TextEncoder();
  return encoder.encode(`event: message\ndata: ${JSON.stringify(payload)}\n\n`);
}

function negotiateProtocolVersion(requested?: unknown): string {
  if (
    typeof requested === "string" &&
    (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requested)
  ) {
    return requested;
  }
  return SUPPORTED_PROTOCOL_VERSIONS[0];
}

async function handleSingleRpc(
  req: JsonRpcRequest,
  backend: DialtoneBackend,
  emitNotification?: (notification: Record<string, unknown>) => void,
  signal?: AbortSignal
): Promise<JsonRpcResponse | null> {
  const isNotification = req.id === undefined;
  const id = req.id ?? null;

  if (req.jsonrpc !== "2.0" || typeof req.method !== "string") {
    return jsonRpcError(id, -32600, "Invalid JSON-RPC 2.0 request.");
  }

  switch (req.method) {
    case "initialize": {
      const protocolVersion = negotiateProtocolVersion(req.params?.protocolVersion);
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion,
          capabilities: {
            tools: { listChanged: false },
            resources: { subscribe: false, listChanged: false },
            prompts: { listChanged: false },
          },
          serverInfo: {
            name: SERVER_NAME,
            version: SERVER_VERSION,
          },
          instructions: MCP_SERVER_INSTRUCTIONS,
        },
      };
    }

    case "notifications/initialized":
    case "notifications/cancelled":
      return null;

    case "ping":
      return { jsonrpc: "2.0", id, result: {} };

    case "tools/list":
      return {
        jsonrpc: "2.0",
        id,
        result: {
          tools: MCP_TOOL_DEFINITIONS,
        },
      };

    case "tools/call": {
      const params = req.params ?? {};
      const toolName = params.name;
      if (typeof toolName !== "string" || !toolName) {
        return jsonRpcError(id, -32602, "tools/call requires a string 'name' parameter.");
      }

      const meta =
        typeof params._meta === "object" && params._meta !== null
          ? (params._meta as Record<string, unknown>)
          : undefined;
      const progressToken = meta?.progressToken;

      const onProgress: ProgressCallback | undefined =
        emitNotification && (typeof progressToken === "string" || typeof progressToken === "number")
          ? (progress, total, message) => {
              emitNotification({
                jsonrpc: "2.0",
                method: "notifications/progress",
                params: {
                  progressToken,
                  progress,
                  ...(total !== undefined ? { total } : {}),
                  message,
                },
              });
            }
          : undefined;

      const result = await dispatchToolCall(backend, toolName, params.arguments, onProgress, signal);
      return {
        jsonrpc: "2.0",
        id,
        result,
      };
    }

    case "resources/list": {
      const calls = await backend.listCalls();
      return {
        jsonrpc: "2.0",
        id,
        result: {
          resources: calls.map((c) => ({
            uri: `dialtone://calls/${c.call_id}`,
            name: `Call ${c.call_id} (${c.to})`,
            description: `${c.purpose} [${c.phase}]`,
            mimeType: "application/json",
          })),
        },
      };
    }

    case "resources/templates/list":
      return {
        jsonrpc: "2.0",
        id,
        result: {
          resourceTemplates: [
            {
              uriTemplate: "dialtone://calls/{call_id}",
              name: "Call Summary",
              description: "Full transcript, status, and duration for a call by call_id.",
              mimeType: "application/json",
            },
          ],
        },
      };

    case "resources/read": {
      const uri = req.params?.uri;
      if (typeof uri !== "string" || !uri.startsWith("dialtone://calls/")) {
        return jsonRpcError(id, -32602, "Invalid resource URI. Expected dialtone://calls/<call_id>.");
      }
      const callId = uri.slice("dialtone://calls/".length);
      const summary = await backend.getCallSummary(callId);
      if (!summary) {
        return jsonRpcError(id, -32002, `Call not found: ${callId}`);
      }
      return {
        jsonrpc: "2.0",
        id,
        result: {
          contents: [
            {
              uri,
              mimeType: "application/json",
              text: JSON.stringify(summary, null, 2),
            },
          ],
        },
      };
    }

    case "prompts/list":
      return {
        jsonrpc: "2.0",
        id,
        result: {
          prompts: [
            {
              name: "phone_call",
              description: "Run a natural, low-latency phone call on the user's behalf with hold handling and handoff.",
              arguments: [
                { name: "to", description: "Phone number in E.164 format", required: true },
                { name: "goal", description: "What to accomplish on the call", required: true },
              ],
            },
          ],
        },
      };

    case "prompts/get": {
      const promptName = req.params?.name;
      if (promptName !== "phone_call") {
        return jsonRpcError(id, -32602, `Unknown prompt: ${String(promptName)}`);
      }
      const args = (req.params?.arguments ?? {}) as Record<string, string | undefined>;
      const to = args.to ?? "<phone number>";
      const goal = args.goal ?? "<goal>";
      return {
        jsonrpc: "2.0",
        id,
        result: {
          description: "Phone call instructions",
          messages: [
            {
              role: "user",
              content: {
                type: "text",
                text: `Call ${to} using dial() to accomplish: ${goal}.\n\n${MCP_SERVER_INSTRUCTIONS}`,
              },
            },
          ],
        },
      };
    }

    default:
      if (isNotification) return null;
      return jsonRpcError(id, -32601, `Method not found: ${req.method}`);
  }
}

/**
 * Stateless MCP Streamable HTTP handler.
 * Works identically on Cloudflare Workers and Node.js.
 */
export async function handleMcpHttpRequest(
  request: Request,
  backend: DialtoneBackend
): Promise<Response> {
  if (request.method === "GET") {
    return new Response("Stateless MCP server: use POST /mcp with JSON-RPC 2.0.", {
      status: 405,
      headers: { Allow: "POST, DELETE, OPTIONS" },
    });
  }

  if (request.method === "DELETE") {
    return new Response(null, { status: 204 });
  }

  if (request.method !== "POST") {
    return new Response("Method Not Allowed", {
      status: 405,
      headers: { Allow: "POST, DELETE, OPTIONS" },
    });
  }

  const headerVersion = request.headers.get("mcp-protocol-version");
  if (
    headerVersion &&
    !(SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(headerVersion)
  ) {
    return jsonResponse(
      jsonRpcError(null, -32600, `Unsupported MCP-Protocol-Version header: ${headerVersion}`),
      400
    );
  }

  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return jsonResponse(jsonRpcError(null, -32700, "Parse error: invalid JSON body."), 400);
  }

  const accept = request.headers.get("accept") ?? "";
  const clientAcceptsSse = accept.includes("text/event-stream");

  // Batch JSON-RPC support
  if (Array.isArray(payload)) {
    if (payload.length === 0) {
      return jsonResponse(jsonRpcError(null, -32600, "Invalid Request: empty batch."), 400);
    }
    const responses: JsonRpcResponse[] = [];
    for (const item of payload) {
      if (typeof item !== "object" || item === null || Array.isArray(item)) {
        responses.push(jsonRpcError(null, -32600, "Invalid Request: expected JSON object."));
        continue;
      }
      const obj = item as Record<string, unknown>;
      if (!("method" in obj) && ("result" in obj || "error" in obj)) {
        continue;
      }
      const res = await handleSingleRpc(item as JsonRpcRequest, backend);
      if (res) responses.push(res);
    }
    if (responses.length === 0) {
      return new Response(null, { status: 202 });
    }
    return jsonResponse(responses, 200);
  }

  if (typeof payload !== "object" || payload === null) {
    return jsonResponse(jsonRpcError(null, -32600, "Invalid Request: expected JSON object."), 400);
  }

  const rawObj = payload as Record<string, unknown>;
  if (!("method" in rawObj) && ("result" in rawObj || "error" in rawObj)) {
    return new Response(null, { status: 202 });
  }

  const rpcReq = payload as JsonRpcRequest;

  // Use SSE streaming for tools/call when the client accepts text/event-stream
  // and requests progress notifications (keeps proxies alive & resets compliant client timers).
  const isToolCall = rpcReq.method === "tools/call";
  const hasProgressToken =
    typeof rpcReq.params?._meta === "object" &&
    rpcReq.params?._meta !== null &&
    "progressToken" in (rpcReq.params._meta as Record<string, unknown>);

  if (isToolCall && clientAcceptsSse && hasProgressToken) {
    const rpcAbort = new AbortController();
    const onReqAbort = (): void => rpcAbort.abort();
    if (request.signal.aborted) {
      rpcAbort.abort();
    } else {
      request.signal.addEventListener("abort", onReqAbort, { once: true });
    }

    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        try {
          const response = await handleSingleRpc(
            rpcReq,
            backend,
            (notification) => {
              if (rpcAbort.signal.aborted) return;
              try {
                controller.enqueue(formatSseMessage(notification));
              } catch {
                rpcAbort.abort();
              }
            },
            rpcAbort.signal
          );
          if (response && !rpcAbort.signal.aborted) {
            controller.enqueue(formatSseMessage(response));
          }
        } catch (err) {
          if (!rpcAbort.signal.aborted) {
            const message = err instanceof Error ? err.message : String(err);
            try {
              controller.enqueue(
                formatSseMessage(jsonRpcError(rpcReq.id ?? null, -32603, message))
              );
            } catch {
              // Stream already closed by client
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
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
      },
    });
  }

  const response = await handleSingleRpc(rpcReq, backend, undefined, request.signal);
  if (!response) {
    return new Response(null, { status: 202 });
  }
  return jsonResponse(response, 200);
}
