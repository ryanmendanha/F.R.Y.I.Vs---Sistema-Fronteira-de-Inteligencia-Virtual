import React, { useEffect, useRef, useState } from "react";
import { LotusStage } from "./AIOrb/LotusStage";

interface LotusIntroOverlayProps {
  onComplete: () => void;
}

const PHI = (1 + Math.sqrt(5)) / 2;
const TAU = Math.PI * 2;
const TOTAL_SEC = 3.6;

const clamp = (x: number, a = 0, b = 1) => Math.min(b, Math.max(a, x));
const out3 = (x: number) => 1 - Math.pow(1 - clamp(x), 3);
const inOut = (x: number) => 0.5 - 0.5 * Math.cos(Math.PI * clamp(x));

interface Spark {
  angle: number;
  dist: number;
  radius: number;
  color: string;
}

function createSparks(count: number): Spark[] {
  // PRNG determinístico (estilo dan-koe em claude-animation-skills)
  let seed = 16180339;
  const rnd = () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const palette = ["#ffffff", "#f2d4ff", "#d48cff", "#8f5bff"];
  return Array.from({ length: count }, () => ({
    angle: rnd() * TAU,
    dist: 0.34 + rnd() * 0.54,
    radius: 1.4 + rnd() * 2.4,
    color: palette[Math.floor(rnd() * palette.length)],
  }));
}

const SPARKS = createSparks(36);
const FIB_SEQ = [1, 1, 2, 3, 5, 8, 13, 21, 34];

export const LotusIntroOverlay: React.FC<LotusIntroOverlayProps> = ({ onComplete }) => {
  const [titleVisible, setTitleVisible] = useState(false);
  const [exiting, setExiting] = useState(false);

  const canvasRef = useRef<HTMLCanvasElement>(null);
  const doneRef = useRef(false);
  const bloomRef = useRef(0);

  const triggerExit = () => {
    if (doneRef.current) return;
    doneRef.current = true;
    setExiting(true);
    setTimeout(() => {
      onComplete();
    }, 420);
  };

  useEffect(() => {
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      onComplete();
      return;
    }

    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    let width = window.innerWidth;
    let height = window.innerHeight;
    let dpr = Math.min(window.devicePixelRatio || 1, 2);

    const resize = () => {
      width = window.innerWidth;
      height = window.innerHeight;
      dpr = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width = Math.max(1, Math.floor(width * dpr));
      canvas.height = Math.max(1, Math.floor(height * dpr));
    };
    resize();
    window.addEventListener("resize", resize);

    let rafId = 0;
    let shownTitle = false;
    let hidden = false;
    const start = performance.now();

    const onVisibility = () => {
      hidden = document.visibilityState !== "visible";
    };
    document.addEventListener("visibilitychange", onVisibility);

    const draw = (t: number) => {
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, width, height);

      const cx = width * 0.5;
      const cy = height * 0.48;
      const R = Math.min(width, height) * 0.34;

      // ---------- ATO 1 (0.0s – 1.45s): Ignição & Espiral Áurea Contínua ----------
      const spiralFadeOut = 1 - inOut((t - 1.75) / 0.65);

      // Ponto central e pulso inicial (minimalistic-graphics)
      if (t < 1.2) {
        const dotK = out3(t / 0.28);
        const dotAlpha = (1 - inOut((t - 0.55) / 0.55)) * 0.95;
        if (dotAlpha > 0.01) {
          ctx.save();
          ctx.globalAlpha = dotAlpha;
          ctx.fillStyle = "#f4e6ff";
          ctx.beginPath();
          ctx.arc(cx, cy, 4.5 * dotK, 0, TAU);
          ctx.fill();
          ctx.restore();
        }
        const pRing = out3((t - 0.08) / 0.65);
        if (pRing > 0 && pRing < 1) {
          ctx.save();
          ctx.globalAlpha = (1 - pRing) * 0.65;
          ctx.strokeStyle = "#d89eff";
          ctx.lineWidth = 1.6;
          ctx.beginPath();
          ctx.arc(cx, cy, 10 + pRing * R * 0.72, 0, TAU);
          ctx.stroke();
          ctx.restore();
        }
      }

      // Espiral logarítmica de Fibonacci contínua + 2 braços autossimilares
      const spiralProg = out3((t - 0.14) / 1.25);
      if (spiralProg > 0.005 && spiralFadeOut > 0.01) {
        const maxTheta = Math.PI * 3.25;
        const steps = 110;
        const limit = Math.max(2, Math.floor(steps * spiralProg));
        const spin = -0.55 * (1 - spiralProg) + t * 0.22;

        ctx.save();
        ctx.translate(cx, cy);
        ctx.rotate(spin);

        // 3 braços simétricos (principal + 120° + 240°)
        const arms = [
          { rot: 0, width: 2.2, alpha: 0.92, color: "#f2d4ff" },
          { rot: (TAU / 3), width: 1.15, alpha: 0.42, color: "#b86bff" },
          { rot: (TAU * 2) / 3, width: 1.15, alpha: 0.42, color: "#8f5bff" },
        ];

        for (const arm of arms) {
          ctx.save();
          ctx.rotate(arm.rot);
          ctx.globalAlpha = arm.alpha * spiralFadeOut;
          ctx.strokeStyle = arm.color;
          ctx.lineWidth = arm.width;
          ctx.lineCap = "round";
          ctx.beginPath();
          for (let i = 0; i <= limit; i++) {
            const u = i / steps;
            const theta = u * maxTheta;
            const rad = R * 0.032 * Math.pow(PHI, (2 * theta) / Math.PI) * 0.42;
            const clampedR = Math.min(rad, R * 0.95);
            const x = Math.cos(theta) * clampedR;
            const y = Math.sin(theta) * clampedR;
            if (i === 0) ctx.moveTo(x, y);
            else ctx.lineTo(x, y);
          }
          ctx.stroke();

          // Ponta luminosa percorrendo o traço da espiral principal
          if (arm.rot === 0 && spiralProg < 0.995) {
            const theta = (limit / steps) * maxTheta;
            const tipR = Math.min(R * 0.032 * Math.pow(PHI, (2 * theta) / Math.PI) * 0.42, R * 0.95);
            ctx.fillStyle = "#ffffff";
            ctx.globalAlpha = spiralFadeOut;
            ctx.beginPath();
            ctx.arc(Math.cos(theta) * tipR, Math.sin(theta) * tipR, 3.6, 0, TAU);
            ctx.fill();
          }
          ctx.restore();
        }
        ctx.restore();

        // Leitura sutil da razão áurea φ acima da espiral
        const textAlpha = Math.min(out3((t - 0.25) / 0.45), spiralFadeOut);
        if (textAlpha > 0.01) {
          const fibIdx = Math.min(FIB_SEQ.length, Math.max(2, Math.floor(spiralProg * FIB_SEQ.length)));
          const ratioStr =
            fibIdx >= FIB_SEQ.length
              ? `φ = ${PHI.toFixed(4)}`
              : `${FIB_SEQ[fibIdx - 1]} ÷ ${FIB_SEQ[fibIdx - 2]} = ${(
                  FIB_SEQ[fibIdx - 1] / FIB_SEQ[fibIdx - 2]
                ).toFixed(4)}`;
          ctx.save();
          ctx.textAlign = "center";
          ctx.font = '500 16px ui-monospace, Consolas, monospace';
          ctx.fillStyle = "#f0e2ff";
          ctx.globalAlpha = textAlpha * 0.85;
          ctx.fillText(ratioStr, cx, cy - R * 0.96);
          ctx.font = '400 11px ui-monospace, Consolas, monospace';
          ctx.fillStyle = "#c58bff";
          ctx.globalAlpha = textAlpha * 0.65;
          ctx.fillText(FIB_SEQ.slice(0, fibIdx).join("  ·  "), cx, cy - R * 0.96 + 20);
          ctx.restore();
        }
      }

      // ---------- ATO 2 (1.05s – 2.75s): 6 Órbitas de Lótus & Payoff de Faíscas ----------
      const orbitIn = out3((t - 1.05) / 0.95);
      const orbitFade = 1 - inOut((t - 2.65) / 0.7);
      if (orbitIn > 0.005 && orbitFade > 0.01) {
        const rx = R * 0.92;
        const ry = R * 0.32;
        ctx.save();
        ctx.translate(cx, cy);
        ctx.rotate(-0.45 * (1 - orbitIn) + (t - 1.05) * 0.08);
        for (let i = 0; i < 6; i++) {
          const local = out3((orbitIn * 1.25) - i * 0.05);
          if (local <= 0) continue;
          const rot = (i * Math.PI) / 6;
          ctx.save();
          ctx.rotate(rot);
          ctx.globalAlpha = 0.42 * local * orbitFade;
          ctx.strokeStyle = "#b86bff";
          ctx.lineWidth = 1.1;
          ctx.beginPath();
          ctx.ellipse(0, 0, rx, ry, 0, 0, TAU * local);
          ctx.stroke();

          // Cometa na ponta da elipse
          const cometA = TAU * local + (t - 1.05) * 1.3 + i;
          ctx.globalAlpha = 0.85 * local * orbitFade;
          ctx.fillStyle = "#f5dcff";
          ctx.beginPath();
          ctx.arc(Math.cos(cometA) * rx, Math.sin(cometA) * ry, 2.5, 0, TAU);
          ctx.fill();
          ctx.restore();
        }
        ctx.restore();
      }

      // Payoff no clímax (1.75s): anel de onda + 36 faíscas radiais (dan-koe + minimalistic-graphics)
      const tp = t - 1.75;
      if (tp > 0 && tp < 1.3) {
        const waveK = out3(tp / 0.85);
        ctx.save();
        ctx.globalAlpha = clamp(1 - tp / 0.85) * 0.65;
        ctx.strokeStyle = "#e9b8ff";
        ctx.lineWidth = 1.8;
        ctx.beginPath();
        ctx.arc(cx, cy, 18 + waveK * R * 1.15, 0, TAU);
        ctx.stroke();
        ctx.restore();

        const sparkMove = out3(tp / 0.95);
        const sparkAlpha = clamp(tp * 7) * clamp(1 - (tp - 0.35) / 0.8);
        if (sparkAlpha > 0.01) {
          ctx.save();
          for (const sp of SPARKS) {
            const dist = (14 + sp.dist * R * 1.25) * sparkMove;
            const sx = cx + Math.cos(sp.angle) * dist;
            const sy = cy + Math.sin(sp.angle) * dist - tp * 14;
            ctx.globalAlpha = sparkAlpha * 0.85;
            ctx.fillStyle = sp.color;
            ctx.beginPath();
            ctx.arc(sx, sy, sp.radius * (1 - 0.35 * sparkMove), 0, TAU);
            ctx.fill();
          }
          ctx.restore();
        }
      }
    };

    const tick = (now: number) => {
      const sec = (now - start) / 1000;
      if (!hidden) {
        // Sincroniza o desabrochar da Lótus 3D a partir do Ato 2 (t ~ 1.1s)
        bloomRef.current = Math.max(0, (sec - 1.05) * 2.1);
        draw(sec);
      }

      if (!shownTitle && sec >= 2.05) {
        shownTitle = true;
        setTitleVisible(true);
      }

      if (sec >= TOTAL_SEC) {
        triggerExit();
        return;
      }
      rafId = requestAnimationFrame(tick);
    };

    rafId = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(rafId);
      window.removeEventListener("resize", resize);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);

  return (
    <div
      onClick={triggerExit}
      role="button"
      tabIndex={0}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") triggerExit();
      }}
      aria-label="Animação de entrada F.R.Y.I.Vs — clique para avançar"
      className={`fixed inset-0 z-50 bg-[#02040a] flex flex-col items-center justify-end pb-[10vh] cursor-pointer select-none overflow-hidden ${
        exiting ? "opacity-0 pointer-events-none" : "opacity-100"
      }`}
      style={{
        transition: "opacity 420ms cubic-bezier(0.23, 1, 0.32, 1)",
      }}
    >
      {/* Palco Lótus 3D desabrochando sincronizado com o Ato 2 */}
      <div className="absolute inset-0 pointer-events-none">
        <LotusStage
          state="idle"
          audioLevel={0}
          bloomRef={bloomRef}
          showMandala={false}
          className="w-full h-full"
        />
      </div>

      {/* Camada única Canvas 2D a 60 FPS (Espiral Áurea + 6 Órbitas + Sparks) */}
      <canvas
        ref={canvasRef}
        className="pointer-events-none absolute inset-0 w-full h-full block"
      />

      {/* Título & Subtítulo — entra com --ease-out e scale(0.96 -> 1) conforme skill motion */}
      <div
        className="relative z-10 text-center"
        style={{
          opacity: titleVisible ? 1 : 0,
          transform: titleVisible ? "translate3d(0, 0, 0) scale(1)" : "translate3d(0, 10px, 0) scale(0.96)",
          transition:
            "opacity 650ms cubic-bezier(0.23, 1, 0.32, 1), transform 650ms cubic-bezier(0.23, 1, 0.32, 1)",
        }}
      >
        <h1 className="m-0 font-light text-[clamp(26px,5.2vw,46px)] tracking-[0.42em] pl-[0.42em] uppercase text-[#f0e2ff] drop-shadow-[0_0_20px_rgba(184,107,255,0.75)]">
          F.R.Y.I.Vs
        </h1>
        <p className="mt-2.5 text-xs tracking-[0.32em] uppercase text-[#c58bff]">
          Despertando a IA · Clique para entrar
        </p>
      </div>
    </div>
  );
};
