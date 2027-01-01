import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DeepgramSttProvider,
  DeepgramTtsProvider,
  type WebSocketLike,
} from "../../src/speech/deepgram.js";
import type { SttTranscriptEvent } from "../../src/speech/types.js";

class MockWebSocket implements WebSocketLike {
  readyState = 0; // CONNECTING
  readonly sent: Array<string | Uint8Array> = [];
  readonly closeCalls: Array<{ code?: number; reason?: string }> = [];
  private readonly listeners = new Map<string, Array<(event: any) => void>>();

  constructor(
    readonly url: string,
    readonly protocols: string[]
  ) {}

  addEventListener(
    type: "open" | "message" | "error" | "close",
    listener: (event: any) => void
  ): void {
    const existing = this.listeners.get(type) ?? [];
    existing.push(listener);
    this.listeners.set(type, existing);
  }

  send(data: string | Uint8Array): void {
    if (this.readyState !== 1) {
      throw new Error("Socket is not open");
    }
    this.sent.push(data instanceof Uint8Array ? data.slice() : data);
  }

  close(code?: number, reason?: string): void {
    this.closeCalls.push({ code, reason });
    if (this.readyState === 3) return;
    this.readyState = 3;
  }

  emitOpen(): void {
    this.readyState = 1;
    for (const listener of this.listeners.get("open") ?? []) {
      listener({});
    }
  }

  emitMessage(payload: unknown): void {
    const data = typeof payload === "string" ? payload : JSON.stringify(payload);
    for (const listener of this.listeners.get("message") ?? []) {
      listener({ data });
    }
  }

  emitClose(code = 1000, reason = ""): void {
    this.readyState = 3;
    for (const listener of this.listeners.get("close") ?? []) {
      listener({ code, reason });
    }
  }

  emitError(message = "socket error"): void {
    for (const listener of this.listeners.get("error") ?? []) {
      listener({ message });
    }
  }
}

describe("DeepgramSttProvider", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("sends audio, parses interim/final/speech_final/UtteranceEnd, sends KeepAlive, and closes cleanly", async () => {
    const sockets: MockWebSocket[] = [];
    const provider = new DeepgramSttProvider({
      apiKey: "dg_test_key",
      webSocketFactory: (url, protocols) => {
        const ws = new MockWebSocket(url, protocols);
        sockets.push(ws);
        queueMicrotask(() => ws.emitOpen());
        return ws;
      },
    });

    const transcripts: SttTranscriptEvent[] = [];
    const onUtteranceEnd = vi.fn();
    const onError = vi.fn();
    const onClose = vi.fn();

    const session = await provider.openStream({
      onTranscript: (ev) => transcripts.push(ev),
      onUtteranceEnd,
      onError,
      onClose,
    });

    expect(sockets).toHaveLength(1);
    const ws = sockets[0]!;
    const parsedUrl = new URL(ws.url);
    expect(parsedUrl.searchParams.get("encoding")).toBe("mulaw");
    expect(parsedUrl.searchParams.get("sample_rate")).toBe("8000");
    expect(parsedUrl.searchParams.get("interim_results")).toBe("true");
    expect(ws.protocols).toEqual(["token", "dg_test_key"]);

    // Send audio frames
    const frame = new Uint8Array([0x01, 0x02, 0x03, 0x04]);
    session.sendAudio(frame);
    expect(ws.sent).toHaveLength(1);
    expect(ws.sent[0]).toEqual(frame);

    // Interim transcript
    ws.emitMessage({
      type: "Results",
      is_final: false,
      speech_final: false,
      start: 0.2,
      duration: 0.3,
      channel: { alternatives: [{ transcript: "hello", confidence: 0.85 }] },
    });

    // Final + speech_final transcript
    ws.emitMessage({
      type: "Results",
      is_final: true,
      speech_final: true,
      start: 0.2,
      duration: 0.7,
      channel: { alternatives: [{ transcript: "hello world", confidence: 0.98 }] },
    });

    // UtteranceEnd message
    ws.emitMessage({ type: "UtteranceEnd" });

    expect(transcripts).toEqual([
      {
        text: "hello",
        isFinal: false,
        speechFinal: false,
        confidence: 0.85,
        startSec: 0.2,
        durationSec: 0.3,
      },
      {
        text: "hello world",
        isFinal: true,
        speechFinal: true,
        confidence: 0.98,
        startSec: 0.2,
        durationSec: 0.7,
      },
    ]);
    expect(onUtteranceEnd).toHaveBeenCalledTimes(1);

    // Idle KeepAlive fires after 5000ms without audio
    await vi.advanceTimersByTimeAsync(5000);
    expect(ws.sent).toContain(JSON.stringify({ type: "KeepAlive" }));

    // Clean close sends CloseStream and notifies onClose once socket closes
    session.close();
    expect(ws.sent).toContain(JSON.stringify({ type: "CloseStream" }));
    ws.emitClose(1000, "normal");
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();

    // Subsequent audio or close calls are no-ops
    const sentCountAfterClose = ws.sent.length;
    session.sendAudio(new Uint8Array([0xaa]));
    session.close();
    expect(ws.sent.length).toBe(sentCountAfterClose);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("rotates socket cleanly at rotateAfterMs by opening replacement before closing old socket", async () => {
    const sockets: MockWebSocket[] = [];
    const provider = new DeepgramSttProvider({
      apiKey: "dg_test_key",
      rotateAfterMs: 1000,
      webSocketFactory: (url, protocols) => {
        const ws = new MockWebSocket(url, protocols);
        sockets.push(ws);
        return ws;
      },
    });

    const transcripts: SttTranscriptEvent[] = [];
    const onClose = vi.fn();
    const onError = vi.fn();

    const startPromise = provider.openStream({
      onTranscript: (ev) => transcripts.push(ev),
      onUtteranceEnd: vi.fn(),
      onError,
      onClose,
    });
    expect(sockets).toHaveLength(1);
    sockets[0]!.emitOpen();
    const session = await startPromise;

    // Send 8000 bytes (1.0 second of 8kHz audio) on the first socket
    session.sendAudio(new Uint8Array(8000).fill(0x55));

    // Trigger rotation timer at 1000ms
    await vi.advanceTimersByTimeAsync(1000);
    expect(sockets).toHaveLength(2);
    const first = sockets[0]!;
    const second = sockets[1]!;

    // While replacement is still connecting, old socket has NOT received Finalize or CloseStream yet
    expect(first.sent).not.toContain(JSON.stringify({ type: "Finalize" }));
    expect(first.sent).not.toContain(JSON.stringify({ type: "CloseStream" }));
    expect(first.closeCalls).toHaveLength(0);

    // Open replacement socket -> old socket now receives Finalize + CloseStream
    second.emitOpen();
    await Promise.resolve();
    expect(first.sent).toContain(JSON.stringify({ type: "Finalize" }));
    expect(first.sent).toContain(JSON.stringify({ type: "CloseStream" }));

    // New audio goes to replacement socket
    const postRotateAudio = new Uint8Array([0x11, 0x22]);
    session.sendAudio(postRotateAudio);
    expect(second.sent).toContainEqual(postRotateAudio);

    // Transcript from replacement offsets startSec by prior bytesSent (1.0s)
    second.emitMessage({
      type: "Results",
      is_final: true,
      speech_final: true,
      start: 0.5,
      duration: 0.4,
      channel: { alternatives: [{ transcript: "still listening", confidence: 0.99 }] },
    });
    expect(transcripts[0]?.startSec).toBeCloseTo(1.5, 5);

    // Closing old socket does NOT close the logical session
    first.emitClose(1000);
    expect(onClose).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();

    session.close();
    second.emitClose(1000);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("reconnects after an unexpected drop and replays buffered audio", async () => {
    const sockets: MockWebSocket[] = [];
    const provider = new DeepgramSttProvider({
      apiKey: "dg_test_key",
      webSocketFactory: (url, protocols) => {
        const ws = new MockWebSocket(url, protocols);
        sockets.push(ws);
        return ws;
      },
    });

    const onClose = vi.fn();
    const onError = vi.fn();
    const openPromise = provider.openStream({
      onTranscript: vi.fn(),
      onUtteranceEnd: vi.fn(),
      onError,
      onClose,
    });
    sockets[0]!.emitOpen();
    const session = await openPromise;

    // Unexpected drop on socket 0
    sockets[0]!.emitClose(1006, "abnormal closure");

    // Audio sent while disconnected is buffered
    const chunkA = new Uint8Array([1, 2, 3]);
    const chunkB = new Uint8Array([4, 5, 6]);
    session.sendAudio(chunkA);
    session.sendAudio(chunkB);

    // First reconnect attempt runs after 0ms delay
    await vi.advanceTimersByTimeAsync(0);
    expect(sockets).toHaveLength(2);
    sockets[1]!.emitOpen();
    await Promise.resolve();

    // Buffered chunks are replayed in order to the replacement socket
    expect(sockets[1]!.sent).toEqual([chunkA, chunkB]);
    expect(onClose).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();

    session.close();
    sockets[1]!.emitClose(1000);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe("DeepgramTtsProvider", () => {
  it("requests raw 8kHz mu-law audio and streams response chunks", async () => {
    const chunk1 = new Uint8Array([0x10, 0x20, 0x30]);
    const chunk2 = new Uint8Array([0x40, 0x50]);

    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(chunk1);
          controller.enqueue(chunk2);
          controller.close();
        },
      });
      return new Response(stream, { status: 200 });
    });

    const tts = new DeepgramTtsProvider({
      apiKey: "dg_tts_key",
      voice: "aura-2-thalia-en",
      fetchFn: fetchMock,
    });

    const received: Uint8Array[] = [];
    for await (const chunk of tts.synthesizeMulaw("Hello from Operator.")) {
      received.push(chunk);
    }

    expect(received).toEqual([chunk1, chunk2]);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const [urlStr, init] = fetchMock.mock.calls[0]!;
    const url = new URL(String(urlStr));
    expect(url.searchParams.get("encoding")).toBe("mulaw");
    expect(url.searchParams.get("sample_rate")).toBe("8000");
    expect(url.searchParams.get("container")).toBe("none");
    expect(url.searchParams.get("model")).toBe("aura-2-thalia-en");
    expect((init?.headers as Record<string, string>).Authorization).toBe("Token dg_tts_key");
    expect(JSON.parse(String(init?.body))).toEqual({ text: "Hello from Operator." });
  });

  it("stops cleanly on AbortSignal without throwing", async () => {
    const controller = new AbortController();
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => {
      const stream = new ReadableStream<Uint8Array>({
        start(streamCtrl) {
          streamCtrl.enqueue(new Uint8Array([0xaa, 0xbb]));
          streamCtrl.enqueue(new Uint8Array([0xcc, 0xdd]));
          streamCtrl.close();
        },
      });
      return new Response(stream, { status: 200 });
    });

    const tts = new DeepgramTtsProvider({
      apiKey: "dg_tts_key",
      fetchFn: fetchMock,
    });

    const received: Uint8Array[] = [];
    for await (const chunk of tts.synthesizeMulaw("Please stop speaking now.", {
      signal: controller.signal,
    })) {
      received.push(chunk);
      controller.abort();
    }

    expect(received).toEqual([new Uint8Array([0xaa, 0xbb])]);

    // Pre-aborted signal yields nothing without calling fetch or throwing
    const preAborted = new AbortController();
    preAborted.abort();
    const preFetch = vi.fn<typeof fetch>();
    const preTts = new DeepgramTtsProvider({ apiKey: "dg_tts_key", fetchFn: preFetch });
    const preChunks: Uint8Array[] = [];
    for await (const chunk of preTts.synthesizeMulaw("Never sent", { signal: preAborted.signal })) {
      preChunks.push(chunk);
    }
    expect(preChunks).toEqual([]);
    expect(preFetch).not.toHaveBeenCalled();
  });

  it("splits text longer than 1900 characters into multiple sequential requests", async () => {
    const requestedTexts: string[] = [];
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
      const parsed = JSON.parse(String(init?.body)) as { text: string };
      requestedTexts.push(parsed.text);
      const byteVal = requestedTexts.length;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array([byteVal]));
          controller.close();
        },
      });
      return new Response(stream, { status: 200 });
    });

    const tts = new DeepgramTtsProvider({
      apiKey: "dg_tts_key",
      fetchFn: fetchMock,
    });

    const sentence = "This is a realistic sentence spoken during a customer support phone call. ";
    const longText = sentence.repeat(40); // ~2960 chars (> 1900)
    expect(longText.length).toBeGreaterThan(1900);

    const chunks: Uint8Array[] = [];
    for await (const chunk of tts.synthesizeMulaw(longText)) {
      chunks.push(chunk);
    }

    expect(requestedTexts.length).toBeGreaterThanOrEqual(2);
    for (const part of requestedTexts) {
      expect(part.length).toBeLessThanOrEqual(1900);
      expect(part.length).toBeGreaterThan(0);
    }
    expect(requestedTexts.join(" ")).toBe(longText.trim());
    expect(chunks.map((c) => c[0])).toEqual(requestedTexts.map((_, i) => i + 1));
  });
});
