/**
 * Wrapper tipado para o Web Worker neural (Silero VAD + openWakeWord fryivs.onnx + Barge-in).
 * Instancia o worker via `new Worker(new URL('./voiceWorker.ts', import.meta.url), { type: 'module' })`
 * compatível com Vite dev e production build.
 */

import type {
  VoiceWorkerInMessage,
  VoiceWorkerMode,
  VoiceWorkerOutMessage,
} from "@/lib/voiceWorker";

export type { VoiceWorkerMode };

export interface WakeWordWasmOptions {
  modelsBaseUrl?: string;
  ortBaseUrl?: string;
  wakeThreshold?: number;
  vadPosThreshold?: number;
  vadNegThreshold?: number;
  vadRedemptionMs?: number;
  bargeInMs?: number;
  onVadState?: (speaking: boolean, prob: number) => void;
  onWakeDetected?: (score: number) => void;
  onSpeechSegment?: (pcm: Float32Array, durationMs: number) => void;
  onListenTimeout?: () => void;
  onBargeInSpeech?: (durationMs: number, prob: number) => void;
  onError?: (message: string) => void;
}

export class WakeWordWasmController {
  private worker: Worker | null = null;
  private ready = false;
  private disposed = false;
  private options: WakeWordWasmOptions;

  constructor(options: WakeWordWasmOptions = {}) {
    this.options = options;
  }

  isReady(): boolean {
    return this.ready && !this.disposed;
  }

  async init(): Promise<string[]> {
    if (this.disposed) {
      throw new Error("WakeWordWasmController já foi encerrado.");
    }
    if (this.worker && this.ready) {
      return [
        "silero_vad.onnx",
        "melspectrogram.onnx",
        "embedding_model.onnx",
        "fryivs.onnx",
      ];
    }

    return new Promise<string[]>((resolve, reject) => {
      const worker = new Worker(new URL("./voiceWorker.ts", import.meta.url), {
        type: "module",
      });
      this.worker = worker;

      let settled = false;
      const timeoutId = setTimeout(() => {
        if (!settled) {
          settled = true;
          reject(new Error("Timeout ao carregar modelos ONNX/WASM."));
        }
      }, 45000);

      worker.onmessage = (ev: MessageEvent<VoiceWorkerOutMessage>) => {
        const msg = ev.data;
        if (!msg) return;

        switch (msg.type) {
          case "ready":
            this.ready = true;
            if (!settled) {
              settled = true;
              clearTimeout(timeoutId);
              resolve(msg.modelsLoaded);
            }
            break;
          case "error":
            this.options.onError?.(msg.message);
            if (!settled) {
              settled = true;
              clearTimeout(timeoutId);
              reject(new Error(msg.message));
            }
            break;
          case "vad_state":
            this.options.onVadState?.(msg.speaking, msg.prob);
            break;
          case "wake_detected":
            this.options.onWakeDetected?.(msg.score);
            break;
          case "speech_segment":
            this.options.onSpeechSegment?.(msg.pcm, msg.durationMs);
            break;
          case "listen_timeout":
            this.options.onListenTimeout?.();
            break;
          case "barge_in_speech":
            this.options.onBargeInSpeech?.(msg.durationMs, msg.prob);
            break;
        }
      };

      worker.onerror = (ev) => {
        const msg = ev.message || "Erro fatal no VoiceWorker.";
        this.options.onError?.(msg);
        if (!settled) {
          settled = true;
          clearTimeout(timeoutId);
          reject(new Error(msg));
        }
      };

      const initMsg: VoiceWorkerInMessage = {
        type: "init",
        modelsBaseUrl: this.options.modelsBaseUrl ?? "/static/models/",
        ortBaseUrl: this.options.ortBaseUrl ?? "/static/ort/",
        wakeThreshold: this.options.wakeThreshold ?? 0.5,
        vadPosThreshold: this.options.vadPosThreshold ?? 0.55,
        vadNegThreshold: this.options.vadNegThreshold ?? 0.35,
        vadRedemptionMs: this.options.vadRedemptionMs ?? 600,
        bargeInMs: this.options.bargeInMs ?? 350,
      };
      worker.postMessage(initMsg);
    });
  }

  postPcmFrame(frame: Float32Array): void {
    if (!this.worker || !this.ready || this.disposed) return;
    this.worker.postMessage({ type: "pcm", frame } satisfies VoiceWorkerInMessage, [
      frame.buffer,
    ]);
  }

  setMode(mode: VoiceWorkerMode, preservePreRoll = false): void {
    if (!this.worker || this.disposed) return;
    this.worker.postMessage({
      type: "set_mode",
      mode,
      preservePreRoll,
    } satisfies VoiceWorkerInMessage);
  }

  flushCapture(): void {
    if (!this.worker || this.disposed) return;
    this.worker.postMessage({ type: "flush_capture" } satisfies VoiceWorkerInMessage);
  }

  reset(): void {
    if (!this.worker || this.disposed) return;
    this.worker.postMessage({ type: "reset" } satisfies VoiceWorkerInMessage);
  }

  dispose(): void {
    this.disposed = true;
    this.ready = false;
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
    }
  }
}
