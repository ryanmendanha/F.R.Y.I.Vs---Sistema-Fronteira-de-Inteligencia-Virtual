/**
 * Web Worker de inferência neural local (ONNX Runtime Web / WASM single-thread):
 * - Silero VAD (histerese pos=0.55, neg=0.35, redemptionMs=600)
 * - Pipeline openWakeWord: melspectrogram -> embedding_model -> fryivs.onnx (passo 1280 amostras / 80 ms)
 *   executado SOMENTE quando o Silero VAD detecta fala (economizando CPU/bateria em silêncio).
 * - Detecção de barge-in por fala sustentada (> 350 ms) durante reprodução de resposta.
 * - Captura de segmento de fala com pre-roll de 500 ms (Float32 16 kHz).
 */

import * as ort from "onnxruntime-web/wasm";

export type VoiceWorkerMode = "sleeping" | "listening" | "speaking" | "paused";

export type VoiceWorkerInMessage =
  | {
      type: "init";
      modelsBaseUrl?: string;
      ortBaseUrl?: string;
      wakeThreshold?: number;
      vadPosThreshold?: number;
      vadNegThreshold?: number;
      vadRedemptionMs?: number;
      bargeInMs?: number;
    }
  | { type: "pcm"; frame: Float32Array }
  | { type: "set_mode"; mode: VoiceWorkerMode; preservePreRoll?: boolean }
  | { type: "flush_capture" }
  | { type: "reset" };

export type VoiceWorkerOutMessage =
  | { type: "ready"; modelsLoaded: string[] }
  | { type: "error"; message: string }
  | { type: "vad_state"; speaking: boolean; prob: number }
  | { type: "wake_detected"; score: number }
  | { type: "speech_segment"; pcm: Float32Array; durationMs: number }
  | { type: "listen_timeout" }
  | { type: "barge_in_speech"; durationMs: number; prob: number };

const SAMPLE_RATE = 16000;
const VAD_FRAME_SAMPLES = 512; // 32 ms
const FRAME_MS = (VAD_FRAME_SAMPLES / SAMPLE_RATE) * 1000; // 32 ms
const OWW_STEP_SAMPLES = 1280; // 80 ms
const OWW_OVERLAP_SAMPLES = 480; // 160 * 3
const MEL_WINDOW_FRAMES = 76;
const MEL_BINS = 32;
const EMBEDDING_DIM = 96;
const FEATURE_FRAMES = 16;
const PRE_ROLL_SAMPLES = Math.round(SAMPLE_RATE * 0.5); // 500 ms = 8000 amostras
const MAX_CAPTURE_SAMPLES = SAMPLE_RATE * 12; // 12 s
const LISTEN_NO_SPEECH_MS = 6500;

interface WorkerScopeLike {
  location: Location;
  onmessage: ((ev: MessageEvent<VoiceWorkerInMessage>) => void) | null;
  postMessage: (msg: VoiceWorkerOutMessage, transfer?: Transferable[]) => void;
}

const workerScope = self as unknown as WorkerScopeLike;

let vadSession: ort.InferenceSession | null = null;
let melSession: ort.InferenceSession | null = null;
let embSession: ort.InferenceSession | null = null;
let wakeSession: ort.InferenceSession | null = null;

// Parâmetros configuráveis (equilibrados para chamada curta "FRYIVS" sem falsos positivos)
let wakeThreshold = 0.60;
let vadPosThreshold = 0.6;
let vadNegThreshold = 0.35;
let vadRedemptionMs = 600;
let wakeConsecutiveHits = 0;

// Estado Silero VAD (h, c: [2, 1, 64])
let vadH = new Float32Array(2 * 1 * 64);
let vadC = new Float32Array(2 * 1 * 64);
const vadSrTensor = new ort.Tensor("int64", BigInt64Array.from([BigInt(SAMPLE_RATE)]), []);

let vadSpeaking = false;
let vadSilenceMs = 0;

// Estado de modo
let mode: VoiceWorkerMode = "paused";

// Ring buffer de pre-roll (500 ms @ 16 kHz)
const preRollRing = new Float32Array(PRE_ROLL_SAMPLES);
let preRollWrite = 0;
let preRollFilled = 0;

// Captura de fala (modo listening)
let captureChunks: Float32Array[] = [];
let captureSamples = 0;
let captureSpeechStarted = false;
let captureSilenceMs = 0;
let listenElapsedMs = 0;

// Pipeline openWakeWord
let owwRawTail = new Float32Array(OWW_OVERLAP_SAMPLES); // últimos 480 samples int16-scaled
let owwPending = new Float32Array(OWW_STEP_SAMPLES * 2);
let owwPendingLen = 0;
const melRing = new Float32Array(MEL_WINDOW_FRAMES * MEL_BINS);
let melFramesCount = 0;
const featRing = new Float32Array(FEATURE_FRAMES * EMBEDDING_DIM);
let featFramesCount = 0;
let owwTailMs = 0;
let cachedSilenceEmb: Float32Array | null = null;
let lastWakeAt = 0;

// Fila sequencial para evitar chamadas concorrentes ao ORT WASM
const frameQueue: Float32Array[] = [];
let processingQueue = false;
let initialized = false;

function post(msg: VoiceWorkerOutMessage, transfer?: Transferable[]): void {
  if (transfer && transfer.length > 0) {
    workerScope.postMessage(msg, transfer);
  } else {
    workerScope.postMessage(msg);
  }
}

function resetVadState(): void {
  vadH.fill(0);
  vadC.fill(0);
  vadSpeaking = false;
  vadSilenceMs = 0;
}

function resetOwwState(): void {
  owwRawTail.fill(0);
  owwPendingLen = 0;
  owwTailMs = 0;
  wakeConsecutiveHits = 0;
  if (cachedSilenceEmb) {
    melRing.fill(2.0);
    melFramesCount = MEL_WINDOW_FRAMES;
    for (let i = 0; i < FEATURE_FRAMES; i++) {
      featRing.set(cachedSilenceEmb, i * EMBEDDING_DIM);
    }
    featFramesCount = FEATURE_FRAMES;
  } else {
    melRing.fill(0);
    melFramesCount = 0;
    featRing.fill(0);
    featFramesCount = 0;
  }
}

async function warmOwwWithSilence(): Promise<void> {
  owwRawTail.fill(0);
  owwPendingLen = 0;
  owwTailMs = 0;
  wakeConsecutiveHits = 0;
  melRing.fill(2.0);
  melFramesCount = MEL_WINDOW_FRAMES;

  if (!embSession) {
    featRing.fill(0);
    featFramesCount = 0;
    return;
  }

  const embOut = await embSession.run({
    input_1: new ort.Tensor("float32", melRing, [1, MEL_WINDOW_FRAMES, MEL_BINS, 1]),
  });
  const silenceEmb = (embOut.conv2d_19.data as Float32Array).subarray(0, EMBEDDING_DIM);
  cachedSilenceEmb = new Float32Array(silenceEmb);
  for (let i = 0; i < FEATURE_FRAMES; i++) {
    featRing.set(silenceEmb, i * EMBEDDING_DIM);
  }
  featFramesCount = FEATURE_FRAMES;
}

function resetCaptureState(): void {
  captureChunks = [];
  captureSamples = 0;
  captureSpeechStarted = false;
  captureSilenceMs = 0;
  listenElapsedMs = 0;
}

function pushPreRoll(frame: Float32Array): void {
  for (let i = 0; i < frame.length; i++) {
    preRollRing[preRollWrite] = frame[i];
    preRollWrite = (preRollWrite + 1) % PRE_ROLL_SAMPLES;
  }
  preRollFilled = Math.min(PRE_ROLL_SAMPLES, preRollFilled + frame.length);
}

function snapshotPreRoll(): Float32Array {
  const out = new Float32Array(preRollFilled);
  if (preRollFilled === 0) return out;
  const start = (preRollWrite - preRollFilled + PRE_ROLL_SAMPLES) % PRE_ROLL_SAMPLES;
  const firstPart = Math.min(preRollFilled, PRE_ROLL_SAMPLES - start);
  out.set(preRollRing.subarray(start, start + firstPart), 0);
  if (firstPart < preRollFilled) {
    out.set(preRollRing.subarray(0, preRollFilled - firstPart), firstPart);
  }
  return out;
}

function emitCapturedSegment(): void {
  if (captureSamples < SAMPLE_RATE * 0.2) {
    resetCaptureState();
    return;
  }
  const merged = new Float32Array(captureSamples);
  let offset = 0;
  for (const chunk of captureChunks) {
    merged.set(chunk, offset);
    offset += chunk.length;
  }
  const durationMs = Math.round((captureSamples / SAMPLE_RATE) * 1000);
  resetCaptureState();
  post({ type: "speech_segment", pcm: merged, durationMs }, [merged.buffer]);
}

async function runSileroVad(frame: Float32Array): Promise<number> {
  if (!vadSession) return 0;
  const inputTensor = new ort.Tensor("float32", frame, [1, VAD_FRAME_SAMPLES]);
  const hTensor = new ort.Tensor("float32", vadH, [2, 1, 64]);
  const cTensor = new ort.Tensor("float32", vadC, [2, 1, 64]);

  const out = await vadSession.run({
    input: inputTensor,
    sr: vadSrTensor,
    h: hTensor,
    c: cTensor,
  });

  const probData = out.output.data as Float32Array;
  const hnData = out.hn.data as Float32Array;
  const cnData = out.cn.data as Float32Array;
  vadH = new Float32Array(hnData);
  vadC = new Float32Array(cnData);

  return probData[0] ?? 0;
}

function appendMelFrames(newFrames: Float32Array, numNewFrames: number): void {
  const shiftFrames = Math.min(numNewFrames, MEL_WINDOW_FRAMES);
  if (melFramesCount + shiftFrames <= MEL_WINDOW_FRAMES) {
    melRing.set(
      newFrames.subarray(0, shiftFrames * MEL_BINS),
      melFramesCount * MEL_BINS,
    );
    melFramesCount += shiftFrames;
  } else {
    const keepFrames = MEL_WINDOW_FRAMES - shiftFrames;
    if (keepFrames > 0) {
      melRing.copyWithin(0, (MEL_WINDOW_FRAMES - keepFrames) * MEL_BINS, MEL_WINDOW_FRAMES * MEL_BINS);
    }
    const srcStart = (numNewFrames - shiftFrames) * MEL_BINS;
    melRing.set(
      newFrames.subarray(srcStart, srcStart + shiftFrames * MEL_BINS),
      keepFrames * MEL_BINS,
    );
    melFramesCount = MEL_WINDOW_FRAMES;
  }
}

function appendFeatureFrame(emb: Float32Array): void {
  if (featFramesCount < FEATURE_FRAMES) {
    featRing.set(emb.subarray(0, EMBEDDING_DIM), featFramesCount * EMBEDDING_DIM);
    featFramesCount += 1;
  } else {
    featRing.copyWithin(0, EMBEDDING_DIM, FEATURE_FRAMES * EMBEDDING_DIM);
    featRing.set(emb.subarray(0, EMBEDDING_DIM), (FEATURE_FRAMES - 1) * EMBEDDING_DIM);
  }
}

async function runOwwStep(stepInt16Float: Float32Array): Promise<void> {
  if (!melSession || !embSession || !wakeSession) return;

  // 1) Monta janela de 1760 amostras (480 overlap + 1280 novas)
  const melInput = new Float32Array(OWW_OVERLAP_SAMPLES + OWW_STEP_SAMPLES);
  melInput.set(owwRawTail, 0);
  melInput.set(stepInt16Float, OWW_OVERLAP_SAMPLES);
  owwRawTail.set(stepInt16Float.subarray(OWW_STEP_SAMPLES - OWW_OVERLAP_SAMPLES));

  // 2) melspectrogram.onnx: input [1, 1760] -> output [1, 1, 8, 32]
  const melOut = await melSession.run({
    input: new ort.Tensor("float32", melInput, [1, melInput.length]),
  });
  const rawMel = melOut.output.data as Float32Array;
  const numFrames = Math.floor(rawMel.length / MEL_BINS);
  if (numFrames <= 0) return;

  // Transformação padrão do openWakeWord: x / 10 + 2
  const transformed = new Float32Array(numFrames * MEL_BINS);
  for (let i = 0; i < transformed.length; i++) {
    transformed[i] = rawMel[i] / 10.0 + 2.0;
  }
  appendMelFrames(transformed, numFrames);

  if (melFramesCount < MEL_WINDOW_FRAMES) return;

  // 3) embedding_model.onnx: input_1 [1, 76, 32, 1] -> conv2d_19 [1, 1, 1, 96]
  const embOut = await embSession.run({
    input_1: new ort.Tensor("float32", melRing, [1, MEL_WINDOW_FRAMES, MEL_BINS, 1]),
  });
  const embData = embOut.conv2d_19.data as Float32Array;
  appendFeatureFrame(embData);

  if (featFramesCount < FEATURE_FRAMES) return;

  // 4) fryivs.onnx: input [1, 16, 96] -> output [1, 1]
  const wakeOut = await wakeSession.run({
    input: new ort.Tensor("float32", featRing, [1, FEATURE_FRAMES, EMBEDDING_DIM]),
  });
  const score = (wakeOut.output.data as Float32Array)[0] ?? 0;

  const now = Date.now();
  if (score >= Math.max(0.45, wakeThreshold - 0.07)) {
    wakeConsecutiveHits += 1;
  } else {
    wakeConsecutiveHits = 0;
  }

  // Exige 2 frames consecutivos positivos (160 ms) ou pico alto (>= 0.78) para evitar falsos positivos
  const confirmedWake =
    (score >= wakeThreshold && wakeConsecutiveHits >= 2) || score >= 0.78;

  if (confirmedWake && now - lastWakeAt >= 3000) {
    lastWakeAt = now;
    await warmOwwWithSilence();
    post({ type: "wake_detected", score });
  }
}

async function feedWakeWordFrame(frame: Float32Array): Promise<void> {
  // Converte Float32 [-1, 1] para escala int16 [-32768, 32767] exigida pelo openWakeWord
  if (owwPendingLen + frame.length > owwPending.length) {
    const next = new Float32Array(owwPendingLen + frame.length);
    next.set(owwPending.subarray(0, owwPendingLen), 0);
    owwPending = next;
  }
  for (let i = 0; i < frame.length; i++) {
    const s = Math.max(-1, Math.min(1, frame[i]));
    owwPending[owwPendingLen + i] = Math.round(s * 32767);
  }
  owwPendingLen += frame.length;

  while (owwPendingLen >= OWW_STEP_SAMPLES) {
    const chunk = owwPending.slice(0, OWW_STEP_SAMPLES);
    const remaining = owwPendingLen - OWW_STEP_SAMPLES;
    if (remaining > 0) {
      owwPending.copyWithin(0, OWW_STEP_SAMPLES, owwPendingLen);
    }
    owwPendingLen = remaining;
    await runOwwStep(chunk);
  }
}

async function processFrame(frame: Float32Array): Promise<void> {
  if (!initialized || mode === "paused") return;
  if (frame.length !== VAD_FRAME_SAMPLES) return;

  pushPreRoll(frame);

  const prob = await runSileroVad(frame);
  const prevSpeaking = vadSpeaking;

  if (!vadSpeaking) {
    if (prob >= vadPosThreshold) {
      vadSpeaking = true;
      vadSilenceMs = 0;
    }
  } else {
    if (prob < vadNegThreshold) {
      vadSilenceMs += FRAME_MS;
      if (vadSilenceMs >= vadRedemptionMs) {
        vadSpeaking = false;
        vadSilenceMs = 0;
      }
    } else {
      vadSilenceMs = 0;
    }
  }

  if (vadSpeaking !== prevSpeaking) {
    post({ type: "vad_state", speaking: vadSpeaking, prob });
  }

  if (mode === "sleeping") {
    // Executa o pipeline openWakeWord quando Silero VAD detectar fala + cauda de 480 ms pós-fala
    // (capturando o offset_tail=1280 onde fryivs.onnx atinge pico 0.99)
    if (vadSpeaking) {
      owwTailMs = 480;
      await feedWakeWordFrame(frame);
    } else if (owwTailMs > 0) {
      owwTailMs = Math.max(0, owwTailMs - FRAME_MS);
      await feedWakeWordFrame(frame);
      if (owwTailMs === 0) {
        wakeConsecutiveHits = 0;
      }
    }
    return;
  }

  if (mode === "speaking") {
    // Não dispara barge-in automático por VAD (eco das caixas de som causava loop infinito de escuta).
    // Para interromper a fala, o usuário pode clicar no botão de microfone ou em Parar (X).
    return;
  }

  if (mode === "listening") {
    listenElapsedMs += FRAME_MS;
    if (!captureSpeechStarted) {
      if (vadSpeaking || prob >= vadPosThreshold) {
        captureSpeechStarted = true;
        captureSilenceMs = 0;
        const pre = snapshotPreRoll();
        if (pre.length > 0) {
          captureChunks.push(pre);
          captureSamples += pre.length;
        }
      } else if (listenElapsedMs >= LISTEN_NO_SPEECH_MS) {
        resetCaptureState();
        post({ type: "listen_timeout" });
      }
    } else {
      captureChunks.push(new Float32Array(frame));
      captureSamples += frame.length;

      if (prob < vadNegThreshold) {
        captureSilenceMs += FRAME_MS;
      } else if (prob >= vadPosThreshold) {
        captureSilenceMs = 0;
      }

      const cmdRedemptionMs = Math.max(vadRedemptionMs, 850);
      if (captureSilenceMs >= cmdRedemptionMs || captureSamples >= MAX_CAPTURE_SAMPLES) {
        emitCapturedSegment();
      }
    }
  }
}

async function drainQueue(): Promise<void> {
  if (processingQueue) return;
  processingQueue = true;
  try {
    while (frameQueue.length > 0) {
      const next = frameQueue.shift();
      if (next) {
        await processFrame(next);
      }
    }
  } catch (err) {
    post({
      type: "error",
      message: err instanceof Error ? err.message : String(err),
    });
  } finally {
    processingQueue = false;
  }
}

async function initModels(msg: Extract<VoiceWorkerInMessage, { type: "init" }>): Promise<void> {
  try {
    if (typeof msg.wakeThreshold === "number") wakeThreshold = msg.wakeThreshold;
    if (typeof msg.vadPosThreshold === "number") vadPosThreshold = msg.vadPosThreshold;
    if (typeof msg.vadNegThreshold === "number") vadNegThreshold = msg.vadNegThreshold;
    if (typeof msg.vadRedemptionMs === "number") vadRedemptionMs = msg.vadRedemptionMs;

    const origin = workerScope.location.origin;
    const ortPath = new URL(msg.ortBaseUrl || "/static/ort/", origin).href;
    const modelsBase = new URL(msg.modelsBaseUrl || "/static/models/", origin).href;

    // Single-thread WASM: dispensa COOP/COEP e funciona em qualquer host HTTPS/localhost
    ort.env.wasm.wasmPaths = ortPath;
    ort.env.wasm.numThreads = 1;
    ort.env.wasm.simd = true;

    const sessionOpts: ort.InferenceSession.SessionOptions = {
      executionProviders: ["wasm"],
      graphOptimizationLevel: "all",
    };

    const [sVad, sMel, sEmb, sWake] = await Promise.all([
      ort.InferenceSession.create(`${modelsBase}silero_vad.onnx`, sessionOpts),
      ort.InferenceSession.create(`${modelsBase}melspectrogram.onnx`, sessionOpts),
      ort.InferenceSession.create(`${modelsBase}embedding_model.onnx`, sessionOpts),
      ort.InferenceSession.create(`${modelsBase}fryivs.onnx`, sessionOpts),
    ]);

    vadSession = sVad;
    melSession = sMel;
    embSession = sEmb;
    wakeSession = sWake;
    resetVadState();
    resetCaptureState();
    await warmOwwWithSilence();
    initialized = true;

    post({
      type: "ready",
      modelsLoaded: [
        "silero_vad.onnx",
        "melspectrogram.onnx",
        "embedding_model.onnx",
        "fryivs.onnx",
      ],
    });
  } catch (err) {
    post({
      type: "error",
      message: `Falha ao inicializar modelos ONNX/WASM: ${
        err instanceof Error ? err.message : String(err)
      }`,
    });
  }
}

workerScope.onmessage = (ev: MessageEvent<VoiceWorkerInMessage>) => {
  const msg = ev.data;
  if (!msg) return;

  if (msg.type === "init") {
    void initModels(msg);
    return;
  }

  if (msg.type === "set_mode") {
    mode = msg.mode;
    owwTailMs = 0;
    wakeConsecutiveHits = 0;
    if (mode === "listening") {
      resetCaptureState();
      if (msg.preservePreRoll) {
        const pre = snapshotPreRoll();
        if (pre.length > 0) {
          captureChunks.push(pre);
          captureSamples += pre.length;
          captureSpeechStarted = true;
        }
      }
    } else if (mode === "sleeping") {
      resetCaptureState();
    } else if (mode === "paused") {
      frameQueue.length = 0;
      resetCaptureState();
    }
    return;
  }

  if (msg.type === "flush_capture") {
    if (mode === "listening" && captureSamples > 0) {
      emitCapturedSegment();
    } else {
      resetCaptureState();
    }
    return;
  }

  if (msg.type === "reset") {
    frameQueue.length = 0;
    resetVadState();
    resetOwwState();
    resetCaptureState();
    wakeConsecutiveHits = 0;
    return;
  }

  if (msg.type === "pcm") {
    if (!initialized || mode === "paused") return;
    // Evita acúmulo de latência em dispositivos lentos
    if (frameQueue.length >= 24) {
      frameQueue.shift();
    }
    frameQueue.push(msg.frame);
    void drainQueue();
  }
};
