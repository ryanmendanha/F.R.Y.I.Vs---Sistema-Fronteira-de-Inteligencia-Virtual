import React, { useEffect, useMemo, useRef, useState } from "react";
import { createLotusScene } from "./Lotus3DVisual";
import type { AIOrbState } from "./types";

interface LotusStageProps {
  state: AIOrbState;
  audioLevel: number;
  muted?: boolean;
  bloomProgress?: number; // undefined = já desabrochada; 0..5 = animação de abertura
  bloomRef?: React.MutableRefObject<number>;
  showMandala?: boolean;
  className?: string;
  style?: React.CSSProperties;
}

const MANDALA_PETALS = Array.from({ length: 16 }, (_, i) => {
  const a = (i / 16) * Math.PI * 2;
  const c = Math.cos(a);
  const s = Math.sin(a);
  const px = -s;
  const py = c;
  const r0 = 160;
  const r1 = 250;
  const w = 26;
  const X = (r: number, o: number) => (c * r + px * o).toFixed(1);
  const Y = (r: number, o: number) => (s * r + py * o).toFixed(1);
  return `M${X(r0, 0)} ${Y(r0, 0)}Q${X(205, w)} ${Y(205, w)} ${X(r1, 0)} ${Y(r1, 0)}Q${X(205, -w)} ${Y(205, -w)} ${X(r0, 0)} ${Y(r0, 0)}Z`;
});

export const LotusStage: React.FC<LotusStageProps> = ({
  state,
  audioLevel,
  muted = false,
  bloomProgress,
  bloomRef,
  showMandala = true,
  className = "",
  style = {},
}) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const dotRef = useRef<SVGCircleElement>(null);
  const [parallax, setParallax] = useState({ x: 0, y: 0 });

  const stateRef = useRef({ state, audioLevel, muted, bloomProgress, bloomRef });
  useEffect(() => {
    stateRef.current = { state, audioLevel, muted, bloomProgress, bloomRef };
  }, [state, audioLevel, muted, bloomProgress, bloomRef]);

  const prefersReducedMotion = useMemo(
    () =>
      typeof window !== "undefined" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches,
    [],
  );

  useEffect(() => {
    if (prefersReducedMotion || !showMandala) return;
    if (typeof window === "undefined" || !window.matchMedia("(pointer:fine)").matches) return;
    let last = 0;
    const onMove = (e: PointerEvent) => {
      const now = performance.now();
      if (now - last < 50) return;
      last = now;
      setParallax({
        x: (e.clientX / window.innerWidth - 0.5) * 24,
        y: (e.clientY / window.innerHeight - 0.5) * 24,
      });
    };
    window.addEventListener("pointermove", onMove, { passive: true });
    return () => window.removeEventListener("pointermove", onMove);
  }, [prefersReducedMotion, showMandala]);

  useEffect(() => {
    const container = containerRef.current;
    const canvas = canvasRef.current;
    if (!container || !canvas) return;

    const w = Math.max(10, container.clientWidth || 640);
    const h = Math.max(10, container.clientHeight || 640);
    const handle = createLotusScene(canvas, w, h);

    const resizeObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        handle.resize(entry.contentRect.width, entry.contentRect.height);
      }
    });
    resizeObserver.observe(container);

    let rafId = 0;
    let visible = true;
    let last = performance.now();
    const start = last;
    let orbitAngle = 0;

    const onVisibility = () => {
      visible = document.visibilityState === "visible";
      if (visible) last = performance.now();
    };
    document.addEventListener("visibilitychange", onVisibility);

    const tick = (now: number) => {
      rafId = requestAnimationFrame(tick);
      if (!visible) return;
      const dt = Math.min((now - last) / 1000, 0.05);
      last = now;
      const elapsed = (now - start) / 1000;
      const st = stateRef.current;

      const currentBloom =
        st.bloomRef !== undefined
          ? st.bloomRef.current
          : st.bloomProgress !== undefined
            ? st.bloomProgress
            : 10;

      handle.update(
        dt,
        elapsed,
        st.state,
        st.audioLevel,
        Boolean(st.muted),
        currentBloom,
      );

      if (dotRef.current && !prefersReducedMotion) {
        const speed = st.state === "thinking" ? 2.1 : st.state === "speaking" ? 1.2 : st.state === "listening" ? 0.95 : 0.7;
        orbitAngle += dt * speed;
        dotRef.current.setAttribute("cx", (Math.cos(orbitAngle) * 262).toFixed(2));
        dotRef.current.setAttribute("cy", (Math.sin(orbitAngle) * 262).toFixed(2));
      }
    };

    rafId = requestAnimationFrame(tick);

    return () => {
      cancelAnimationFrame(rafId);
      document.removeEventListener("visibilitychange", onVisibility);
      resizeObserver.disconnect();
      handle.dispose();
    };
  }, [prefersReducedMotion]);

  const mandalaOpacity =
    state === "thinking" ? 0.62 : state === "speaking" ? 0.54 : state === "listening" ? 0.5 : 0.38;

  return (
    <div
      ref={containerRef}
      className={`relative overflow-hidden bg-[#02040a] ${className}`}
      style={style}
    >
      <canvas
        ref={canvasRef}
        className="w-full h-full block transition-[filter] duration-700"
        style={{
          filter: muted ? "grayscale(1) brightness(0.68)" : "none",
        }}
      />

      {showMandala && !prefersReducedMotion && (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 flex items-center justify-center overflow-hidden"
        >
          <div
            className="relative mix-blend-screen transition-transform duration-300 ease-out"
            style={{
              width: "min(82vmin, 640px)",
              height: "min(82vmin, 640px)",
              transform: `translate3d(${parallax.x}px, ${parallax.y - 24}px, 0)`,
              opacity: muted ? 0.18 : mandalaOpacity,
              transition: "opacity 500ms cubic-bezier(0.23, 1, 0.32, 1), transform 300ms ease-out",
            }}
          >
            {/* Rotação no container HTML garante pivô exato (50% 50% == (0,0) do viewBox) e composição GPU */}
            <div
              className="absolute inset-0 animate-[spin_90s_linear_infinite]"
              style={{ willChange: "transform" }}
            >
              <svg viewBox="-300 -300 600 600" className="w-full h-full block">
                <circle
                  cx="0"
                  cy="0"
                  r="150"
                  fill="none"
                  stroke="#b86bff"
                  strokeWidth="1.15"
                  vectorEffect="non-scaling-stroke"
                />
                <circle
                  cx="0"
                  cy="0"
                  r="205"
                  fill="none"
                  stroke="#b86bff"
                  strokeWidth="1.1"
                  vectorEffect="non-scaling-stroke"
                />
                <circle
                  cx="0"
                  cy="0"
                  r="262"
                  fill="none"
                  stroke="#b86bff"
                  strokeWidth="1.1"
                  strokeDasharray="2 9"
                  opacity="0.65"
                  vectorEffect="non-scaling-stroke"
                />
                {MANDALA_PETALS.map((d, idx) => (
                  <path
                    key={idx}
                    d={d}
                    fill="none"
                    stroke="#e9b8ff"
                    strokeWidth="1.05"
                    opacity="0.58"
                    vectorEffect="non-scaling-stroke"
                  />
                ))}
              </svg>
            </div>

            {/* Ponto orbital independente no mesmo centro exato (0, 0) */}
            <svg
              viewBox="-300 -300 600 600"
              className="absolute inset-0 w-full h-full block"
            >
              <circle
                ref={dotRef}
                cx="262"
                cy="0"
                r="4"
                fill="#ffffff"
                style={{
                  filter: "drop-shadow(0 0 6px #e68cff) drop-shadow(0 0 12px #b86bff)",
                }}
              />
            </svg>
          </div>
        </div>
      )}
    </div>
  );
};

