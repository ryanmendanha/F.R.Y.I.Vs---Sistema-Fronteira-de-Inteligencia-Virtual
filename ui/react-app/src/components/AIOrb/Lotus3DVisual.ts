import * as THREE from "three";
import type { AIOrbState } from "./types";

export interface LotusModeParams {
  open: number;
  spin: number;
  glow: number;
  think: number;
  speak: number;
  listen: number;
  orbit: number;
  rise: number;
}

export const LOTUS_MODES: Record<AIOrbState, LotusModeParams> = {
  idle: { open: 1.0, spin: 0.18, glow: 0.68, think: 0, speak: 0, listen: 0, orbit: 0.25, rise: 1.0 },
  listening: { open: 0.94, spin: 0.1, glow: 0.78, think: 0, speak: 0, listen: 1, orbit: 0.35, rise: 0.85 },
  thinking: { open: 0.62, spin: 1.1, glow: 0.85, think: 1, speak: 0, listen: 0, orbit: 2.2, rise: 0.4 },
  speaking: { open: 1.08, spin: 0.3, glow: 0.92, think: 0, speak: 1, listen: 0, orbit: 0.5, rise: 1.4 },
};

const PETAL_VERTEX_SHADER = `
varying vec2 vUv;
varying vec3 vN;
varying vec3 vV;
void main() {
  vUv = uv;
  vN = normalize(normalMatrix * normal);
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  vV = -mv.xyz;
  gl_Position = projectionMatrix * mv;
}
`;

const PETAL_FRAGMENT_SHADER = `
uniform float uTime, uInt, uThink, uSpeak, uPhase, uLayer;
varying vec2 vUv;
varying vec3 vN;
varying vec3 vV;

float prof(float u) {
  u = clamp(u, 0.0, 1.0);
  return pow(max(sin(3.14159 * pow(u, 0.75)), 0.0), 0.85) + 0.1 * (1.0 - u) * (1.0 - u);
}

float fr(float s, float side) {
  float y = vUv.y;
  float yy = y / s;
  if (yy > 1.0) return 0.0;
  float r = s * prof(yy) / max(prof(y), 0.05);
  return smoothstep(0.04, 0.0, abs(side - r)) * smoothstep(0.0, 0.12, y);
}

void main() {
  vec3 n = normalize(vN);
  vec3 v = normalize(vV);
  float f = pow(1.0 - abs(dot(n, v)), 2.0);
  float side = abs(vUv.x * 2.0 - 1.0);
  float edge = smoothstep(0.72, 1.0, side);
  float vein = pow(abs(sin((vUv.x - 0.5) * 26.0 * (0.25 + vUv.y))), 24.0) * 0.35;
  float base = pow(1.0 - vUv.y, 1.6);
  float wave = 0.5 + 0.5 * sin(vUv.y * 7.0 - uTime * 4.0 + uPhase);
  float shim = uThink * pow(wave, 6.0) * 0.8 + uSpeak * 0.25 * (0.5 + 0.5 * sin(vUv.y * 5.0 - uTime * 6.0 + uPhase));
  float frc = (fr(0.62, side) + 0.8 * fr(0.384, side) + 0.6 * fr(0.238, side)) * 0.35;
  float k = clamp(base * (0.55 + 0.5 * uLayer) + f * 0.5 + edge * 0.45 + vein + shim + frc * 0.5, 0.0, 1.0);
  float g = clamp(1.0 - vUv.y + uLayer * 0.3, 0.0, 1.0);
  vec3 c = mix(vec3(0.18, 0.24, 1.0), vec3(0.6, 0.2, 1.0), smoothstep(0.0, 0.55, g));
  c = mix(c, vec3(1.0, 0.3, 0.85), smoothstep(0.45, 1.0, g));
  c = mix(c, vec3(0.98, 0.84, 1.0), clamp(k * k * 0.26, 0.0, 1.0));
  float a = (0.20 + 0.24 * base + f * 0.36 + edge * 0.32 + shim * 0.25 + frc * 0.35) * (0.75 + 0.25 * uLayer) * 0.30;
  gl_FragColor = vec4(c * uInt, a);
}
`;

function createGlowTexture(): THREE.CanvasTexture {
  const c = document.createElement("canvas");
  c.width = 256;
  c.height = 256;
  const g = c.getContext("2d")!;
  const r = g.createRadialGradient(128, 128, 0, 128, 128, 128);
  r.addColorStop(0, "rgba(235,185,255,0.82)");
  r.addColorStop(0.28, "rgba(168,72,240,0.38)");
  r.addColorStop(0.62, "rgba(62,24,175,0.12)");
  r.addColorStop(1, "rgba(0,0,0,0)");
  g.fillStyle = r;
  g.fillRect(0, 0, 256, 256);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function createPetalGeometry(len: number, wd: number, curve: number): THREE.BufferGeometry {
  const N = 14;
  const M = 8;
  const pos: number[] = [];
  const uv: number[] = [];
  const idx: number[] = [];
  for (let i = 0; i <= N; i++) {
    const u = i / N;
    const s = Math.max(0, Math.sin(Math.PI * Math.pow(u, 0.75)));
    const w = wd * (Math.pow(s, 0.85) + 0.1 * (1 - u) * (1 - u));
    for (let j = 0; j <= M; j++) {
      const v = (j / M) * 2 - 1;
      const x = v * w;
      pos.push(x, u * len, curve * u * u * len + (0.35 * x * x) / wd);
      uv.push(j / M, u);
    }
  }
  for (let i = 0; i < N; i++) {
    for (let j = 0; j < M; j++) {
      const a = i * (M + 1) + j;
      const b = a + M + 1;
      idx.push(a, b, a + 1, b, b + 1, a + 1);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute("uv", new THREE.Float32BufferAttribute(uv, 2));
  g.setIndex(idx);
  g.computeVertexNormals();
  return g;
}

function hexPath(g: CanvasRenderingContext2D, cx: number, cy: number, r: number) {
  g.beginPath();
  for (let i = 0; i < 6; i++) {
    const a = (Math.PI / 3) * i;
    const x = cx + r * Math.cos(a);
    const y = cy + r * Math.sin(a);
    if (i) g.lineTo(x, y);
    else g.moveTo(x, y);
  }
  g.closePath();
}

const HUD_WORDS = [
  "PROGRAM",
  "RESET",
  "DADOS",
  "ANALISANDO",
  "MEMORIA",
  "SYNC",
  "INDEXANDO",
  "CONTEXTO",
  "VETOR",
  "0x3FA9",
  "LLM",
  "PROCESSANDO",
];

function createBandTexture(): THREE.CanvasTexture {
  const c = document.createElement("canvas");
  c.width = 2048;
  c.height = 256;
  const g = c.getContext("2d")!;
  const cy = "#c58bff";
  g.strokeStyle = cy;
  g.fillStyle = cy;
  g.lineWidth = 4;
  g.beginPath();
  g.moveTo(0, 14);
  g.lineTo(2048, 14);
  g.moveTo(0, 242);
  g.lineTo(2048, 242);
  g.stroke();

  let x = 24;
  while (x < 1990) {
    const k = Math.random();
    if (k < 0.5) {
      g.font = "bold 72px monospace";
      const w = HUD_WORDS[(Math.random() * HUD_WORDS.length) | 0];
      g.fillText(w, x, 150);
      x += g.measureText(w).width + 50;
    } else if (k < 0.7) {
      hexPath(g, x + 55, 128, 55);
      g.stroke();
      x += 135;
    } else if (k < 0.85) {
      hexPath(g, x + 45, 128, 45);
      g.fill();
      hexPath(g, x + 130, 128, 45);
      g.fill();
      x += 210;
    } else {
      for (let i = 0; i < 4; i++) {
        for (let j = 0; j < 5; j++) {
          if (Math.random() < 0.55) g.fillRect(x + i * 26, 60 + j * 26, 20, 20);
        }
      }
      x += 140;
    }
  }
  const t = new THREE.CanvasTexture(c);
  t.wrapS = THREE.RepeatWrapping;
  t.repeat.x = 1.25;
  return t;
}

function createPacketTexture(kind: number, word?: string): THREE.CanvasTexture {
  const c = document.createElement("canvas");
  c.width = kind === 3 ? 256 : 128;
  c.height = 128;
  const g = c.getContext("2d")!;
  const cy = "#c58bff";
  g.strokeStyle = cy;
  g.fillStyle = cy;
  g.lineWidth = 5;
  if (kind === 0) {
    hexPath(g, 64, 64, 52);
    g.stroke();
    g.globalAlpha = 0.5;
    hexPath(g, 64, 64, 30);
    g.stroke();
  } else if (kind === 1) {
    hexPath(g, 64, 64, 48);
    g.fill();
  } else if (kind === 2) {
    for (let i = 0; i < 5; i++) {
      for (let j = 0; j < 5; j++) {
        if (Math.random() < 0.5) g.fillRect(14 + i * 20, 14 + j * 20, 16, 16);
      }
    }
  } else {
    g.strokeRect(6, 30, 244, 68);
    g.font = "bold 36px monospace";
    g.fillText(word || "SYNC", 20, 76);
  }
  return new THREE.CanvasTexture(c);
}

const smoothstep = (x: number, a: number, b: number) => {
  const v = Math.max(0, Math.min(1, (x - a) / (b - a)));
  return v * v * (3 - 2 * v);
};

export interface LotusSceneHandle {
  update: (
    dt: number,
    elapsed: number,
    state: AIOrbState,
    audioLevel: number,
    muted: boolean,
    bloomSeconds?: number,
  ) => void;
  resize: (width: number, height: number) => void;
  dispose: () => void;
}

export function createLotusScene(canvas: HTMLCanvasElement, width: number, height: number): LotusSceneHandle {
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: false });
  const isTouch = typeof window !== "undefined" && window.matchMedia("(pointer: coarse)").matches;
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, isTouch ? 1.5 : 2));
  renderer.setClearColor(0x02040a, 1);
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 0.82;

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(45, width / Math.max(1, height), 0.1, 100);

  const applyCameraSize = (w: number, h: number) => {
    const safeW = Math.max(10, w);
    const safeH = Math.max(10, h);
    renderer.setSize(safeW, safeH, false);
    camera.aspect = safeW / safeH;
    const isPortraitMobile = camera.aspect < 0.72;
    camera.position.set(0, isPortraitMobile ? 0.65 : 0.72, isPortraitMobile ? 11.8 : camera.aspect < 0.9 ? 11.0 : 9.6);
    camera.lookAt(0, isPortraitMobile ? 0.42 : 0.55, 0);
    camera.updateProjectionMatrix();
  };
  applyCameraSize(width, height);

  const disposables: Array<{ dispose: () => void }> = [];
  const glowTex = createGlowTexture();
  disposables.push(glowTex);

  const makeSprite = (opacity: number) => {
    const mat = new THREE.SpriteMaterial({
      map: glowTex,
      transparent: true,
      opacity,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    disposables.push(mat);
    return new THREE.Sprite(mat);
  };

  const halo = makeSprite(0.26);
  halo.position.set(0, 0.8, -0.5);
  scene.add(halo);

  const core = makeSprite(0.3);
  core.position.set(0, 0.72, -0.08);
  scene.add(core);

  const sharedUniforms = {
    uTime: { value: 0 },
    uInt: { value: 1 },
    uThink: { value: 0 },
    uSpeak: { value: 0 },
  };

  const flower = new THREE.Group();
  scene.add(flower);

  const ringSpecs = [
    { n: 8, len: 1.75, w: 0.82, tilt: 1.38, curve: -0.05, y: 0 },
    { n: 8, len: 1.65, w: 0.78, tilt: 1.02, curve: -0.12, y: 0.04 },
    { n: 7, len: 1.5, w: 0.68, tilt: 0.66, curve: -0.18, y: 0.08 },
    { n: 5, len: 1.25, w: 0.62, tilt: 0.34, curve: -0.15, y: 0.12 },
    { n: 3, len: 0.95, w: 0.55, tilt: 0.1, curve: -0.1, y: 0.16 },
  ];

  const petals: Array<{ h: THREE.Object3D; base: number; ph: number; ri: number; mat: THREE.ShaderMaterial }> = [];
  const ringGroups: THREE.Group[] = [];

  ringSpecs.forEach((r, ri) => {
    const rg = new THREE.Group();
    rg.position.y = r.y;
    flower.add(rg);
    ringGroups.push(rg);

    const geo = createPetalGeometry(r.len, r.w, r.curve);
    disposables.push(geo);

    for (let i = 0; i < r.n; i++) {
      const piv = new THREE.Object3D();
      piv.rotation.y = (i / r.n) * Math.PI * 2;
      const h = new THREE.Object3D();
      piv.add(h);

      const mat = new THREE.ShaderMaterial({
        uniforms: {
          uTime: sharedUniforms.uTime,
          uInt: sharedUniforms.uInt,
          uThink: sharedUniforms.uThink,
          uSpeak: sharedUniforms.uSpeak,
          uPhase: { value: Math.random() * 6.28 },
          uLayer: { value: ri / 4 },
        },
        vertexShader: PETAL_VERTEX_SHADER,
        fragmentShader: PETAL_FRAGMENT_SHADER,
        transparent: true,
        side: THREE.DoubleSide,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
      });
      disposables.push(mat);

      const mesh = new THREE.Mesh(geo, mat);
      h.add(mesh);
      rg.add(piv);
      petals.push({ h, base: r.tilt, ph: Math.random() * 6.28, ri, mat });
    }
    rg.rotation.y = (ri % 2) * (Math.PI / r.n);
  });

  const stemGeo = new THREE.CylinderGeometry(0.025, 0.025, 5, 8);
  const stemMat = new THREE.MeshBasicMaterial({ color: 0x2a1060, transparent: true, opacity: 0.45 });
  disposables.push(stemGeo, stemMat);
  const stem = new THREE.Mesh(stemGeo, stemMat);
  stem.position.y = -2.5;
  flower.add(stem);

  const waves: THREE.Mesh[] = [];
  const waveGeo = new THREE.RingGeometry(0.97, 1, 96);
  disposables.push(waveGeo);
  for (let i = 0; i < 3; i++) {
    const wMat = new THREE.MeshBasicMaterial({
      color: 0xc04bff,
      transparent: true,
      opacity: 0,
      side: THREE.DoubleSide,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    disposables.push(wMat);
    const m = new THREE.Mesh(waveGeo, wMat);
    m.rotation.x = -Math.PI / 2;
    m.position.y = 0.05;
    scene.add(m);
    waves.push(m);
  }

  const texA = createBandTexture();
  const texB = createBandTexture();
  disposables.push(texA, texB);

  const thinkGroup = new THREE.Group();
  thinkGroup.position.y = 0.8;
  thinkGroup.rotation.x = 0.32;
  scene.add(thinkGroup);

  const makeBandMat = (t: THREE.Texture) => {
    const mat = new THREE.MeshBasicMaterial({
      map: t,
      transparent: true,
      opacity: 0,
      side: THREE.DoubleSide,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    disposables.push(mat);
    return mat;
  };

  const bandAGeo = new THREE.CylinderGeometry(3, 3, 1.3, 72, 1, true, 0, Math.PI * 1.4);
  const bandBGeo = new THREE.CylinderGeometry(2.5, 2.5, 0.9, 72, 1, true, 0, Math.PI * 1.2);
  const wireGeo = new THREE.IcosahedronGeometry(2.5, 2);
  const wireMat = new THREE.MeshBasicMaterial({
    color: 0x8a5bff,
    wireframe: true,
    transparent: true,
    opacity: 0,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
  });
  disposables.push(bandAGeo, bandBGeo, wireGeo, wireMat);

  const bandA = new THREE.Mesh(bandAGeo, makeBandMat(texA));
  bandA.position.y = 0.5;
  thinkGroup.add(bandA);

  const bandB = new THREE.Mesh(bandBGeo, makeBandMat(texB));
  bandB.position.y = -0.3;
  bandB.rotation.y = Math.PI;
  thinkGroup.add(bandB);

  const wire = new THREE.Mesh(wireGeo, wireMat);
  thinkGroup.add(wire);

  const hudRings: Array<{ m: THREE.Mesh; s: number; o: number }> = [];
  const addRingMesh = (ri: number, ro: number, y: number, arc: number, start: number, spd: number, op: number) => {
    const rg = new THREE.RingGeometry(ri, ro, 128, 1, start, arc || Math.PI * 2);
    const rm = new THREE.MeshBasicMaterial({
      color: 0xb56bff,
      transparent: true,
      opacity: 0,
      side: THREE.DoubleSide,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    disposables.push(rg, rm);
    const m = new THREE.Mesh(rg, rm);
    m.rotation.x = -Math.PI / 2;
    m.position.y = y;
    thinkGroup.add(m);
    hudRings.push({ m, s: spd, o: op });
    return m;
  };

  [2.2, 3.2].forEach((r, i) => {
    addRingMesh(r - 0.012, r, -1, 0, 0, 0, 0.4);
    addRingMesh(r - 0.06, r, -1, 1 + Math.random() * 1.2, Math.random() * 6.28, (i % 2 ? -1 : 1) * (0.5 + i * 0.3), 0.6);
  });
  const sweep = addRingMesh(2.3, 2.34, 0, 0, 0, 0, 0);
  hudRings.pop();

  const packetsGroup = new THREE.Group();
  scene.add(packetsGroup);
  const ptex = [
    createPacketTexture(0),
    createPacketTexture(1),
    createPacketTexture(2),
    createPacketTexture(2),
    createPacketTexture(3, "DATA 0x1F"),
    createPacketTexture(3, "SYNC"),
    createPacketTexture(3, "MEMORIA"),
    createPacketTexture(3, "CONTEXTO"),
  ];
  ptex.forEach((pt) => disposables.push(pt));

  interface PacketItem {
    sp: THREE.Sprite;
    s: number;
    asp: number;
    a: number;
    r0: number;
    h: number;
    speed: number;
    p: number;
  }

  const resetPacket = (o: PacketItem) => {
    o.a = Math.random() * 6.28;
    o.r0 = 3 + Math.random() * 2.2;
    o.h = -0.2 + Math.random() * 2.6;
    o.speed = 0.14 + Math.random() * 0.16;
    o.p = 0;
  };

  const packs: PacketItem[] = [];
  for (let i = 0; i < 16; i++) {
    const idx = i % ptex.length;
    const pMat = new THREE.SpriteMaterial({
      map: ptex[idx],
      transparent: true,
      opacity: 0,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    disposables.push(pMat);
    const sp = new THREE.Sprite(pMat);
    packetsGroup.add(sp);
    const o: PacketItem = {
      sp,
      s: 0.32 + Math.random() * 0.28,
      asp: idx >= 4 ? 2 : 1,
      a: 0,
      r0: 3.5,
      h: 0.8,
      speed: 0.2,
      p: Math.random(),
    };
    resetPacket(o);
    o.p = Math.random();
    packs.push(o);
  }

  // Semente de Fibonacci (233 pontos)
  const FN = 233;
  const fpos = new Float32Array(FN * 3);
  const fcol = new Float32Array(FN * 3);
  for (let i = 0; i < FN; i++) {
    const r = 0.55 * Math.sqrt(i / FN);
    const a = i * 2.399963;
    const m = i / FN;
    fpos[i * 3] = Math.cos(a) * r;
    fpos[i * 3 + 1] = Math.sin(a) * r;
    fpos[i * 3 + 2] = 0;
    fcol[i * 3] = 1;
    fcol[i * 3 + 1] = 0.9 - 0.5 * m;
    fcol[i * 3 + 2] = 1 - 0.1 * m;
  }
  const fgeo = new THREE.BufferGeometry();
  fgeo.setAttribute("position", new THREE.BufferAttribute(fpos, 3));
  fgeo.setAttribute("color", new THREE.BufferAttribute(fcol, 3));
  const fmat = new THREE.PointsMaterial({
    map: glowTex,
    vertexColors: true,
    size: 0.075,
    transparent: true,
    opacity: 0.65,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
  });
  disposables.push(fgeo, fmat);
  const seed = new THREE.Points(fgeo, fmat);
  seed.position.set(0, 0.8, 0.35);
  flower.add(seed);

  const cur: LotusModeParams = { ...LOTUS_MODES.idle };
  let env = 0;
  let spinA = 0;
  let mutedK = 0;
  let absorb = 0;

  return {
    resize: applyCameraSize,
    update: (dt, t, state, audioLevel, muted, bloomSeconds = 10) => {
      const target = LOTUS_MODES[state] ?? LOTUS_MODES.idle;
      const k = 1 - Math.exp(-dt * 3);
      (Object.keys(target) as Array<keyof LotusModeParams>).forEach((key) => {
        cur[key] += (target[key] - cur[key]) * k;
      });

      const raw = Math.max(0, Math.sin(t * 9) * Math.sin(t * 2.3 + 1) * 0.6 + Math.sin(t * 5.7) * 0.4) * (0.6 + 0.4 * Math.sin(t * 1.1));
      const hear = Math.max(0, Math.sin(t * 3.1) * 0.5 + Math.sin(t * 7.3 + 1) * 0.3 + Math.sin(t * 1.3) * 0.2) * (0.55 + 0.45 * Math.sin(t * 0.7)) * (1 - mutedK);
      const envT = audioLevel > 0.01 ? audioLevel : cur.speak * raw + cur.listen * hear * 0.5;
      env += (envT - env) * Math.min(1, dt * 14);

      const mutedT = muted ? 1 : 0;
      mutedK += (mutedT - mutedK) * Math.min(1, dt * 4);

      sharedUniforms.uTime.value = t;
      sharedUniforms.uThink.value = cur.think;
      sharedUniforms.uSpeak.value = cur.speak;
      sharedUniforms.uInt.value = (cur.glow * (1 + 0.3 * env) + 0.12 * cur.think * Math.sin(t * 5)) * (1 - 0.4 * mutedK);

      spinA += dt * cur.spin;
      ringGroups.forEach((g, i) => {
        g.rotation.y = (i % 2) * (Math.PI / ringSpecs[i].n) + Math.sin(spinA) * 0.1 * (i % 2 ? -1 : 1);
      });

      const it = bloomSeconds;
      petals.forEach((p) => {
        const abre = smoothstep(it, 1.2 + p.ri * 0.25, 3.2 + p.ri * 0.25);
        p.h.rotation.x =
          (p.base * cur.open * (1 + 0.04 * Math.sin(t * 1.3 + p.ph)) + env * 0.16 + cur.think * 0.04 * Math.sin(t * 6 + p.ph)) *
          (0.04 + 0.96 * abre);
      });
      flower.position.y = Math.sin(t * 0.8) * 0.06;

      const pulse = 1 + 0.04 * Math.sin(t * 1.4) + env * 0.25 + 0.08 * cur.think * Math.sin(t * 4);
      halo.scale.setScalar(4.8 * cur.glow * pulse);
      halo.material.opacity = (0.16 + 0.14 * cur.glow + 0.1 * env) * (1 - 0.35 * mutedK);
      core.scale.setScalar(1.35 * pulse * (1 + 0.2 * cur.glow));
      core.material.opacity = (0.24 + 0.14 * cur.glow + 0.12 * env) * (1 - 0.4 * mutedK);

      waves.forEach((w, i) => {
        const ph = (t * 0.7 + i / 3) % 1;
        const s = 1 + ph * 4.5;
        w.scale.set(s, s, 1);
        (w.material as THREE.MeshBasicMaterial).opacity = (1 - ph) * (1 - ph) * (cur.speak * 0.45 + env * 0.3);
      });

      seed.rotation.z += dt * (0.25 + cur.think * 0.9 + env * 0.5) * (1 - 0.7 * mutedK);
      seed.scale.setScalar(1 + env * 0.25 + 0.04 * Math.sin(t * 1.6));

      const th = cur.think;
      thinkGroup.visible = th > 0.01;
      packetsGroup.visible = th > 0.01;
      if (th > 0.01) {
        thinkGroup.scale.setScalar(camera.aspect < 0.8 ? 0.7 : 1);
        bandA.rotation.y += dt * 0.6;
        bandB.rotation.y -= dt * 0.45;
        texA.offset.x += dt * 0.04;
        texB.offset.x -= dt * 0.03;
        (bandA.material as THREE.MeshBasicMaterial).opacity = th * 0.3;
        (bandB.material as THREE.MeshBasicMaterial).opacity = th * 0.18;
        wire.rotation.y += dt * 0.2;
        wire.rotation.x += dt * 0.05;
        wireMat.opacity = th * 0.05;
        hudRings.forEach((o) => {
          o.m.rotation.z += dt * o.s;
          (o.m.material as THREE.MeshBasicMaterial).opacity = th * o.o;
        });
        const sp = (t * 0.5) % 1;
        sweep.position.y = -1 + sp * 2.8;
        (sweep.material as THREE.MeshBasicMaterial).opacity = th * Math.sin(Math.PI * sp) * 0.9;
        packs.forEach((o) => {
          o.p += dt * o.speed * th;
          if (o.p >= 1) {
            absorb = Math.min(1, absorb + 0.18);
            resetPacket(o);
          }
          const p = o.p;
          const e = 1 - p;
          const r = o.r0 * Math.pow(e, 1.3) + 0.15;
          const a = o.a + p * 2.4;
          const s = o.s * (1 - 0.65 * p);
          o.sp.position.set(Math.cos(a) * r, 0.8 + (o.h - 0.8) * e, Math.sin(a) * r);
          o.sp.scale.set(s * o.asp, s, 1);
          o.sp.material.opacity = th * Math.min(1, p * 6) * Math.min(1, (1 - p) * 5) * 0.65;
        });
      }

      absorb = Math.max(0, absorb - dt * 2.5);
      core.scale.multiplyScalar(1 + absorb * 0.3);
      halo.scale.multiplyScalar(1 + absorb * 0.12);
      sharedUniforms.uInt.value += absorb * 0.4;

      const nasce = smoothstep(it, 0.5, 2.6);
      const luz = smoothstep(it, 0, 1.8);
      const clarao = Math.exp(-Math.pow((it - 3.4) / 0.35, 2)) * (it < 4.8 ? 1 : 0);
      flower.scale.setScalar(0.001 + 0.999 * nasce);
      flower.visible = nasce > 0;
      flower.rotation.y = (1 - smoothstep(it, 0.5, 4.6)) * -2.4;
      halo.scale.multiplyScalar(0.05 + 0.95 * smoothstep(it, 0.2, 3) + clarao * 0.35);
      core.scale.multiplyScalar(0.12 + 0.88 * luz + clarao * 0.5);
      sharedUniforms.uInt.value *= 0.2 + 0.8 * nasce + clarao * 0.3;

      renderer.render(scene, camera);
    },
    dispose: () => {
      disposables.forEach((d) => {
        try {
          d.dispose();
        } catch {}
      });
      renderer.dispose();
    },
  };
}

