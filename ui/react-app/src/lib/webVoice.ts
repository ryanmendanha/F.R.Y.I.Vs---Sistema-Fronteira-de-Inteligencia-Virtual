/**
 * Motor de Voz Neural no Navegador (`WebVoiceEngine`) para F.R.Y.I.Vs Web/Cloud Mode:
 * - Um único `MediaStream` (AEC/NS/AGC) conectado a um `AudioWorkletNode` (`pcm-capture.worklet.js`).
 * - Encoder WAV PCM16 mono 16 kHz (compatível com Safari/iOS/Firefox/Chrome).
 * - Pré-cache do áudio de confirmação `GET /api/audio/senhor` (reprodução em ~0 ms ao acordar).
 * - Máquina de estados: SLEEPING -> WAKE_ACK -> LISTENING_CMD -> PROCESSING (+ SPEAKING para barge-in).
 * - Suporte a frase única ("FRYIVS, que horas são?"), 2 palmas (0.14s–0.80s) e barge-in local durante fala.
 */

import { buildE2EEHeaders } from "@/lib/e2ee";
import { WakeWordWasmController } from "@/lib/wakeWordWasm";

export type WebVoiceState =
  | "IDLE"
  | "SLEEPING"
  | "WAKE_ACK"
  | "LISTENING_CMD"
  | "PROCESSING"
  | "SPEAKING";

export interface WebVoiceEngineCallbacks {
  onStateChange?: (state: WebVoiceState) => void;
  onReady?: () => void;
  onWake?: (source: "wake_word" | "double_clap" | "manual", score?: number) => void;
  onUtteranceReady?: (wavBytes: Uint8Array, durationMs: number) => void;
  onBargeIn?: () => void;
  onLevel?: (level: number) => void;
  onPermissionDenied?: (reason: string) => void;
  onError?: (message: string) => void;
}

export interface WebVoiceEngineOptions {
  e2eeToken?: string | null;
  clapEnabled?: boolean;
  wakeThreshold?: number;
  workletUrl?: string;
  modelsBaseUrl?: string;
  ortBaseUrl?: string;
  callbacks?: WebVoiceEngineCallbacks;
}

/**
 * Codifica PCM Float32 [-1, 1] mono em arquivo WAV PCM 16-bit signed little-endian.
 * Compatível com todos os navegadores (Safari/iOS, Firefox, Chrome) e Gemini STT.
 */
export function encodeWavPcm16(samples: Float32Array, sampleRate = 16000): Uint8Array {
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
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // PCM format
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
  private worker: WakeWordWasmController | null = null;

  private ackBuffer: AudioBuffer | null = null;
  private ackSource: AudioBufferSourceNode | null = null;
  private ackTimer: ReturnType<typeof setTimeout> | null = null;

  private state: WebVoiceState = "IDLE";
  private running = false;
  private muted = false;
  private clapEnabled = true;
  private vadCurrentlySpeaking = false;
  private e2eeToken: string | null = null;
  private options: WebVoiceEngineOptions;
  private callbacks: WebVoiceEngineCallbacks;

  constructor(options: WebVoiceEngineOptions = {}) {
    this.options = options;
    this.callbacks = options.callbacks ?? {};
    this.e2eeToken = options.e2eeToken ?? null;
    this.clapEnabled = options.clapEnabled ?? true;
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
    const suppressClaps = this.muted || this.state !== "SLEEPING";
    this.workletNode.port.postMessage({
      type: "config",
      clapEnabled: this.clapEnabled,
      suppressed: suppressClaps,
    });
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
      this.worker?.setMode("paused");
      if (this.running) this.setState("SLEEPING");
    } else if (this.running && this.state === "SLEEPING") {
      this.worker?.setMode("sleeping");
    }
    this.syncWorkletConfig();
  }

  /**
   * Informa ao motor quando a IA está falando (ativa detecção neural de barge-in)
   * ou terminou de falar (volta para SLEEPING).
   */
  setSpeaking(speaking: boolean): void {
    if (!this.running || this.muted) return;
    if (speaking) {
      this.stopAckAudio();
      this.setState("SPEAKING");
      this.worker?.setMode("speaking");
    } else if (this.state === "SPEAKING" || this.state === "PROCESSING") {
      this.returnToSleeping();
    }
  }

  returnToSleeping(): void {
    if (!this.running) return;
    this.stopAckAudio();
    this.setState("SLEEPING");
    if (!this.muted) {
      this.worker?.setMode("sleeping");
    }
  }

  /**
   * Clique manual no botão de microfone:
   * - Em SPEAKING: executa barge-in imediato e começa a escutar o novo comando.
   * - Em LISTENING_CMD: encerra captura imediatamente e envia o áudio coletado.
   * - Em SLEEPING/PROCESSING: abre escuta de comando imediatamente.
   */
  triggerManualListen(): void {
    if (!this.running || this.muted) return;

    if (this.audioCtx?.state === "suspended") {
      this.audioCtx.resume().catch(() => {});
    }

    if (this.state === "LISTENING_CMD") {
      this.worker?.flushCapture();
      return;
    }

    if (this.state === "SPEAKING") {
      this.callbacks.onBargeIn?.();
      this.callbacks.onWake?.("manual");
      this.enterListeningMode(false);
      return;
    }

    this.callbacks.onWake?.("manual");
    this.enterListeningMode(false);
  }

  private enterListeningMode(preservePreRoll: boolean): void {
    this.stopAckAudio();
    this.setState("LISTENING_CMD");
    this.worker?.setMode("listening", preservePreRoll);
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
            this.enterListeningMode(false);
          }
        };
        src.onended = done;
        // Fallback de segurança caso onended não dispare em algum navegador
        const maxWaitMs = Math.max(350, Math.min(2000, Math.round(this.ackBuffer.duration * 1000) + 120));
        this.ackTimer = setTimeout(done, maxWaitMs);
        src.start(0);
        return;
      } catch {
        // segue direto para escuta
      }
    }

    // Sem ack em cache: entra direto em LISTENING_CMD
    this.enterListeningMode(false);
  }

  private handleWakeWordDetected(score: number): void {
    if (!this.running || this.muted || this.state !== "SLEEPING") return;

    this.setState("WAKE_ACK");
    this.callbacks.onWake?.("wake_word", score);

    // Suporte a frase única ("FRYIVS, que horas são?"):
    // Aguarda 200 ms: se o usuário continuou falando sem pausa, pula o "Senhor?" e já captura com pre-roll!
    this.ackTimer = setTimeout(() => {
      this.ackTimer = null;
      if (!this.running || this.state !== "WAKE_ACK") return;
      if (this.vadCurrentlySpeaking) {
        this.enterListeningMode(true);
      } else {
        this.playAckAndListen();
      }
    }, 200);
  }

  private handleDoubleClapDetected(): void {
    if (!this.running || this.muted || !this.clapEnabled || this.state !== "SLEEPING") return;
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
    } catch {
      // Pré-cache é opcional; se falhar, entra direto em LISTENING_CMD
    }
  }

  async start(): Promise<boolean> {
    if (this.running) return true;
    if (!navigator.mediaDevices?.getUserMedia) {
      this.callbacks.onPermissionDenied?.(
        "Microfone indisponível neste navegador (requer HTTPS ou localhost).",
      );
      return false;
    }

    try {
      // 1) Único MediaStream compartilhado para VAD, Wake Word, 2 Palmas, Barge-in e Captura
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
      // 2) AudioContext + AudioWorklet (16 kHz downsampling + 2 palmas sem queda de frame)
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

      // Mantém o grafo AudioWorklet ativo sem ecoar o microfone nos alto-falantes
      this.silentGain = this.audioCtx.createGain();
      this.silentGain.gain.value = 0;
      this.sourceNode.connect(this.workletNode);
      this.workletNode.connect(this.silentGain);
      this.silentGain.connect(this.audioCtx.destination);

      // 3) Inicializa Web Worker ONNX/WASM (Silero VAD + openWakeWord fryivs.onnx)
      this.worker = new WakeWordWasmController({
        modelsBaseUrl: this.options.modelsBaseUrl ?? "/static/models/",
        ortBaseUrl: this.options.ortBaseUrl ?? "/static/ort/",
        wakeThreshold: this.options.wakeThreshold ?? 0.60,
        vadPosThreshold: 0.6,
        vadNegThreshold: 0.35,
        vadRedemptionMs: 600,
        bargeInMs: 350,
        onVadState: (speaking) => {
          this.vadCurrentlySpeaking = speaking;
        },
        onWakeDetected: (score) => {
          this.handleWakeWordDetected(score);
        },
        onSpeechSegment: (pcm, durationMs) => {
          if (!this.running) return;
          this.setState("PROCESSING");
          this.worker?.setMode("paused");
          const wav = encodeWavPcm16(pcm, 16000);
          this.callbacks.onUtteranceReady?.(wav, durationMs);
        },
        onListenTimeout: () => {
          if (this.running && this.state === "LISTENING_CMD") {
            this.returnToSleeping();
          }
        },
        onBargeInSpeech: () => {
          if (!this.running || this.muted || this.state !== "SPEAKING") return;
          this.callbacks.onBargeIn?.();
          this.enterListeningMode(true);
        },
        onError: (msg) => {
          this.callbacks.onError?.(msg);
        },
      });

      await this.worker.init();

      // 4) Liga o fluxo de frames 512 @ 16 kHz e eventos de 2 palmas do AudioWorklet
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
          if (this.state === "LISTENING_CMD") {
            this.callbacks.onLevel?.(Math.min(1, data.rms * 5.5));
          }
          if (!this.muted && this.worker?.isReady()) {
            this.worker.postPcmFrame(data.frame);
          }
        }
      };

      this.running = true;
      this.setState("SLEEPING");
      this.worker.setMode(this.muted ? "paused" : "sleeping");
      this.syncWorkletConfig();

      // Pré-carrega o áudio "Senhor?" em paralelo (~0 ms ao acordar)
      void this.preloadSenhorAck();

      this.callbacks.onReady?.();
      return true;
    } catch (err) {
      this.stop();
      this.callbacks.onError?.(
        `Falha ao iniciar escuta neural: ${err instanceof Error ? err.message : String(err)}`,
      );
      return false;
    }
  }

  stop(): void {
    this.running = false;
    this.stopAckAudio();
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
    if (this.worker) {
      this.worker.dispose();
      this.worker = null;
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
    this.vadCurrentlySpeaking = false;
    this.setState("IDLE");
  }
}
