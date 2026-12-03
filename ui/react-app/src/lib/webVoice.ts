/**
 * Motor de Voz Leve no Navegador (`WebVoiceEngine`) para F.R.Y.I.Vs Web/Cloud Mode (Zero ONNX/WASM):
 * - Um único `MediaStream` (AEC/NS/AGC) conectado ao `AudioWorklet` (`pcm-capture.worklet.js`).
 * - Modo Palmas (`STANDBY_CLAP`): escuta exclusivamente 2 palmas (0.14s–0.80s), toca "Senhor?" e
 *   captura o comando com VAD adaptativo por energia RMS em WAV PCM16 mono 16 kHz.
 * - Modo Push-to-Talk (`LISTENING_CMD`): ao clicar no mic, grava 1 comando e fecha ao terminar.
 */

import { buildE2EEHeaders } from "@/lib/e2ee";

export type WebVoiceState =
  | "IDLE"
  | "STANDBY_CLAP"
  | "WAKE_ACK"
  | "LISTENING_CMD"
  | "PROCESSING"
  | "SPEAKING";

export interface WebVoiceEngineCallbacks {
  onStateChange?: (state: WebVoiceState) => void;
  onReady?: () => void;
  onWake?: (source: "double_clap" | "manual") => void;
  onUtteranceReady?: (wavBytes: Uint8Array, durationMs: number) => void;
  onLevel?: (level: number) => void;
  onPermissionDenied?: (reason: string) => void;
  onError?: (message: string) => void;
}

export interface WebVoiceEngineOptions {
  e2eeToken?: string | null;
  clapEnabled?: boolean;
  workletUrl?: string;
  callbacks?: WebVoiceEngineCallbacks;
}

const SAMPLE_RATE = 16000;
const FRAME_SAMPLES = 512;
const FRAME_MS = (FRAME_SAMPLES / SAMPLE_RATE) * 1000; // 32 ms
const MAX_CAPTURE_SAMPLES = SAMPLE_RATE * 12; // 12 s
const NO_SPEECH_TIMEOUT_MS = 6500;
const SILENCE_HOLD_MS = 900;

/**
 * Codifica PCM Float32 [-1, 1] mono em arquivo WAV PCM 16-bit signed little-endian.
 */
export function encodeWavPcm16(samples: Float32Array, sampleRate = SAMPLE_RATE): Uint8Array {
  const numChannels = 1;
  const bitsPerSample = 16;
  const bytesPerSample = bitsPerSample / 8;
  const dataSize = samples.length * bytesPerSample;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);

  const writeStr = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i++) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };

  writeStr(0, "RIFF");
  view.setUint32(4, 36 + dataSize, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * numChannels * bytesPerSample, true);
  view.setUint16(32, numChannels * bytesPerSample, true);
  view.setUint16(34, bitsPerSample, true);
  writeStr(36, "data");
  view.setUint32(40, dataSize, true);

  let offset = 44;
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(offset, s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff), true);
    offset += 2;
  }

  return new Uint8Array(buffer);
}

export class WebVoiceEngine {
  private stream: MediaStream | null = null;
  private audioCtx: AudioContext | null = null;
  private sourceNode: MediaStreamAudioSourceNode | null = null;
  private workletNode: AudioWorkletNode | null = null;
  private silentGain: GainNode | null = null;

  private ackBuffer: AudioBuffer | null = null;
  private ackSource: AudioBufferSourceNode | null = null;
  private ackTimer: ReturnType<typeof setTimeout> | null = null;

  private state: WebVoiceState = "IDLE";
  private running = false;
  private muted = false;
  private clapEnabled = false;
  private e2eeToken: string | null = null;
  private options: WebVoiceEngineOptions;
  private callbacks: WebVoiceEngineCallbacks;

  // Buffer de captura de comando (somente quando LISTENING_CMD)
  private captureChunks: Float32Array[] = [];
  private captureSamples = 0;
  private preRoll: Float32Array[] = [];
  private speechStarted = false;
  private silenceMs = 0;
  private elapsedMs = 0;
  private noiseFloor = 0.008;
  private noiseSamples: number[] = [];

  constructor(options: WebVoiceEngineOptions = {}) {
    this.options = options;
    this.callbacks = options.callbacks ?? {};
    this.e2eeToken = options.e2eeToken ?? null;
    this.clapEnabled = options.clapEnabled ?? false;
  }

  getState(): WebVoiceState {
    return this.state;
  }

  isRunning(): boolean {
    return this.running;
  }

  private setState(next: WebVoiceState): void {
    if (this.state === next) return;
    this.state = next;
    this.callbacks.onStateChange?.(next);
    this.syncWorkletConfig();
  }

  private syncWorkletConfig(): void {
    if (!this.workletNode) return;
    const capturing = this.running && !this.muted && this.state === "LISTENING_CMD";
    const clapSuppressed = this.muted || !this.clapEnabled || this.state !== "STANDBY_CLAP";
    this.workletNode.port.postMessage({
      type: "config",
      capturing,
      clapEnabled: this.clapEnabled,
      suppressed: clapSuppressed,
    });
  }

  private resetCapture(): void {
    this.captureChunks = [];
    this.captureSamples = 0;
    this.preRoll = [];
    this.speechStarted = false;
    this.silenceMs = 0;
    this.elapsedMs = 0;
    this.noiseFloor = 0.008;
    this.noiseSamples = [];
  }

  setE2EEToken(token: string | null): void {
    const changed = this.e2eeToken !== token;
    this.e2eeToken = token;
    if (changed && this.running && !this.ackBuffer) {
      void this.preloadSenhorAck();
    }
  }

  setClapEnabled(enabled: boolean): void {
    this.clapEnabled = enabled;
    this.syncWorkletConfig();
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
    if (muted) {
      this.stopAckAudio();
      this.resetCapture();
      if (this.running) this.setState("STANDBY_CLAP");
    }
    this.syncWorkletConfig();
  }

  setSpeaking(speaking: boolean): void {
    if (!this.running || this.muted) return;
    if (speaking) {
      this.stopAckAudio();
      this.setState("SPEAKING");
    } else if (this.state === "SPEAKING" || this.state === "PROCESSING") {
      this.returnToStandby();
    }
  }

  returnToStandby(): void {
    if (!this.running) return;
    this.stopAckAudio();
    this.resetCapture();
    this.setState("STANDBY_CLAP");
  }

  triggerManualListen(): void {
    if (!this.running || this.muted) return;

    if (this.audioCtx?.state === "suspended") {
      this.audioCtx.resume().catch(() => {});
    }

    if (this.state === "LISTENING_CMD") {
      this.finishCommandCapture(true);
      return;
    }

    this.callbacks.onWake?.("manual");
    this.enterListeningMode();
  }

  private enterListeningMode(): void {
    this.stopAckAudio();
    this.resetCapture();
    this.setState("LISTENING_CMD");
  }

  private finishCommandCapture(force: boolean): void {
    if (this.state !== "LISTENING_CMD") return;

    const minSamples = force ? SAMPLE_RATE * 0.25 : SAMPLE_RATE * 0.35;
    if (!this.speechStarted && !force) {
      this.returnToStandby();
      return;
    }
    if (this.captureSamples < minSamples) {
      this.returnToStandby();
      return;
    }

    const merged = new Float32Array(this.captureSamples);
    let offset = 0;
    for (const chunk of this.captureChunks) {
      merged.set(chunk, offset);
      offset += chunk.length;
    }
    const durationMs = Math.round((this.captureSamples / SAMPLE_RATE) * 1000);
    this.resetCapture();
    this.setState("PROCESSING");
    const wav = encodeWavPcm16(merged, SAMPLE_RATE);
    this.callbacks.onUtteranceReady?.(wav, durationMs);
  }

  private handleCaptureFrame(frame: Float32Array, rms: number): void {
    if (!this.running || this.muted || this.state !== "LISTENING_CMD") return;

    this.callbacks.onLevel?.(Math.min(1, rms * 5.5));
    this.elapsedMs += FRAME_MS;

    if (!this.speechStarted && this.noiseSamples.length < 8 && rms < 0.05) {
      this.noiseSamples.push(rms);
      const med = this.noiseSamples.slice().sort((a, b) => a - b)[Math.floor(this.noiseSamples.length / 2)];
      this.noiseFloor = Math.max(0.012, Math.min(0.045, med * 3.0));
    }

    const speechThresh = Math.max(0.014, this.noiseFloor);
    const silenceThresh = speechThresh * 0.72;

    if (!this.speechStarted) {
      this.preRoll.push(frame);
      if (this.preRoll.length > 10) this.preRoll.shift();

      if (rms >= speechThresh) {
        this.speechStarted = true;
        this.silenceMs = 0;
        for (const p of this.preRoll) {
          this.captureChunks.push(p);
          this.captureSamples += p.length;
        }
        this.preRoll = [];
      } else if (this.elapsedMs >= NO_SPEECH_TIMEOUT_MS) {
        this.returnToStandby();
      }
      return;
    }

    this.captureChunks.push(frame);
    this.captureSamples += frame.length;

    if (rms < silenceThresh) {
      this.silenceMs += FRAME_MS;
    } else if (rms >= speechThresh) {
      this.silenceMs = 0;
    }

    if (this.silenceMs >= SILENCE_HOLD_MS || this.captureSamples >= MAX_CAPTURE_SAMPLES) {
      this.finishCommandCapture(false);
    }
  }

  private stopAckAudio(): void {
    if (this.ackTimer) {
      clearTimeout(this.ackTimer);
      this.ackTimer = null;
    }
    if (this.ackSource) {
      try {
        this.ackSource.onended = null;
        this.ackSource.stop(0);
        this.ackSource.disconnect();
      } catch {}
      this.ackSource = null;
    }
  }

  private playAckAndListen(): void {
    this.stopAckAudio();
    if (!this.running || this.muted) return;

    if (this.ackBuffer && this.audioCtx) {
      try {
        if (this.audioCtx.state === "suspended") {
          this.audioCtx.resume().catch(() => {});
        }
        const src = this.audioCtx.createBufferSource();
        src.buffer = this.ackBuffer;
        src.connect(this.audioCtx.destination);
        this.ackSource = src;
        let finished = false;
        const done = () => {
          if (finished) return;
          finished = true;
          this.ackSource = null;
          if (this.ackTimer) {
            clearTimeout(this.ackTimer);
            this.ackTimer = null;
          }
          if (this.running && this.state === "WAKE_ACK") {
            this.enterListeningMode();
          }
        };
        src.onended = done;
        const maxWaitMs = Math.max(350, Math.min(2000, Math.round(this.ackBuffer.duration * 1000) + 120));
        this.ackTimer = setTimeout(done, maxWaitMs);
        src.start(0);
        return;
      } catch {}
    }

    this.enterListeningMode();
  }

  private handleDoubleClapDetected(): void {
    if (!this.running || this.muted || !this.clapEnabled || this.state !== "STANDBY_CLAP") return;
    this.setState("WAKE_ACK");
    this.callbacks.onWake?.("double_clap");
    this.playAckAndListen();
  }

  private async preloadSenhorAck(): Promise<void> {
    if (!this.audioCtx) return;
    try {
      const res = await fetch("/api/audio/senhor", {
        method: "GET",
        headers: buildE2EEHeaders(this.e2eeToken),
        cache: "force-cache",
      });
      if (!res.ok) return;
      const buf = await res.arrayBuffer();
      if (!this.audioCtx || buf.byteLength < 64) return;
      this.ackBuffer = await this.audioCtx.decodeAudioData(buf);
    } catch {}
  }

  async start(initialListenOnce = false): Promise<boolean> {
    if (this.running) return true;
    if (!navigator.mediaDevices?.getUserMedia) {
      this.callbacks.onPermissionDenied?.(
        "Microfone indisponível neste navegador (requer HTTPS ou localhost).",
      );
      return false;
    }

    try {
      this.stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          channelCount: 1,
        },
      });
    } catch (err) {
      const msg =
        err instanceof DOMException &&
        (err.name === "NotAllowedError" || err.name === "PermissionDeniedError")
          ? "Permissão de microfone negada no navegador."
          : "Não foi possível acessar o microfone.";
      this.callbacks.onPermissionDenied?.(msg);
      return false;
    }

    try {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      this.audioCtx = new AudioCtx();
      if (this.audioCtx.state === "suspended") {
        await this.audioCtx.resume().catch(() => {});
      }

      const workletUrl = this.options.workletUrl ?? "/static/audio/pcm-capture.worklet.js";
      await this.audioCtx.audioWorklet.addModule(workletUrl);

      this.sourceNode = this.audioCtx.createMediaStreamSource(this.stream);
      this.workletNode = new AudioWorkletNode(this.audioCtx, "pcm-capture-processor", {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        channelCount: 1,
      });

      this.silentGain = this.audioCtx.createGain();
      this.silentGain.gain.value = 0;
      this.sourceNode.connect(this.workletNode);
      this.workletNode.connect(this.silentGain);
      this.silentGain.connect(this.audioCtx.destination);

      this.workletNode.port.onmessage = (ev: MessageEvent) => {
        const data = ev.data as
          | { type: "pcm"; frame: Float32Array; rms: number }
          | { type: "double_clap"; gapSec: number }
          | undefined;
        if (!data) return;

        if (data.type === "double_clap") {
          this.handleDoubleClapDetected();
          return;
        }
        if (data.type === "pcm") {
          this.handleCaptureFrame(data.frame, data.rms);
        }
      };

      this.running = true;
      if (initialListenOnce) {
        this.resetCapture();
        this.setState("LISTENING_CMD");
      } else {
        this.setState("STANDBY_CLAP");
      }

      if (this.clapEnabled) {
        void this.preloadSenhorAck();
      }

      this.callbacks.onReady?.();
      return true;
    } catch (err) {
      this.stop();
      this.callbacks.onError?.(
        `Falha ao iniciar microfone: ${err instanceof Error ? err.message : String(err)}`,
      );
      return false;
    }
  }

  stop(): void {
    this.running = false;
    this.stopAckAudio();
    this.resetCapture();
    if (this.workletNode) {
      try {
        this.workletNode.port.onmessage = null;
        this.workletNode.disconnect();
      } catch {}
      this.workletNode = null;
    }
    if (this.sourceNode) {
      try {
        this.sourceNode.disconnect();
      } catch {}
      this.sourceNode = null;
    }
    if (this.silentGain) {
      try {
        this.silentGain.disconnect();
      } catch {}
      this.silentGain = null;
    }
    if (this.audioCtx) {
      try {
        void this.audioCtx.close();
      } catch {}
      this.audioCtx = null;
    }
    if (this.stream) {
      this.stream.getTracks().forEach((t) => t.stop());
      this.stream = null;
    }
    this.ackBuffer = null;
    this.setState("IDLE");
  }
}
