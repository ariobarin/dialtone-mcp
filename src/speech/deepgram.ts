import type {
  SttProvider,
  SttSession,
  SttSessionHandlers,
  TtsProvider,
  TtsSynthesisOptions,
} from "./types.js";

const DEFAULT_STT_URL = "wss://api.deepgram.com/v1/listen";
const DEFAULT_TTS_URL = "https://api.deepgram.com/v1/speak";
const DEFAULT_STT_MODEL = "nova-3";
const DEFAULT_TTS_VOICE = "aura-2-thalia-en";

const BYTES_PER_SECOND = 8000;
const DEFAULT_ROTATE_AFTER_MS = 660_000;
const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
const ROTATION_RETRY_MS = 10_000;
const DRAIN_TIMEOUT_MS = 5_000;
/** Deepgram drops connections that are idle for 10 seconds. */
const IDLE_KEEPALIVE_MS = 5_000;
const RECONNECT_DELAYS_MS: readonly number[] = [0, 500, 1_500, 3_000];
/** Audio retained while reconnecting (5 seconds), so a dropped socket does not lose words. */
const MAX_BUFFERED_BYTES = 5 * BYTES_PER_SECOND;
/** Deepgram rejects speak requests longer than 2000 characters. */
const MAX_TTS_CHARS = 1_900;

const WS_OPEN = 1;

type Timer = ReturnType<typeof setTimeout>;

/** The subset of the standard WebSocket interface used here. */
export interface WebSocketLike {
  readonly readyState: number;
  send(data: string | Uint8Array): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "open" | "message" | "error" | "close", listener: (event: any) => void): void;
}

export type WebSocketFactory = (url: string, protocols: string[]) => WebSocketLike;

export interface DeepgramSttOptions {
  apiKey: string;
  sttUrl?: string;
  model?: string;
  /** Replace the socket after this long, to stay under platform connection lifetime limits. */
  rotateAfterMs?: number;
  connectTimeoutMs?: number;
  webSocketFactory?: WebSocketFactory;
}

interface DeepgramMessage {
  type?: string;
  is_final?: boolean;
  speech_final?: boolean;
  start?: number;
  duration?: number;
  description?: string;
  message?: string;
  channel?: {
    alternatives?: Array<{ transcript?: string; confidence?: number }>;
  };
}

interface Connection {
  socket: WebSocketLike;
  opened: boolean;
  gone: boolean;
  /** Seconds of session audio sent before this connection became active. */
  offsetSec: number;
  receivedText: boolean;
  /** Text has arrived with no end of utterance signalled yet. */
  utteranceOpen: boolean;
  drainTimer?: Timer;
}

function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

function defaultWebSocketFactory(url: string, protocols: string[]): WebSocketLike {
  return new WebSocket(url, protocols) as unknown as WebSocketLike;
}

function parseMessage(data: unknown): DeepgramMessage | undefined {
  if (typeof data !== "string") return undefined;
  try {
    const parsed: unknown = JSON.parse(data);
    return typeof parsed === "object" && parsed !== null ? (parsed as DeepgramMessage) : undefined;
  } catch {
    return undefined;
  }
}

/** Streaming speech recognition over the Deepgram live WebSocket API. */
export class DeepgramSttProvider implements SttProvider {
  constructor(private readonly options: DeepgramSttOptions) {
    if (!options.apiKey) throw new Error("Deepgram API key is required.");
  }

  async openStream(handlers: SttSessionHandlers): Promise<SttSession> {
    const session = new DeepgramSttSession(this.buildUrl(), this.options, handlers);
    await session.start();
    return session;
  }

  private buildUrl(): string {
    const url = new URL(this.options.sttUrl ?? DEFAULT_STT_URL);
    const params: Record<string, string> = {
      model: this.options.model ?? DEFAULT_STT_MODEL,
      encoding: "mulaw",
      sample_rate: "8000",
      interim_results: "true",
      utterance_end_ms: "1000",
      endpointing: "350",
      smart_format: "true",
    };
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    return url.toString();
  }
}

/**
 * One logical recognizer stream backed by a succession of sockets. Sockets are rotated on a
 * timer and replaced after unexpected drops; callers see a single uninterrupted session.
 */
class DeepgramSttSession implements SttSession {
  private active: Connection | undefined;
  private closed = false;
  private closeNotified = false;
  private rotateTimer: Timer | undefined;
  private keepAliveTimer: Timer | undefined;
  private reconnectTimer: Timer | undefined;
  private bytesSent = 0;
  private buffered: Uint8Array[] = [];
  private bufferedBytes = 0;
  private readonly createSocket: WebSocketFactory;
  private readonly rotateAfterMs: number;

  constructor(
    private readonly url: string,
    private readonly options: DeepgramSttOptions,
    private readonly handlers: SttSessionHandlers
  ) {
    this.createSocket = options.webSocketFactory ?? defaultWebSocketFactory;
    this.rotateAfterMs = options.rotateAfterMs ?? DEFAULT_ROTATE_AFTER_MS;
  }

  async start(): Promise<void> {
    this.activate(await this.connect());
  }

  sendAudio(mulawBytes: Uint8Array): void {
    if (this.closed || mulawBytes.length === 0) return;
    const connection = this.active;
    if (connection && this.send(connection, mulawBytes)) {
      this.bytesSent += mulawBytes.length;
      this.armKeepAlive();
      return;
    }
    // The caller may reuse its frame buffer, so retained audio has to be copied.
    this.buffered.push(mulawBytes.slice());
    this.bufferedBytes += mulawBytes.length;
    while (this.bufferedBytes > MAX_BUFFERED_BYTES) {
      const dropped = this.buffered.shift();
      if (!dropped) break;
      this.bufferedBytes -= dropped.length;
    }
  }

  finalize(): void {
    if (!this.closed && this.active) this.sendControl(this.active, "Finalize");
  }

  keepAlive(): void {
    if (this.closed || !this.active) return;
    this.sendControl(this.active, "KeepAlive");
    this.armKeepAlive();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.rotateTimer);
    clearTimeout(this.keepAliveTimer);
    clearTimeout(this.reconnectTimer);
    this.buffered = [];
    this.bufferedBytes = 0;
    const connection = this.active;
    if (!connection || connection.gone) {
      this.notifyClosed();
      return;
    }
    // Deepgram flushes remaining transcripts and then closes the socket itself.
    this.sendControl(connection, "CloseStream");
    this.forceCloseLater(connection);
  }

  private connect(): Promise<Connection> {
    return new Promise<Connection>((resolve, reject) => {
      const connection: Connection = {
        socket: this.createSocket(this.url, ["token", this.options.apiKey]),
        opened: false,
        gone: false,
        offsetSec: 0,
        receivedText: false,
        utteranceOpen: false,
      };
      const { socket } = connection;

      const fail = (error: Error): void => {
        clearTimeout(timer);
        connection.gone = true;
        reject(error);
      };
      const timer = setTimeout(() => {
        fail(new Error("Timed out connecting to Deepgram speech recognition."));
        this.closeSocket(connection);
      }, this.options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS);
      const onOpen = (): void => {
        if (connection.opened || connection.gone) return;
        connection.opened = true;
        clearTimeout(timer);
        resolve(connection);
      };

      socket.addEventListener("open", onOpen);
      socket.addEventListener("message", (event) => this.handleMessage(connection, event?.data));
      socket.addEventListener("error", (event) => {
        const detail = typeof event?.message === "string" && event.message ? `: ${event.message}` : ".";
        const error = new Error(`Deepgram speech recognition connection failed${detail}`);
        if (connection.opened) this.handleGone(connection, error);
        else fail(error);
      });
      socket.addEventListener("close", (event) => {
        const code = typeof event?.code === "number" ? ` (code ${event.code})` : "";
        const reason = event?.reason ? `: ${event.reason}` : ".";
        const error = new Error(`Deepgram speech recognition connection closed${code}${reason}`);
        if (connection.opened) this.handleGone(connection, error);
        else fail(error);
      });
      if (socket.readyState === WS_OPEN) onOpen();
    });
  }

  private activate(connection: Connection): void {
    connection.offsetSec = this.bytesSent / BYTES_PER_SECOND;
    this.active = connection;
    clearTimeout(this.rotateTimer);
    this.rotateTimer = setTimeout(() => void this.rotate(), this.rotateAfterMs);
    this.armKeepAlive();

    const backlog = this.buffered;
    this.buffered = [];
    this.bufferedBytes = 0;
    for (const chunk of backlog) this.sendAudio(chunk);
  }

  /** Open a replacement before retiring the current socket, so no audio is dropped. */
  private async rotate(): Promise<void> {
    const previous = this.active;
    let replacement: Connection;
    try {
      replacement = await this.connect();
    } catch {
      if (!this.closed && this.active === previous && previous) {
        this.rotateTimer = setTimeout(() => void this.rotate(), ROTATION_RETRY_MS);
      }
      return;
    }
    // The session may have closed, or already reconnected after a drop, while this was opening.
    if (this.closed || this.active !== previous || !previous || replacement.gone) {
      this.closeSocket(replacement);
      if (!this.closed && this.active === previous && previous) {
        this.rotateTimer = setTimeout(() => void this.rotate(), ROTATION_RETRY_MS);
      }
      return;
    }
    this.activate(replacement);
    this.sendControl(previous, "Finalize");
    this.sendControl(previous, "CloseStream");
    this.forceCloseLater(previous);
  }

  private handleGone(connection: Connection, error: Error): void {
    if (connection.gone) return;
    connection.gone = true;
    clearTimeout(connection.drainTimer);
    this.closeSocket(connection);

    if (connection !== this.active) {
      // The replacement never heard an utterance that ended right at the rotation boundary,
      // so it cannot signal the end of it.
      if (connection.utteranceOpen && this.active && !this.active.receivedText && !this.closed) {
        this.handlers.onUtteranceEnd();
      }
      return;
    }
    this.active = undefined;
    clearTimeout(this.rotateTimer);
    clearTimeout(this.keepAliveTimer);
    if (this.closed) {
      this.notifyClosed();
      return;
    }
    if (connection.utteranceOpen) this.handlers.onUtteranceEnd();
    this.scheduleReconnect(0, error);
  }

  private scheduleReconnect(attempt: number, cause: Error): void {
    if (this.closed) return;
    const delay = RECONNECT_DELAYS_MS[attempt];
    if (delay === undefined) {
      this.closed = true;
      this.buffered = [];
      this.bufferedBytes = 0;
      this.handlers.onError(cause);
      this.notifyClosed();
      return;
    }
    this.reconnectTimer = setTimeout(() => {
      this.connect().then(
        (connection) => {
          if (this.closed) this.closeSocket(connection);
          else if (connection.gone) this.scheduleReconnect(attempt + 1, cause);
          else this.activate(connection);
        },
        (error: unknown) => this.scheduleReconnect(attempt + 1, toError(error))
      );
    }, delay);
  }

  private handleMessage(connection: Connection, data: unknown): void {
    const message = parseMessage(data);
    if (!message) return;

    if (message.type === "Results") {
      const alternative = message.channel?.alternatives?.[0];
      const text = (alternative?.transcript ?? "").trim();
      const speechFinal = message.speech_final === true;
      if (text) {
        connection.receivedText = true;
        connection.utteranceOpen = !speechFinal;
        this.handlers.onTranscript({
          text,
          isFinal: message.is_final === true,
          speechFinal,
          confidence: alternative?.confidence,
          startSec: message.start === undefined ? undefined : connection.offsetSec + message.start,
          durationSec: message.duration,
        });
      } else if (speechFinal && connection.utteranceOpen) {
        // The endpoint was detected after the last words were already finalized.
        connection.utteranceOpen = false;
        this.handlers.onUtteranceEnd();
      }
    } else if (message.type === "UtteranceEnd") {
      connection.utteranceOpen = false;
      // A retiring socket must not end an utterance that continues on its replacement.
      if (connection === this.active || !this.active?.receivedText) this.handlers.onUtteranceEnd();
    } else if (message.type === "Error") {
      const detail = message.description ?? message.message ?? "unknown error";
      this.handlers.onError(new Error(`Deepgram speech recognition error: ${detail}`));
    }
  }

  private armKeepAlive(): void {
    clearTimeout(this.keepAliveTimer);
    this.keepAliveTimer = setTimeout(() => this.keepAlive(), IDLE_KEEPALIVE_MS);
  }

  private sendControl(connection: Connection, type: "Finalize" | "KeepAlive" | "CloseStream"): void {
    this.send(connection, JSON.stringify({ type }));
  }

  private send(connection: Connection, data: string | Uint8Array): boolean {
    if (connection.gone || connection.socket.readyState !== WS_OPEN) return false;
    try {
      connection.socket.send(data);
      return true;
    } catch {
      // The socket is failing; its close event triggers recovery.
      return false;
    }
  }

  private forceCloseLater(connection: Connection): void {
    clearTimeout(connection.drainTimer);
    connection.drainTimer = setTimeout(() => {
      if (!connection.gone) {
        this.handleGone(connection, new Error("Deepgram did not close the stream in time."));
      }
    }, DRAIN_TIMEOUT_MS);
  }

  private closeSocket(connection: Connection): void {
    connection.gone = true;
    try {
      connection.socket.close(1000);
    } catch {
      // Already closed.
    }
  }

  private notifyClosed(): void {
    if (this.closeNotified) return;
    this.closeNotified = true;
    this.handlers.onClose?.();
  }
}

export interface DeepgramTtsOptions {
  apiKey: string;
  ttsUrl?: string;
  /** Voice used when a request does not name one. */
  voice?: string;
  fetchFn?: typeof fetch;
}

/** Split text at sentence or word boundaries into pieces of at most `maxChars`. */
function splitText(text: string, maxChars: number): string[] {
  const parts: string[] = [];
  let rest = text.trim();
  while (rest.length > maxChars) {
    const head = rest.slice(0, maxChars);
    const sentenceEnd = Math.max(head.lastIndexOf(". "), head.lastIndexOf("? "), head.lastIndexOf("! "));
    const space = head.lastIndexOf(" ");
    const cut = sentenceEnd > 0 ? sentenceEnd + 1 : space > 0 ? space : maxChars;
    parts.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) parts.push(rest);
  return parts;
}

/** Text to speech over the Deepgram HTTP API, streamed as raw 8 kHz mu-law. */
export class DeepgramTtsProvider implements TtsProvider {
  private readonly fetchFn: typeof fetch;

  constructor(private readonly options: DeepgramTtsOptions) {
    if (!options.apiKey) throw new Error("Deepgram API key is required.");
    // Workers require fetch to be called without a foreign `this`, so it is wrapped.
    this.fetchFn = options.fetchFn ?? ((input, init) => fetch(input, init));
  }

  /** Yields audio as it arrives. If `signal` aborts, iteration ends without throwing. */
  async *synthesizeMulaw(text: string, options: TtsSynthesisOptions = {}): AsyncGenerator<Uint8Array> {
    const voice = options.voice ?? this.options.voice ?? DEFAULT_TTS_VOICE;
    for (const part of splitText(text, MAX_TTS_CHARS)) {
      if (options.signal?.aborted) return;
      yield* this.synthesizePart(part, voice, options.signal);
    }
  }

  private async *synthesizePart(
    text: string,
    voice: string,
    signal: AbortSignal | undefined
  ): AsyncGenerator<Uint8Array> {
    const url = new URL(this.options.ttsUrl ?? DEFAULT_TTS_URL);
    url.searchParams.set("model", voice);
    url.searchParams.set("encoding", "mulaw");
    url.searchParams.set("sample_rate", "8000");
    url.searchParams.set("container", "none");

    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    // Cancelling the reader also unblocks a pending read when a fetch ignores the signal.
    const onAbort = (): void => {
      reader?.cancel().catch(() => undefined);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const response = await this.fetchFn(url.toString(), {
        method: "POST",
        headers: {
          Authorization: `Token ${this.options.apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ text }),
        signal,
      });
      if (!response.ok) {
        const detail = (await response.text().catch(() => "")).slice(0, 300);
        throw new Error(
          `Deepgram speech synthesis failed with HTTP ${response.status}${detail ? `: ${detail}` : "."}`
        );
      }
      if (!response.body) throw new Error("Deepgram speech synthesis returned an empty response body.");
      reader = response.body.getReader() as ReadableStreamDefaultReader<Uint8Array>;
      while (!signal?.aborted) {
        const { done, value } = await reader.read();
        if (done || signal?.aborted) return;
        if (value && value.length > 0) yield value;
      }
    } catch (error) {
      if (!signal?.aborted) throw error;
    } finally {
      signal?.removeEventListener("abort", onAbort);
      // Releases the connection when the consumer stops early. A finished stream ignores this.
      reader?.cancel().catch(() => undefined);
    }
  }
}
