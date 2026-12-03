/**
 * Cliente WSS `/ws/voice` + fila WebAudio gapless (AudioBufferSourceNode) + Barge-in instantâneo (< 200 ms)
 * + fallback HTTP `/api/voice/transcribe` para F.R.Y.I.Vs.
 *
 * Alinhado ao protocolo do backend (`server.py` @app.websocket("/ws/voice")):
 * - Keepalive {"type": "ping"} a cada 25s
 * - Bloqueio E2EE no código 4423
 * - Envio de audio_utterance (plano ou cifrado E2EE AES-256-GCM)
 * - Barge-in imediato com limpeza de fila WebAudio
 * - Streaming de audio_chunk MP3 decodificado via decodeAudioData sem gaps
 */

import {
  appendE2EETokenToUrl,
  base64ToBytes,
  buildE2EEHeaders,
  bytesToBase64,
  decryptChatPayload,
  encryptChatPayload,
  type E2EEEnvelope,
} from "@/lib/e2ee";

export interface VoiceToolResult {
  tool: string;
  result: string;
}

export interface VoiceSocketCallbacks {
  onConnectionChange?: (connected: boolean) => void;
  onLocked?: () => void;
  onTranscription?: (text: string) => void;
  onChatResponse?: (response: string, tools?: VoiceToolResult[]) => void;
  onPlaybackStart?: () => void;
  onPlaybackEnd?: () => void;
  onTurnDone?: (info: { cancelled: boolean; empty: boolean }) => void;
  onError?: (message: string) => void;
}

export interface SendUtteranceOptions {
  profile: string;
  provider: string;
  sessionKey?: CryptoKey | null;
  sessionToken?: string | null;
  muteOutput?: boolean;
}

export class VoiceSocketClient {
  private ws: WebSocket | null = null;
  private callbacks: VoiceSocketCallbacks;
  private sessionToken: string | null = null;
  private sessionKey: CryptoKey | null = null;
  private muteOutput = false;

  private disposed = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectDelayMs = 1000;

  // WebAudio gapless playback
  private audioCtx: AudioContext | null = null;
  private gainNode: GainNode | null = null;
  private analyser: AnalyserNode | null = null;
  private analyserBuf: Uint8Array<ArrayBuffer> | null = null;
  private activeSources = new Set<AudioBufferSourceNode>();
  private nextPlayTime = 0;
  private playbackEpoch = 0;
  private isPlaying = false;
  private pendingDecodes = 0;
  private turnDonePending = false;
  private turnCancelled = false;
  private turnEmpty = false;
  private decodeChain: Promise<void> = Promise.resolve();

  constructor(callbacks: VoiceSocketCallbacks = {}) {
    this.callbacks = callbacks;
  }

  setCredentials(token: string | null, sessionKey: CryptoKey | null): void {
    const tokenChanged = this.sessionToken !== token;
    this.sessionToken = token;
    this.sessionKey = sessionKey;
    if (tokenChanged && !this.disposed && this.ws) {
      this.reconnectNow();
    }
  }

  setMuted(muted: boolean): void {
    this.muteOutput = muted;
    if (muted) {
      this.stopPlaybackOnly();
    }
  }

  isConnected(): boolean {
    return this.ws !== null && this.ws.readyState === WebSocket.OPEN;
  }

  isSpeaking(): boolean {
    return this.isPlaying || this.activeSources.size > 0 || this.pendingDecodes > 0;
  }

  getAudioLevel(): number {
    if (!this.isPlaying || !this.analyser || !this.analyserBuf) return 0;
    this.analyser.getByteFrequencyData(this.analyserBuf);
    let sum = 0;
    for (let i = 0; i < this.analyserBuf.length; i++) {
      sum += this.analyserBuf[i];
    }
    const avg = sum / (this.analyserBuf.length * 255);
    return Math.min(1, avg * 1.6);
  }

  private ensureAudioContext(): AudioContext {
    if (!this.audioCtx) {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      this.audioCtx = new AudioCtx();
      this.gainNode = this.audioCtx.createGain();
      this.analyser = this.audioCtx.createAnalyser();
      this.analyser.fftSize = 64;
      this.analyser.smoothingTimeConstant = 0.78;
      this.analyserBuf = new Uint8Array(new ArrayBuffer(this.analyser.frequencyBinCount));
      this.gainNode.connect(this.analyser);
      this.analyser.connect(this.audioCtx.destination);
    }
    if (this.audioCtx.state === "suspended") {
      this.audioCtx.resume().catch(() => {});
    }
    return this.audioCtx;
  }

  connect(): void {
    this.disposed = false;
    this.openSocket();
  }

  private reconnectNow(): void {
    this.clearTimers();
    if (this.ws) {
      try {
        this.ws.onclose = null;
        this.ws.close();
      } catch {}
      this.ws = null;
    }
    this.openSocket();
  }

  private clearTimers(): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private openSocket(): void {
    if (this.disposed) return;
    this.clearTimers();

    const protocol = location.protocol === "https:" ? "wss:" : "ws:";
    const baseUrl = `${protocol}//${location.host || "127.0.0.1:8000"}/ws/voice`;
    const wsUrl = appendE2EETokenToUrl(baseUrl, this.sessionToken);

    let ws: WebSocket;
    try {
      ws = new WebSocket(wsUrl);
    } catch {
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;

    ws.onopen = () => {
      if (this.disposed || this.ws !== ws) return;
      this.reconnectDelayMs = 1000;
      this.callbacks.onConnectionChange?.(true);
      this.pingTimer = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: "ping" }));
        }
      }, 25000);
    };

    ws.onclose = (ev) => {
      if (this.ws === ws) {
        this.ws = null;
      }
      this.clearTimers();
      this.callbacks.onConnectionChange?.(false);
      if (this.disposed) return;
      if (ev.code === 4423) {
        this.stopPlaybackOnly();
        this.callbacks.onLocked?.();
        return;
      }
      this.scheduleReconnect();
    };

    ws.onerror = () => {
      try {
        ws.close();
      } catch {}
    };

    ws.onmessage = (ev) => {
      void this.handleMessage(ev.data);
    };
  }

  private scheduleReconnect(): void {
    if (this.disposed) return;
    const delay = this.reconnectDelayMs;
    this.reconnectDelayMs = Math.min(delay * 2, 30000);
    this.reconnectTimer = setTimeout(() => this.openSocket(), delay);
  }

  private async unwrapPayload<T extends Record<string, unknown>>(
    data: Record<string, unknown>,
  ): Promise<T> {
    if (data.encrypted && data.e2ee && this.sessionKey) {
      return decryptChatPayload<T>(this.sessionKey, data.e2ee as E2EEEnvelope);
    }
    return data as T;
  }

  private async handleMessage(raw: unknown): Promise<void> {
    if (typeof raw !== "string") return;
    let data: Record<string, unknown>;
    try {
      data = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return;
    }

    const type = data.type;
    if (type === "pong" || type === "ready" || type === "barge_in_ack") {
      return;
    }

    if (type === "error") {
      this.callbacks.onError?.(String(data.detail || "Erro no canal de voz."));
      return;
    }

    if (type === "transcription") {
      try {
        const payload = await this.unwrapPayload<{ text?: string }>(data);
        if (payload.text) {
          this.callbacks.onTranscription?.(payload.text);
        }
      } catch {
        this.callbacks.onError?.("Falha ao descriptografar transcrição.");
      }
      return;
    }

    if (type === "chat_response") {
      try {
        const payload = await this.unwrapPayload<{
          response?: string;
          tools_executed?: VoiceToolResult[];
        }>(data);
        if (payload.response) {
          this.callbacks.onChatResponse?.(payload.response, payload.tools_executed);
        }
      } catch {
        this.callbacks.onError?.("Falha ao descriptografar resposta de voz.");
      }
      return;
    }

    if (type === "audio_chunk") {
      if (this.muteOutput) return;
      const epoch = this.playbackEpoch;
      this.pendingDecodes += 1;
      this.decodeChain = this.decodeChain
        .then(async () => {
          try {
            if (epoch !== this.playbackEpoch || this.muteOutput) return;
            const payload = await this.unwrapPayload<{
              audio_b64?: string;
              mime_type?: string;
            }>(data);
            if (!payload.audio_b64 || epoch !== this.playbackEpoch) return;
            const bytes = base64ToBytes(payload.audio_b64);
            await this.enqueueAudioBytes(bytes, epoch);
          } catch {
            // Ignora chunk corrompido sem travar a fila
          } finally {
            this.pendingDecodes = Math.max(0, this.pendingDecodes - 1);
            this.checkPlaybackComplete();
          }
        })
        .catch(() => {
          this.pendingDecodes = Math.max(0, this.pendingDecodes - 1);
          this.checkPlaybackComplete();
        });
      return;
    }

    if (type === "turn_done") {
      this.turnDonePending = true;
      this.turnCancelled = Boolean(data.cancelled);
      this.turnEmpty = Boolean(data.empty);
      this.checkPlaybackComplete();
    }
  }

  private async enqueueAudioBytes(bytes: Uint8Array<ArrayBuffer>, epoch: number): Promise<void> {
    if (epoch !== this.playbackEpoch || this.muteOutput) return;
    const ctx = this.ensureAudioContext();
    const arrayBuf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    const decoded = await ctx.decodeAudioData(arrayBuf);
    if (epoch !== this.playbackEpoch || this.muteOutput) return;

    const src = ctx.createBufferSource();
    src.buffer = decoded;
    src.connect(this.gainNode!);

    const now = ctx.currentTime;
    const startAt = Math.max(now + 0.01, this.nextPlayTime);
    this.nextPlayTime = startAt + decoded.duration;

    if (!this.isPlaying) {
      this.isPlaying = true;
      this.callbacks.onPlaybackStart?.();
    }

    this.activeSources.add(src);
    src.onended = () => {
      this.activeSources.delete(src);
      if (epoch === this.playbackEpoch) {
        this.checkPlaybackComplete();
      }
    };
    src.start(startAt);
  }

  private checkPlaybackComplete(): void {
    if (this.activeSources.size > 0 || this.pendingDecodes > 0) return;

    if (this.isPlaying) {
      this.isPlaying = false;
      this.nextPlayTime = 0;
      this.callbacks.onPlaybackEnd?.();
    }

    if (this.turnDonePending) {
      const cancelled = this.turnCancelled;
      const empty = this.turnEmpty;
      this.turnDonePending = false;
      this.turnCancelled = false;
      this.turnEmpty = false;
      this.callbacks.onTurnDone?.({ cancelled, empty });
    }
  }

  stopPlaybackOnly(): void {
    this.playbackEpoch += 1;
    this.pendingDecodes = 0;
    this.nextPlayTime = 0;
    for (const src of this.activeSources) {
      try {
        src.onended = null;
        src.stop(0);
        src.disconnect();
      } catch {}
    }
    this.activeSources.clear();
    if (this.isPlaying) {
      this.isPlaying = false;
      this.callbacks.onPlaybackEnd?.();
    }
  }

  /**
   * Barge-in imediato: silencia a fila WebAudio em < 5 ms e notifica o servidor
   * para cancelar a síntese/execução em andamento.
   */
  sendBargeIn(): void {
    this.stopPlaybackOnly();
    this.turnDonePending = false;
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      try {
        this.ws.send(JSON.stringify({ type: "barge_in" }));
      } catch {}
    }
  }

  async sendUtterance(wavBytes: Uint8Array, opts: SendUtteranceOptions): Promise<void> {
    if (typeof opts.muteOutput === "boolean") {
      this.muteOutput = opts.muteOutput;
    }
    const key = opts.sessionKey !== undefined ? opts.sessionKey : this.sessionKey;
    const token = opts.sessionToken !== undefined ? opts.sessionToken : this.sessionToken;

    this.turnDonePending = false;
    this.turnCancelled = false;
    this.turnEmpty = false;

    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      const audio_b64 = bytesToBase64(wavBytes);
      const rawPayload = {
        audio_b64,
        mime_type: "audio/wav",
        profile: opts.profile,
        provider: opts.provider,
      };
      if (key) {
        const e2ee = await encryptChatPayload(key, rawPayload);
        this.ws.send(JSON.stringify({ type: "audio_utterance", e2ee }));
      } else {
        this.ws.send(JSON.stringify({ type: "audio_utterance", ...rawPayload }));
      }
      return;
    }

    // Fallback HTTP `/api/voice/transcribe` caso WSS não esteja conectado
    await this.sendUtteranceHttpFallback(wavBytes, {
      ...opts,
      sessionToken: token,
    });
  }

  private async sendUtteranceHttpFallback(
    wavBytes: Uint8Array,
    opts: SendUtteranceOptions,
  ): Promise<void> {
    const qs = new URLSearchParams({
      profile: opts.profile,
      provider: opts.provider,
    });
    const bodyBuf = new ArrayBuffer(wavBytes.byteLength);
    new Uint8Array(bodyBuf).set(wavBytes);
    const res = await fetch(`/api/voice/transcribe?${qs.toString()}`, {
      method: "POST",
      headers: buildE2EEHeaders(opts.sessionToken, { "Content-Type": "audio/wav" }),
      body: new Blob([bodyBuf], { type: "audio/wav" }),
    });
    if (res.status === 423) {
      this.callbacks.onLocked?.();
      return;
    }
    if (!res.ok) {
      this.callbacks.onTurnDone?.({ cancelled: false, empty: true });
      return;
    }
    const data = (await res.json()) as {
      transcription?: string;
      response?: string;
      tools_executed?: VoiceToolResult[];
      has_audio?: boolean;
      audio_url?: string;
    };
    if (data.transcription) {
      this.callbacks.onTranscription?.(data.transcription);
    }
    if (data.response) {
      this.callbacks.onChatResponse?.(data.response, data.tools_executed);
    }
    if (data.has_audio && !this.muteOutput) {
      try {
        const audioUrl = appendE2EETokenToUrl(
          data.audio_url || `/api/audio/last?v=${Date.now()}`,
          opts.sessionToken,
        );
        const audioRes = await fetch(audioUrl, { cache: "no-store" });
        if (audioRes.ok) {
          const buf = await audioRes.arrayBuffer();
          const epoch = this.playbackEpoch;
          this.turnDonePending = true;
          await this.enqueueAudioBytes(new Uint8Array(buf), epoch);
          return;
        }
      } catch {
        // segue para turn_done
      }
    }
    this.callbacks.onTurnDone?.({ cancelled: false, empty: !data.transcription });
  }

  dispose(): void {
    this.disposed = true;
    this.clearTimers();
    this.stopPlaybackOnly();
    if (this.ws) {
      try {
        this.ws.onclose = null;
        this.ws.close();
      } catch {}
      this.ws = null;
    }
    if (this.audioCtx) {
      try {
        void this.audioCtx.close();
      } catch {}
      this.audioCtx = null;
    }
  }
}
