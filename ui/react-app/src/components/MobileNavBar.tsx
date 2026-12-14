import React from "react";
import { Icons8Icon, type Icons8Name } from "@/components/Icons8Icon";

export interface MobileNavBarProps {
  chatOpen: boolean;
  agentsOpen: boolean;
  kbOpen: boolean;
  agentsBadgeCount: number;
  kbChunksCount: number;
  messagesCount: number;
  onSelectCore: () => void;
  onSelectChat: () => void;
  onSelectAgents: () => void;
  onSelectKB: () => void;
}

export const MobileNavBar: React.FC<MobileNavBarProps> = ({
  chatOpen,
  agentsOpen,
  kbOpen,
  agentsBadgeCount,
  kbChunksCount,
  messagesCount,
  onSelectCore,
  onSelectChat,
  onSelectAgents,
  onSelectKB,
}) => {
  const coreActive = !chatOpen && !agentsOpen && !kbOpen;

  const items: Array<{
    id: string;
    label: string;
    icon: Icons8Name;
    active: boolean;
    badge?: number;
    dot?: boolean;
    onClick: () => void;
  }> = [
    {
      id: "core",
      label: "Núcleo",
      icon: "orbit",
      active: coreActive,
      onClick: onSelectCore,
    },
    {
      id: "chat",
      label: "Chat",
      icon: "message",
      active: chatOpen,
      badge: !chatOpen && messagesCount > 0 ? messagesCount : undefined,
      onClick: onSelectChat,
    },
    {
      id: "agents",
      label: "Agentes",
      icon: "bot",
      active: agentsOpen,
      badge: agentsBadgeCount > 0 ? agentsBadgeCount : undefined,
      onClick: onSelectAgents,
    },
    {
      id: "kb",
      label: "Base",
      icon: "book-open",
      active: kbOpen,
      dot: kbChunksCount > 0,
      onClick: onSelectKB,
    },
  ];

  return (
    <nav
      aria-label="Navegação principal mobile"
      className="md:hidden fixed bottom-0 inset-x-0 z-30 border-t border-white/10 bg-[#080c16]/96 backdrop-blur-2xl pb-safe"
    >
      <div className="grid grid-cols-4 h-16 px-2">
        {items.map((item) => (
          <button
            key={item.id}
            type="button"
            onClick={item.onClick}
            aria-current={item.active ? "page" : undefined}
            className={`relative flex flex-col items-center justify-center gap-1 rounded-xl my-1 transition-colors cursor-pointer ${
              item.active
                ? "text-violet-200 bg-violet-500/14"
                : "text-slate-400 hover:text-slate-200"
            }`}
          >
            <span className="relative inline-flex items-center justify-center">
              <Icons8Icon name={item.icon} size={20} />
              {item.badge !== undefined && (
                <span className="absolute -top-1.5 -right-2.5 min-w-[16px] h-4 px-1 rounded-full bg-cyan-400 text-slate-950 font-mono font-bold text-[9px] flex items-center justify-center">
                  {item.badge > 99 ? "99+" : item.badge}
                </span>
              )}
              {item.dot && !item.badge && (
                <span className="absolute -top-0.5 -right-1 w-2 h-2 rounded-full bg-emerald-400 ring-2 ring-[#080c16]" />
              )}
            </span>
            <span className="text-[10.5px] font-mono tracking-wide leading-none">
              {item.label}
            </span>
          </button>
        ))}
      </div>
    </nav>
  );
};

