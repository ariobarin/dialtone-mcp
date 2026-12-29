import { handleMcpHttpRequest, SERVER_VERSION } from "../mcp/protocol.js";
import type { DialtoneBackend } from "../mcp/tools.js";
import { verifyBearerAuth } from "../security/auth.js";
import type { DialtoneConfig } from "../types.js";
import { maskPhoneNumber, renderStatusPage } from "./status-page.js";

export interface HttpRouterContext {
  config: DialtoneConfig;
  backend: DialtoneBackend;
  handleWebhook: (
    carrier: string,
    subpath: string,
    callId: string,
    request: Request
  ) => Promise<Response>;
}

/**
 * Shared Web-Standard HTTP router used by both Cloudflare Workers and Node.js.
 */
export async function routeHttpRequest(
  request: Request,
  ctx: HttpRouterContext
): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;

  if (request.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: {
        Allow: "GET, POST, DELETE, OPTIONS",
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Headers": "Authorization, Content-Type, Accept, Mcp-Protocol-Version",
        "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
      },
    });
  }

  if (path === "/" && request.method === "GET") {
    const html = renderStatusPage({
      baseUrl: ctx.config.publicBaseUrl,
      carrier: ctx.config.carrier,
      callerIdMasked: maskPhoneNumber(ctx.config.callerId),
    });
    return new Response(html, {
      status: 200,
      headers: { "Content-Type": "text/html; charset=utf-8" },
    });
  }

  if (path === "/health" && request.method === "GET") {
    return new Response(
      JSON.stringify({
        ok: true,
        name: "dialtone",
        version: SERVER_VERSION,
        carrier: ctx.config.carrier,
        speech: "deepgram",
      }),
      {
        status: 200,
        headers: { "Content-Type": "application/json; charset=utf-8" },
      }
    );
  }

  if (path === "/mcp") {
    // Reject cross-origin browser requests per MCP Streamable HTTP DNS rebinding protection.
    // Non-browser MCP clients (Claude Code, Codex, Antigravity, T3 Code) omit Origin.
    const originHeader = request.headers.get("origin");
    if (originHeader) {
      let allowedOrigin = "";
      try {
        allowedOrigin = new URL(ctx.config.publicBaseUrl).origin;
      } catch {
        allowedOrigin = "";
      }
      if (originHeader !== allowedOrigin) {
        return new Response(JSON.stringify({ error: "Origin not allowed" }), {
          status: 403,
          headers: { "Content-Type": "application/json; charset=utf-8" },
        });
      }
    }

    const auth = verifyBearerAuth(request, ctx.config.mcpAuthToken);
    if (!auth.ok) {
      return new Response(JSON.stringify({ error: auth.error }), {
        status: auth.status,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "WWW-Authenticate": 'Bearer realm="dialtone"',
        },
      });
    }
    return handleMcpHttpRequest(request, ctx.backend);
  }

  // Carrier webhooks: /webhooks/:carrier/:action/:callId
  const webhookMatch = /^\/webhooks\/(twilio|telnyx)\/([^/]+)\/([^/]+)$/.exec(path);
  if (webhookMatch && (request.method === "POST" || request.method === "GET")) {
    const carrier = webhookMatch[1]!;
    const action = webhookMatch[2]!;
    let callId: string;
    try {
      callId = decodeURIComponent(webhookMatch[3]!);
    } catch {
      return new Response(JSON.stringify({ error: "Invalid call ID encoding" }), {
        status: 400,
        headers: { "Content-Type": "application/json; charset=utf-8" },
      });
    }
    return ctx.handleWebhook(carrier, action, callId, request);
  }

  return new Response(JSON.stringify({ error: "Not Found" }), {
    status: 404,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}

/**
 * Parse a Media Stream WebSocket upgrade URL in either path form:
 *   /ws/media/:callId/:role/:token
 * or query form:
 *   /ws/media/:callId?role=:role&token=:token
 */
export function parseMediaWsPath(url: URL): {
  callId: string;
  role: "agent" | "monitor";
  token: string;
} | null {
  try {
    const pathMatch = /^\/ws\/media\/([^/]+)\/(agent|monitor)\/([^/]+)$/.exec(url.pathname);
    if (pathMatch) {
      return {
        callId: decodeURIComponent(pathMatch[1]!),
        role: pathMatch[2] as "agent" | "monitor",
        token: decodeURIComponent(pathMatch[3]!),
      };
    }

    const queryMatch = /^\/ws\/media\/([^/]+)$/.exec(url.pathname);
    if (queryMatch) {
      const roleRaw = url.searchParams.get("role") ?? "agent";
      const token = url.searchParams.get("token") ?? "";
      if ((roleRaw === "agent" || roleRaw === "monitor") && token) {
        return {
          callId: decodeURIComponent(queryMatch[1]!),
          role: roleRaw,
          token,
        };
      }
    }
  } catch {
    return null;
  }

  return null;
}
