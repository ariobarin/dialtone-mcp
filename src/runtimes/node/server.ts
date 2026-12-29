import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";
import { parseConfig } from "../../config.js";
import { CallManager, type CallManagerOptions } from "../../core/call-manager.js";
import { parseMediaWsPath, routeHttpRequest } from "../../http/router.js";
import { verifyStreamToken } from "../../security/auth.js";

const MAX_BODY_BYTES = 1_048_576; // 1 MiB cap prevents memory exhaustion DoS

class PayloadTooLargeError extends Error {
  constructor() {
    super("Request body exceeds 1 MiB limit.");
  }
}

export interface RunningNodeServer {
  server: http.Server;
  wss: WebSocketServer;
  manager: CallManager;
  port: number;
  baseUrl: string;
  close(): Promise<void>;
}

function nodeRequestToWebRequest(
  req: http.IncomingMessage,
  baseUrl: string,
  signal: AbortSignal
): Promise<Request> {
  return new Promise((resolve, reject) => {
    const method = req.method ?? "GET";
    const url = new URL(req.url ?? "/", baseUrl).toString();
    const headers = new Headers();
    for (const [key, value] of Object.entries(req.headers)) {
      if (Array.isArray(value)) {
        for (const v of value) headers.append(key, v);
      } else if (value !== undefined) {
        headers.set(key, value);
      }
    }

    if (method === "GET" || method === "HEAD" || method === "OPTIONS") {
      resolve(new Request(url, { method, headers, signal }));
      return;
    }

    const contentLength = Number.parseInt(req.headers["content-length"] ?? "", 10);
    if (Number.isFinite(contentLength) && contentLength > MAX_BODY_BYTES) {
      req.resume();
      reject(new PayloadTooLargeError());
      return;
    }

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let exceeded = false;
    req.on("data", (chunk: Buffer) => {
      if (exceeded) return;
      totalBytes += chunk.length;
      if (totalBytes > MAX_BODY_BYTES) {
        exceeded = true;
        chunks.length = 0;
        reject(new PayloadTooLargeError());
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (exceeded) return;
      const body = Buffer.concat(chunks);
      resolve(new Request(url, { method, headers, body, signal }));
    });
    req.on("error", reject);
  });
}

async function writeWebResponseToNode(res: http.ServerResponse, webRes: Response): Promise<void> {
  if (res.destroyed || res.writableEnded) {
    await webRes.body?.cancel().catch(() => undefined);
    return;
  }
  res.statusCode = webRes.status;
  webRes.headers.forEach((value, key) => {
    res.setHeader(key, value);
  });

  if (!webRes.body) {
    res.end();
    return;
  }

  const reader = webRes.body.getReader();
  const onClose = (): void => {
    if (!res.writableEnded) {
      void reader.cancel().catch(() => undefined);
    }
  };
  res.once("close", onClose);
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done || res.destroyed) break;
      if (value) {
        res.write(value);
      }
    }
  } finally {
    res.off("close", onClose);
    if (!res.writableEnded) {
      res.end();
    }
  }
}

export async function startNodeServer(
  options: CallManagerOptions & { host?: string; port?: number }
): Promise<RunningNodeServer> {
  const manager = new CallManager(options);
  const host = options.host;
  const listenPort = options.port ?? options.config.port;

  const wss = new WebSocketServer({ noServer: true });

  const server = http.createServer(async (req, res) => {
    const reqAbort = new AbortController();
    const onClose = (): void => {
      if (!res.writableEnded) {
        reqAbort.abort();
      }
    };
    res.once("close", onClose);
    try {
      const reqHost = req.headers.host ?? `127.0.0.1:${listenPort}`;
      const proto = (req.headers["x-forwarded-proto"] as string | undefined) ?? "http";
      const webReq = await nodeRequestToWebRequest(req, `${proto}://${reqHost}`, reqAbort.signal);
      const webRes = await routeHttpRequest(webReq, {
        config: manager.config,
        backend: manager,
        handleWebhook: (carrier, subpath, callId, r) =>
          manager.handleWebhook(carrier, subpath, callId, r),
      });
      await writeWebResponseToNode(res, webRes);
    } catch (err) {
      if (reqAbort.signal.aborted || res.destroyed) return;
      const msg = err instanceof Error ? err.message : String(err);
      if (!res.headersSent) {
        res.statusCode = err instanceof PayloadTooLargeError ? 413 : 500;
        res.setHeader("Content-Type", "application/json");
      }
      res.end(JSON.stringify({ error: msg }));
    } finally {
      res.off("close", onClose);
    }
  });

  server.on("upgrade", async (req, socket, head) => {
    try {
      const reqHost = req.headers.host ?? `127.0.0.1:${listenPort}`;
      const url = new URL(req.url ?? "/", `http://${reqHost}`);
      const parsed = parseMediaWsPath(url);
      if (!parsed) {
        socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
        socket.destroy();
        return;
      }

      const verified = await verifyStreamToken(
        parsed.token,
        parsed.callId,
        manager.config.mcpAuthToken
      );
      if (!verified.valid || verified.role !== parsed.role) {
        socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
        socket.destroy();
        return;
      }

      const room = manager.getRoom(parsed.callId);
      if (!room) {
        socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
        socket.destroy();
        return;
      }

      wss.handleUpgrade(req, socket, head, (ws) => {
        const wsAdapter = {
          send: (data: string) => {
            if (ws.readyState === ws.OPEN) ws.send(data);
          },
          close: (code?: number, reason?: string) => {
            try {
              ws.close(code, reason);
            } catch {
              // Ignore
            }
          },
        };

        room.attachMediaSocket(wsAdapter, parsed.role);

        ws.on("message", (data) => {
          const text = typeof data === "string" ? data : data.toString("utf8");
          room.handleMediaMessage(text);
        });

        ws.on("close", () => {
          room.detachMediaSocket(wsAdapter);
        });

        ws.on("error", () => {
          room.detachMediaSocket(wsAdapter);
        });
      });
    } catch {
      socket.write("HTTP/1.1 500 Internal Server Error\r\n\r\n");
      socket.destroy();
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(listenPort, host, () => {
      server.off("error", reject);
      resolve();
    });
  });

  const addr = server.address() as AddressInfo;
  const actualPort = addr.port;
  const baseUrl = `http://127.0.0.1:${actualPort}`;

  return {
    server,
    wss,
    manager,
    port: actualPort,
    baseUrl,
    async close() {
      for (const client of wss.clients) {
        client.terminate();
      }
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

// Run directly when executed as main entrypoint (`node dist/runtimes/node/server.js` or `tsx src/runtimes/node/server.ts`)
const isMain =
  process.argv[1] !== undefined &&
  path.resolve(fileURLToPath(import.meta.url)).toLowerCase() ===
    path.resolve(process.argv[1]).toLowerCase();

if (isMain) {
  const envFile = path.resolve(process.cwd(), ".env");
  if (fs.existsSync(envFile) && typeof process.loadEnvFile === "function") {
    process.loadEnvFile(envFile);
  }
  const config = parseConfig(process.env);
  startNodeServer({ config })
    .then((running) => {
      console.log(
        `Dialtone MCP listening on http://0.0.0.0:${running.port} (carrier=${config.carrier}, public=${config.publicBaseUrl})`
      );
    })
    .catch((err) => {
      console.error("Failed to start Dialtone server:", err);
      process.exit(1);
    });
}
