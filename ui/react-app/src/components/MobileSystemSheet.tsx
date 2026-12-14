import React, { useEffect } from "react";
import { Icons8Icon, type Icons8Name } from "@/components/Icons8Icon";
import type { AIOrbModel } from "@/components/AIOrb/types";

export interface EngineOptionItem {
  id: string;
  label: string;
  icon: Icons8Name;
  color: string;
}

export interface ProfileOptionItem {
  id: string;
  name: string;
  fullName: string;
  tokens: string;
  description: string;
  dotClass: string;
}

export interface MobileSystemSheetProps {
  isOpen: boolean;
  onClose: () => void;
  engineProvider: string;
  engineOptions: readonly EngineOptionItem[];
  onEngineChange: (id: string) => void;
  modelProfile: string;
  profileOptions: readonly ProfileOptionItem[];
  onProfileChange: (id: string) => void;
  orbModel: AIOrbModel;
  onOrbModelChange: (model: AIOrbModel) => void;
  e2eeRequired: boolean;
  e2eeUnlocked: boolean;
  onLockAI: () => void;
}

export const MobileSystemSheet: React.FC<MobileSystemSheetProps> = ({
  isOpen,
  onClose,
  engineProvider,
  engineOptions,
  onEngineChange,
  modelProfile,
  profileOptions,
  onProfileChange,
  orbModel,
  onOrbModelChange,
  e2eeRequired,
  e2eeUnlocked,
  onLockAI,
}) => {
  useEffect(() => {
    if (!isOpen) return;
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onEsc);
    return () => window.removeEventListener("keydown", onEsc);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  return (
    <div
      className="md:hidden fixed inset-0 z-50 flex flex-col justify-end bg-black/65 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-labelledby="mobile-system-sheet-title"
      onClick={onClose}
    >
      <div
        className="w-full max-h-[85dvh] flex flex-col rounded-t-3xl border-t border-white/14 bg-[#0b1120] text-[#e8edf5] shadow-[0_-20px_60px_rgba(0,0,0,0.85)] pb-safe"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="shrink-0 flex flex-col items-center pt-2.5 pb-3 px-5 border-b border-white/8">
          <div className="w-10 h-1 rounded-full bg-white/20 mb-3" />
          <div className="w-full flex items-center justify-between">
            <div className="flex items-center gap-2">
              <Icons8Icon name="sliders" size={16} className="text-violet-300" />
              <h2
                id="mobile-system-sheet-title"
                className="text-xs font-mono uppercase tracking-[0.18em] font-bold text-white"
              >
                Sistema & Motor
              </h2>
            </div>
            <button
              type="button"
              onClick={onClose}
              aria-label="Fechar painel de sistema"
              className="w-9 h-9 rounded-xl bg-white/[0.05] border border-white/10 flex items-center justify-center text-slate-300 cursor-pointer"
            >
              <Icons8Icon name="close" size={16} />
            </button>
          </div>
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto px-5 py-4 space-y-5">
          {/* 1. Motor de Inteligência */}
          <section className="space-y-2">
            <p className="text-[11px] font-mono uppercase tracking-widest text-slate-400 font-semibold">
              Motor de Inteligência
            </p>
            <div className="grid grid-cols-3 gap-2">
              {engineOptions.map((eng) => {
                const active = engineProvider === eng.id;
                return (
                  <button
                    key={eng.id}
                    type="button"
                    onClick={() => onEngineChange(eng.id)}
                    className={`min-h-[44px] px-2 py-2 rounded-xl border flex flex-col items-center justify-center gap-1 text-[11px] font-mono transition-all cursor-pointer ${
                      active
                        ? "bg-violet-500/20 border-violet-400/55 text-white font-semibold"
                        : "bg-white/[0.03] border-white/10 text-slate-300"
                    }`}
                  >
                    <Icons8Icon name={eng.icon} size={15} className={eng.color} />
                    <span>{eng.label}</span>
                  </button>
                );
              })}
            </div>
          </section>

          {/* 2. Perfil de Resposta */}
          <section className="space-y-2">
            <p className="text-[11px] font-mono uppercase tracking-widest text-slate-400 font-semibold">
              Perfil de Resposta
            </p>
            <div className="space-y-2">
              {profileOptions.map((prof) => {
                const active = modelProfile === prof.id;
                return (
                  <button
                    key={prof.id}
                    type="button"
                    onClick={() => onProfileChange(prof.id)}
                    className={`w-full min-h-[48px] text-left px-3.5 py-2.5 rounded-xl border flex items-center justify-between gap-2 transition-all cursor-pointer ${
                      active
                        ? "bg-cyan-500/14 border-cyan-400/45 text-white"
                        : "bg-white/[0.03] border-white/8 text-slate-300"
                    }`}
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span className={`w-2 h-2 rounded-full ${prof.dotClass}`} />
                        <span className="text-xs font-mono font-semibold">{prof.fullName}</span>
                      </div>
                      <p className="text-[11px] text-slate-400 truncate mt-0.5">{prof.description}</p>
                    </div>
                    <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-white/8 text-cyan-200 shrink-0">
                      {prof.tokens}
                    </span>
                  </button>
                );
              })}
            </div>
          </section>

          {/* 3. Geometria Visual */}
          <section className="space-y-2">
            <p className="text-[11px] font-mono uppercase tracking-widest text-slate-400 font-semibold">
              Visual da IA
            </p>
            <div className="grid grid-cols-3 gap-2">
              {(
                [
                  { id: "lotus-3d", label: "Lótus 3D" },
                  { id: "orbital-hud", label: "Orbital HUD" },
                  { id: "neural-fibonacci", label: "Neural" },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => onOrbModelChange(opt.id)}
                  className={`min-h-[44px] px-2 py-2 rounded-xl border text-[11px] font-mono transition-all cursor-pointer ${
                    orbModel === opt.id
                      ? "bg-violet-500/22 border-violet-400/55 text-violet-100 font-semibold"
                      : "bg-white/[0.03] border-white/10 text-slate-300"
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </section>

          {/* 4. Segurança E2EE */}
          {e2eeRequired && e2eeUnlocked && (
            <section className="pt-2 border-t border-white/10 flex items-center justify-between gap-3">
              <div className="flex items-center gap-2 text-xs text-emerald-300 font-mono">
                <Icons8Icon name="shield-check" size={16} className="text-emerald-400" />
                <span>Sessão E2EE ativa</span>
              </div>
              <button
                type="button"
                onClick={() => {
                  onClose();
                  onLockAI();
                }}
                className="min-h-[40px] px-3.5 rounded-xl bg-red-500/15 border border-red-400/40 text-red-200 text-xs font-mono font-semibold inline-flex items-center gap-1.5 cursor-pointer"
              >
                <Icons8Icon name="lock" size={14} />
                Travar IA
              </button>
            </section>
          )}
        </div>
      </div>
    </div>
  );
};
