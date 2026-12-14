import React, { useEffect, useState } from "react";
import { Icons8Icon } from "@/components/Icons8Icon";
import { LotusStage } from "@/components/AIOrb/LotusStage";
import {
  E2EEAuthError,
  performE2EEUnlock,
  type E2EESession,
} from "@/lib/e2ee";

interface E2EELockGateProps {
  hasPasswordConfigured: boolean;
  initialLockoutSeconds?: number;
  onUnlocked: (session: E2EESession) => void;
}

export const E2EELockGate: React.FC<E2EELockGateProps> = ({
  hasPasswordConfigured,
  initialLockoutSeconds = 0,
  onUnlocked,
}) => {
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [lockoutSeconds, setLockoutSeconds] = useState(initialLockoutSeconds);

  useEffect(() => {
    setLockoutSeconds(initialLockoutSeconds);
  }, [initialLockoutSeconds]);

  useEffect(() => {
    if (lockoutSeconds <= 0) return;
    const timer = setInterval(() => {
      setLockoutSeconds((prev) => (prev <= 1 ? 0 : prev - 1));
    }, 1000);
    return () => clearInterval(timer);
  }, [lockoutSeconds]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!password.trim() || loading || lockoutSeconds > 0) return;

    setLoading(true);
    setError("");
    try {
      const session = await performE2EEUnlock(password);
      setPassword("");
      onUnlocked(session);
    } catch (err) {
      if (err instanceof E2EEAuthError) {
        setError(err.message);
        if (err.status === 429 && err.retryAfterSeconds > 0) {
          setLockoutSeconds(err.retryAfterSeconds);
        }
      } else {
        setError("Erro inesperado durante o handshake criptografado E2EE.");
      }
    } finally {
      setLoading(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-[#02040a]/95 backdrop-blur-2xl px-4 py-6 pt-safe pb-safe overflow-y-auto"
      role="dialog"
      aria-modal="true"
      aria-labelledby="e2ee-gate-title"
    >
      {/* Palco Lótus 3D + Mandala ao vivo como entrada visual */}
      <div className="pointer-events-none fixed inset-0 overflow-hidden opacity-55">
        <LotusStage state="idle" audioLevel={0} className="w-full h-full" />
        <div className="absolute inset-0 bg-[radial-gradient(circle_at_50%_48%,rgba(2,4,10,0.45)_0%,rgba(2,4,10,0.88)_82%)]" />
      </div>

      {/* Card glassmorphism minimalista */}
      <div className="relative w-full max-w-[390px] rounded-3xl border border-[#b86bff]/25 bg-[#050814]/88 shadow-[0_24px_80px_rgba(2,4,10,0.9),0_0_45px_rgba(184,107,255,0.16)] backdrop-blur-3xl px-5 py-6 sm:px-7 sm:py-8 text-slate-100">
        {/* Logo oficial centralizada com halo Lótus violeta */}
        <div className="flex flex-col items-center text-center mb-7">
          <div className="relative mb-5 flex items-center justify-center">
            <div className="pointer-events-none absolute -inset-3 rounded-full bg-gradient-to-tr from-fuchsia-500/25 via-purple-500/25 to-indigo-400/25 blur-xl" />
            <div className="relative flex h-20 w-20 items-center justify-center rounded-2xl border border-[#b86bff]/30 bg-white/[0.04] shadow-[inset_0_1px_0_rgba(255,255,255,0.12),0_0_28px_rgba(184,107,255,0.28)] backdrop-blur-xl">
              <img
                src="/static/fryivs-icon-removebg-preview.png"
                alt="F.R.Y.I.Vs"
                className="h-13 w-13 object-contain drop-shadow-[0_0_14px_rgba(184,107,255,0.65)]"
              />
            </div>
          </div>

          <h2
            id="e2ee-gate-title"
            className="text-xl font-bold tracking-[0.28em] text-white pl-[0.28em]"
          >
            F.R.Y.I.Vs
          </h2>
          <p className="mt-1.5 text-xs tracking-wide text-slate-400">
            Acesso Neural Protegido · E2EE
          </p>
        </div>

        {/* Formulário de desbloqueio */}
        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="relative">
            <label htmlFor="e2ee-password-input" className="sr-only">
              Senha de acesso
            </label>
            <input
              id="e2ee-password-input"
              type={showPassword ? "text" : "password"}
              autoFocus
              autoComplete="current-password"
              disabled={loading || lockoutSeconds > 0}
              value={password}
              onChange={(e) => {
                setPassword(e.target.value);
                if (error) setError("");
              }}
              placeholder="Digite sua senha"
              className="w-full rounded-xl bg-white/[0.06] border border-white/15 focus:border-violet-400/60 focus:bg-white/[0.08] focus:shadow-[0_0_0_3px_rgba(184,107,255,0.14)] pl-4 pr-11 py-3 text-base sm:text-sm text-slate-100 placeholder:text-slate-500 outline-none transition-all disabled:opacity-50 [&:-webkit-autofill]:shadow-[inset_0_0_0_1000px_#081224] [&:-webkit-autofill]:[-webkit-text-fill-color:#f8fafc] [&:-webkit-autofill]:caret-slate-100"
            />
            <button
              type="button"
              onClick={() => setShowPassword((prev) => !prev)}
              aria-label={showPassword ? "Ocultar senha" : "Mostrar senha"}
              className="absolute right-3 top-1/2 -translate-y-1/2 rounded-lg p-1.5 text-slate-400 hover:text-cyan-300 transition-colors cursor-pointer"
            >
              {showPassword ? (
                <Icons8Icon name="eye-off" className="w-4 h-4" />
              ) : (
                <Icons8Icon name="eye" className="w-4 h-4" />
              )}
            </button>
          </div>

          {error && (
            <div className="rounded-xl bg-red-500/10 border border-red-400/25 px-3.5 py-2.5 text-xs text-red-200 flex items-center gap-2">
              <Icons8Icon name="shield-alert" className="w-4 h-4 text-red-400 shrink-0" />
              <span>{error}</span>
            </div>
          )}

          {lockoutSeconds > 0 && (
            <div className="rounded-xl bg-amber-500/10 border border-amber-400/25 px-3.5 py-2 text-xs text-amber-200 text-center">
              Aguarde {lockoutSeconds}s para tentar novamente
            </div>
          )}

          <button
            type="submit"
            disabled={!password.trim() || loading || lockoutSeconds > 0}
            className="w-full py-3 rounded-xl bg-gradient-to-r from-violet-400 via-fuchsia-400 to-cyan-400 hover:from-violet-300 hover:via-fuchsia-300 hover:to-cyan-300 text-slate-950 font-semibold text-sm tracking-wide shadow-[0_8px_28px_rgba(184,107,255,0.28)] transition-all disabled:opacity-35 disabled:cursor-not-allowed flex items-center justify-center gap-2 cursor-pointer"
          >
            {loading ? (
              <>
                <Icons8Icon name="loader" className="w-4 h-4 animate-spin" />
                Desbloqueando...
              </>
            ) : (
              "Desbloquear"
            )}
          </button>
        </form>

        {/* Rodapé discreto de 1 linha */}
        <div className="mt-6 pt-4 border-t border-white/8 flex flex-col items-center gap-1.5 text-[11px] text-slate-400">
          <div className="flex items-center gap-1.5">
            <Icons8Icon name="shield-check" className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
            <span>Criptografia Ponta a Ponta Ativa</span>
          </div>
          {!hasPasswordConfigured && (
            <p className="text-[10px] text-amber-300/75 text-center">
              Defina <code className="font-mono">FRYIVS_VOICE_PASSWORD</code> no{" "}
              <code className="font-mono">.env</code> ou use a senha exibida no terminal.
            </p>
          )}
        </div>
      </div>
    </div>
  );
};
