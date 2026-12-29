export interface SttTranscriptEvent {
  text: string;
  isFinal: boolean;
  speechFinal: boolean;
  confidence?: number;
  startSec?: number;
  durationSec?: number;
}

export interface SttSessionHandlers {
  onTranscript: (event: SttTranscriptEvent) => void;
  onUtteranceEnd: () => void;
  onError: (err: Error) => void;
  onClose?: () => void;
}

export interface SttSession {
  /** Send raw 8kHz G.711 mu-law audio bytes to the recognizer. */
  sendAudio(mulawBytes: Uint8Array): void;
  /** Flush/finalize current utterance if supported. */
  finalize(): void;
  /** Keep connection alive when audio is gated (for example during hold music). */
  keepAlive(): void;
  /** Cleanly close the streaming recognizer. */
  close(): void;
}

export interface SttProvider {
  openStream(handlers: SttSessionHandlers): Promise<SttSession>;
}

export interface TtsSynthesisOptions {
  voice?: string;
  signal?: AbortSignal;
}

export interface TtsProvider {
  /**
   * Synthesize spoken text into an async stream of raw 8kHz G.711 mu-law byte chunks
   * (no WAV/MP3 container headers) so frames can be pushed to the carrier immediately.
   */
  synthesizeMulaw(text: string, options?: TtsSynthesisOptions): AsyncIterable<Uint8Array>;
}
