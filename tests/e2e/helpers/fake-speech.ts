import type {
  SttProvider,
  SttSession,
  SttSessionHandlers,
  TtsProvider,
  TtsSynthesisOptions,
} from "../../../src/speech/types.js";
import {
  FRAME_BYTES,
  concatAudio,
  generateSpeechBurstsMulaw,
  splitFrames,
} from "./synthetic-audio.js";

/**
 * Fake speech recognition that reacts only to the audio it is given.
 *
 * A scripted utterance is speech-like audio wrapped in two inaudible marker frames that carry
 * an utterance ID. The fake recognizer looks for those markers in whatever audio the server
 * forwards, so a transcript appears only if the real audio path (WebSocket, track routing,
 * hold gating, pre-roll) delivered the utterance. If the start marker never arrived, the
 * transcript begins with "[clipped]".
 */

const MARKER_MAGIC = [0xff, 0xf1, 0xfe, 0xf2, 0xfd, 0xf3, 0xfc, 0xf4];
const MARKER_START = 0xf8;
const MARKER_END = 0xf9;
const INTERIM_AFTER_FRAMES = 25;

export const CLIPPED_PREFIX = "[clipped]";

function markerFrame(kind: number, id: number): Uint8Array {
  // Codes 0xf0 to 0xff decode to at most 120 of 32767, well below the voice threshold.
  const frame = new Uint8Array(FRAME_BYTES).fill(0xff);
  frame.set(MARKER_MAGIC, 0);
  frame[8] = kind;
  frame[9] = 0xf0 | ((id >> 8) & 0x0f);
  frame[10] = 0xf0 | ((id >> 4) & 0x0f);
  frame[11] = 0xf0 | (id & 0x0f);
  return frame;
}

function parseMarker(frame: Uint8Array): { kind: number; id: number } | null {
  if (!MARKER_MAGIC.every((byte, i) => frame[i] === byte)) return null;
  const id = ((frame[9]! & 0x0f) << 8) | ((frame[10]! & 0x0f) << 4) | (frame[11]! & 0x0f);
  return { kind: frame[8]!, id };
}

export class FakeSttSession implements SttSession {
  bytesReceived = 0;
  keepAlives = 0;
  closed = false;
  private pending: Uint8Array = new Uint8Array(0);
  private current: { id: number; frames: number } | null = null;

  constructor(
    private readonly provider: FakeSttProvider,
    private readonly handlers: SttSessionHandlers
  ) {}

  sendAudio(mulawBytes: Uint8Array): void {
    if (this.closed) return;
    this.bytesReceived += mulawBytes.length;
    const audio = concatAudio(this.pending, mulawBytes);
    const usable = audio.length - (audio.length % FRAME_BYTES);
    this.pending = audio.slice(usable);
    for (const frame of splitFrames(audio.subarray(0, usable))) this.processFrame(frame);
  }

  private processFrame(frame: Uint8Array): void {
    const marker = parseMarker(frame);
    if (marker?.kind === MARKER_START) {
      this.current = { id: marker.id, frames: 0 };
    } else if (marker?.kind === MARKER_END) {
      const text = this.provider.textFor(marker.id);
      const complete = this.current?.id === marker.id;
      this.current = null;
      this.emit(complete ? text : `${CLIPPED_PREFIX} ${text}`, true);
    } else if (this.current && ++this.current.frames === INTERIM_AFTER_FRAMES) {
      this.emit(this.provider.textFor(this.current.id).split(" ").slice(0, 3).join(" "), false);
    }
  }

  /** Recognizers answer asynchronously, so results never arrive inside sendAudio. */
  private emit(text: string, isFinal: boolean): void {
    setImmediate(() => {
      if (this.closed) return;
      this.handlers.onTranscript({ text, isFinal, speechFinal: isFinal, confidence: 0.98 });
      if (isFinal) this.provider.finals.push(text);
    });
  }

  finalize(): void {}

  keepAlive(): void {
    this.keepAlives++;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.handlers.onClose?.();
  }
}

export class FakeSttProvider implements SttProvider {
  readonly sessions: FakeSttSession[] = [];
  /** Final transcripts already delivered to the server, in order. */
  readonly finals: string[] = [];
  /** Connection time of the recognizer. Real ones are never ready instantly. */
  openDelayMs = 20;
  private readonly texts: string[] = [];

  /** Audio which, once heard in full, is recognized as `text`. */
  utterance(text: string, speechMs = 1200): Uint8Array {
    this.texts.push(text);
    const id = this.texts.length;
    return concatAudio(
      markerFrame(MARKER_START, id),
      generateSpeechBurstsMulaw(speechMs),
      markerFrame(MARKER_END, id)
    );
  }

  textFor(id: number): string {
    const text = this.texts[id - 1];
    if (text === undefined) throw new Error(`Unknown scripted utterance ${id}`);
    return text;
  }

  async openStream(handlers: SttSessionHandlers): Promise<SttSession> {
    await new Promise((resolve) => setTimeout(resolve, this.openDelayMs));
    const session = new FakeSttSession(this, handlers);
    this.sessions.push(session);
    return session;
  }
}

export interface SynthesisRecord {
  text: string;
  voice: string | undefined;
  /** Audio handed to the server so far. */
  audio: Uint8Array;
  plannedBytes: number;
  aborted: boolean;
}

/** Deterministic speech synthesis, 160 ms of audio by default, or paced when a test asks. */
export class FakeTtsProvider implements TtsProvider {
  readonly syntheses: SynthesisRecord[] = [];
  private nextPace: { chunks: number; delayMs: number } | null = null;

  /** Make the next synthesis stream slowly, so a test can interrupt it. */
  paceNext(chunks: number, delayMs: number): void {
    this.nextPace = { chunks, delayMs };
  }

  record(text: string): SynthesisRecord {
    const found = this.syntheses.find((s) => s.text === text);
    if (!found) throw new Error(`Nothing was synthesized for "${text}"`);
    return found;
  }

  async *synthesizeMulaw(
    text: string,
    options: TtsSynthesisOptions = {}
  ): AsyncGenerator<Uint8Array> {
    const pace = this.nextPace ?? { chunks: 8, delayMs: 0 };
    this.nextPace = null;
    const chunks = splitFrames(generateSpeechBurstsMulaw(pace.chunks * 20));
    const record: SynthesisRecord = {
      text,
      voice: options.voice,
      audio: new Uint8Array(0),
      plannedBytes: chunks.length * FRAME_BYTES,
      aborted: false,
    };
    this.syntheses.push(record);
    const { signal } = options;
    try {
      for (const chunk of chunks) {
        if (pace.delayMs > 0) await abortableDelay(pace.delayMs, signal);
        if (signal?.aborted) return;
        record.audio = concatAudio(record.audio, chunk);
        yield chunk;
      }
    } finally {
      record.aborted = signal?.aborted ?? false;
    }
  }
}

function abortableDelay(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}
