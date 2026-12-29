import http from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer } from "ws";
import type { SttSession } from "../../../src/speech/types.js";
import { FakeSttProvider, FakeTtsProvider } from "./fake-speech.js";

export interface DeepgramSocket {
  url: URL;
  /** Subprotocols offered in the upgrade request. */
  protocols: string[];
  audioBytes: number;
  /** Control messages received, for example "KeepAlive" and "CloseStream". */
  controls: string[];
  closed: boolean;
  /** Drop the TCP connection without a close handshake. */
  drop: () => void;
}

export interface DeepgramSpeakRequest {
  url: URL;
  authorization: string | undefined;
  contentType: string | undefined;
  text: string;
  /** The client went away before all audio was written. */
  aborted: boolean;
}

/**
 * Fake Deepgram on real loopback HTTP and WebSocket connections. Recognition and synthesis
 * come from the marker-based fakes, so a transcript exists only if the audio really arrived.
 */
export class FakeDeepgram {
  readonly apiKey = "deepgram-api-key-for-tests";
  readonly stt = new FakeSttProvider();
  readonly tts = new FakeTtsProvider();
  readonly sockets: DeepgramSocket[] = [];
  readonly speakRequests: DeepgramSpeakRequest[] = [];
  readonly errors: unknown[] = [];
  private port = 0;

  private readonly wss = new WebSocketServer({
    noServer: true,
    handleProtocols: (protocols) => (protocols.has("token") ? "token" : false),
  });
  private readonly server = http.createServer((req, res) => {
    this.speak(req, res).catch((error: unknown) => {
      this.errors.push(error);
      res.destroy();
    });
  });

  constructor() {
    this.server.on("upgrade", (req, socket, head) => {
      this.listen(req, socket, head).catch((error: unknown) => {
        this.errors.push(error);
        socket.destroy();
      });
    });
  }

  get sttUrl(): string {
    return `ws://127.0.0.1:${this.port}/v1/listen`;
  }

  get ttsUrl(): string {
    return `http://127.0.0.1:${this.port}/v1/speak`;
  }

  async start(): Promise<this> {
    await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
    this.port = (this.server.address() as AddressInfo).port;
    return this;
  }

  async stop(): Promise<void> {
    for (const client of this.wss.clients) client.terminate();
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  private async listen(req: http.IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    const url = new URL(req.url ?? "/", this.sttUrl);
    const protocols = (req.headers["sec-websocket-protocol"] ?? "")
      .split(",")
      .map((protocol) => protocol.trim());
    if (url.pathname !== "/v1/listen" || protocols[0] !== "token" || protocols[1] !== this.apiKey) {
      socket.end("HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
      return;
    }

    let ws: WebSocket | undefined;
    const send = (message: Record<string, unknown>): void => {
      if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
    };
    // The recognizer is ready before the handshake completes, so no early audio is missed.
    const session: SttSession = await this.stt.openStream({
      onTranscript: (event) =>
        send({
          type: "Results",
          is_final: event.isFinal,
          speech_final: event.speechFinal,
          start: 0,
          duration: 1,
          channel: { alternatives: [{ transcript: event.text, confidence: event.confidence }] },
        }),
      onUtteranceEnd: () => send({ type: "UtteranceEnd" }),
      onError: (error) => this.errors.push(error),
    });

    this.wss.handleUpgrade(req, socket, head, (opened) => {
      ws = opened;
      const record: DeepgramSocket = {
        url,
        protocols,
        audioBytes: 0,
        controls: [],
        closed: false,
        drop: () => opened.terminate(),
      };
      this.sockets.push(record);
      opened.on("message", (data: Buffer, isBinary) => {
        if (isBinary) {
          record.audioBytes += data.length;
          session.sendAudio(new Uint8Array(data));
          return;
        }
        const { type } = JSON.parse(data.toString()) as { type: string };
        record.controls.push(type);
        if (type === "CloseStream") opened.close(1000);
      });
      opened.on("close", () => {
        record.closed = true;
        session.close();
      });
      opened.on("error", () => undefined);
    });
  }

  private async speak(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const url = new URL(req.url ?? "/", this.ttsUrl);
    if (url.pathname !== "/v1/speak" || req.headers.authorization !== `Token ${this.apiKey}`) {
      res.writeHead(401).end("Invalid credentials.");
      return;
    }
    const { text } = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { text: string };
    const record: DeepgramSpeakRequest = {
      url,
      authorization: req.headers.authorization,
      contentType: req.headers["content-type"],
      text,
      aborted: false,
    };
    this.speakRequests.push(record);

    const abort = new AbortController();
    res.on("close", () => {
      if (res.writableFinished) return;
      record.aborted = true;
      abort.abort();
    });
    res.writeHead(200, { "Content-Type": "audio/mulaw" });
    const voice = url.searchParams.get("model") ?? undefined;
    for await (const audio of this.tts.synthesizeMulaw(text, { voice, signal: abort.signal })) {
      res.write(audio);
    }
    res.end();
  }
}
