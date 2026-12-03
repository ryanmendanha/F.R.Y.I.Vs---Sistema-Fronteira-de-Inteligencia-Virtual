/**
 * AudioWorkletProcessor leve para F.R.Y.I.Vs Web/Cloud Mode (Zero ONNX/WASM):
 * - Downsample contínuo do sampleRate do navegador (44.1/48 kHz) para 16 kHz mono Float32.
 * - Detector impulsivo contínuo de 2 palmas (0.14s - 0.80s) rodando na thread de áudio,
 *   imune a throttling de abas em segundo plano.
 * - Transfere frames PCM de 512 amostras (32 ms) para a aba somente durante `capturing=true`.
 */

const TARGET_SAMPLE_RATE = 16000;
const FRAME_SIZE = 512; // 32 ms @ 16 kHz

class PcmCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ratio = sampleRate / TARGET_SAMPLE_RATE;
    this.srcPos = 0;
    this.prevSample = 0;

    this.frameBuf = new Float32Array(FRAME_SIZE);
    this.frameOffset = 0;

    // Estado do modo de captura e do detector impulsivo de 2 palmas (relógio por amostra @ 16 kHz)
    this.capturing = false;
    this.clapEnabled = true;
    this.clapSuppressed = false;
    this.totalSamples16k = 0;
    this.hotStreak = 0;
    this.prevHpSample = 0;
    this.lastClapSec = -10;
    this.lastTriggerSec = -10;
    this.clapTimes = [];

    this.port.onmessage = (ev) => {
      const msg = ev.data;
      if (!msg || typeof msg !== "object") return;
      if (msg.type === "config") {
        if (typeof msg.capturing === "boolean") {
          this.capturing = msg.capturing;
        }
        if (typeof msg.clapEnabled === "boolean") {
          this.clapEnabled = msg.clapEnabled;
          if (!this.clapEnabled) this.clapTimes = [];
        }
        if (typeof msg.suppressed === "boolean") {
          this.clapSuppressed = msg.suppressed;
          if (this.clapSuppressed) this.clapTimes = [];
        }
      }
    };
  }

  _analyzeClap(frame) {
    this.totalSamples16k += frame.length;
    if (!this.clapEnabled || this.clapSuppressed) {
      this.hotStreak = 0;
      return;
    }

    let peak = 0;
    let sumSq = 0;
    let hpSumSq = 0;
    let prev = this.prevHpSample;

    for (let i = 0; i < frame.length; i++) {
      const s = frame[i];
      const a = s < 0 ? -s : s;
      if (a > peak) peak = a;
      sumSq += s * s;
      const d = s - prev;
      hpSumSq += d * d;
      prev = s;
    }
    this.prevHpSample = prev;

    const rms = Math.sqrt(sumSq / frame.length) + 1e-6;
    if (rms > 0.055) {
      this.hotStreak += 1;
    } else {
      this.hotStreak = 0;
    }

    // Rejeita fala sustentada (> ~128 ms contínuos)
    if (this.hotStreak > 4) return;

    const nowSec = this.totalSamples16k / TARGET_SAMPLE_RATE;
    if (nowSec - this.lastTriggerSec < 2.4) return;

    const crest = peak / rms;
    const hfRatio = sumSq > 1e-9 ? hpSumSq / (sumSq * 2.0) : 0;

    if (peak < 0.24 || crest < 3.4 || hfRatio < 0.25) {
      if (this.clapTimes.length > 0 && nowSec - this.clapTimes[this.clapTimes.length - 1] > 0.85) {
        this.clapTimes = [];
      }
      return;
    }

    if (nowSec - this.lastClapSec < 0.14) return;
    this.lastClapSec = nowSec;
    this.clapTimes = this.clapTimes.filter((t) => nowSec - t <= 0.8);
    this.clapTimes.push(nowSec);

    if (this.clapTimes.length >= 2) {
      const gap = this.clapTimes[this.clapTimes.length - 1] - this.clapTimes[this.clapTimes.length - 2];
      if (gap >= 0.14 && gap <= 0.8) {
        this.clapTimes = [];
        this.lastTriggerSec = nowSec;
        this.port.postMessage({ type: "double_clap", gapSec: gap });
      }
    }
  }

  _emitFrame() {
    const out = this.frameBuf;
    let sumSq = 0;
    for (let i = 0; i < FRAME_SIZE; i++) {
      sumSq += out[i] * out[i];
    }
    const rms = Math.sqrt(sumSq / FRAME_SIZE);

    this._analyzeClap(out);

    if (this.capturing) {
      this.frameBuf = new Float32Array(FRAME_SIZE);
      this.frameOffset = 0;
      this.port.postMessage({ type: "pcm", frame: out, rms }, [out.buffer]);
    } else {
      this.frameOffset = 0;
    }
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || input.length === 0) return true;
    const ch0 = input[0];
    if (!ch0 || ch0.length === 0) return true;

    if (this.ratio === 1) {
      for (let i = 0; i < ch0.length; i++) {
        this.frameBuf[this.frameOffset++] = ch0[i];
        if (this.frameOffset >= FRAME_SIZE) {
          this._emitFrame();
        }
      }
      return true;
    }

    // Reamostragem linear contínua sem perda de fase entre blocos de 128 amostras
    const len = ch0.length;
    while (this.srcPos < len) {
      const idx = Math.floor(this.srcPos);
      const frac = this.srcPos - idx;
      const s0 = idx === 0 ? (frac === 0 ? ch0[0] : this.prevSample) : ch0[idx - 1];
      const s1 = ch0[idx];
      const sample = idx === 0 && frac === 0 ? s1 : s0 + (s1 - s0) * frac;

      this.frameBuf[this.frameOffset++] = sample;
      if (this.frameOffset >= FRAME_SIZE) {
        this._emitFrame();
      }
      this.srcPos += this.ratio;
    }
    this.srcPos -= len;
    this.prevSample = ch0[len - 1];

    return true;
  }
}

registerProcessor("pcm-capture-processor", PcmCaptureProcessor);
