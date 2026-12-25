import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import {
  useCurrentUser,
  useTranslation,
} from "@termix-ssh/plugin-sdk/frontend";
import { Bot, GripVertical, Loader2, Send, Square, X } from "lucide-react";
import {
  Button,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@termix-ssh/plugin-sdk/ui";
import {
  AI_PROVIDERS_CHANGED_EVENT,
  getAiProviders,
  type AiProposal,
  type AiProvider,
} from "../ai-api";
import { AiMessage } from "../AiMessage";
import { AiToolCall } from "../AiToolCall";
import {
  buildTimeline,
  finishedRunEntries,
  userEntry,
  type HistoryEntry,
} from "../transcript";
import { useAiStream } from "../use-ai-stream";
import { TerminalProposalCard } from "./TerminalProposalCard";
import {
  clampToolbarPosition,
  persistAiPanelPosition,
  readStoredAiPanelPosition,
  type ToolbarPosition,
} from "./panel-geometry";

interface TerminalAiPanelProps {
  hostLabel: string;
  hostId: number;
  activeTab?: string | null;
  /** Terminal output to open with, from a contributed action. */
  initialContext?: string;
  onClose: () => void;
  onRunInTerminal: (command: string) => void;
  /** Fills a side panel instead of floating over the terminal. */
  embedded?: boolean;
}

/**
 * The chat docked to a terminal tab. It uses /ai/chat/stream with its read
 * and propose tools (propose_run_command, ProposalCard), so it respects the
 * admin/user gates and never runs a command without an explicit approve.
 */
export function TerminalAiPanel({
  hostLabel,
  hostId,
  activeTab,
  initialContext,
  onClose,
  onRunInTerminal,
  embedded = false,
}: TerminalAiPanelProps) {
  const { t } = useTranslation();
  const { state, send, stop } = useAiStream();

  const [providers, setProviders] = useState<AiProvider[]>([]);
  const user = useCurrentUser();
  const providerKey = `termix-ai:terminal-provider:${user?.userId ?? "anonymous"}`;
  const [preferredId, setPreferredId] = useState<number | null>(null);
  const providerId = providers.some((p) => p.id === preferredId)
    ? preferredId
    : (providers[0]?.id ?? null);

  function chooseProvider(value: string) {
    setPreferredId(Number(value));
    try {
      localStorage.setItem(providerKey, value);
    } catch {
      // Keep the selection for this panel when storage is unavailable.
    }
  }

  const [loading, setLoading] = useState(true);
  const [input, setInput] = useState("");
  const [history, setHistory] = useState<HistoryEntry[]>([]);
  const [resolvedProposals, setResolvedProposals] = useState<
    Record<
      number,
      { status: "applied" | "failed" | "rejected"; resultSummary?: string }
    >
  >({});
  const conversationIdRef = useRef<number | null>(null);
  const runCountRef = useRef(0);
  const scrollRef = useRef<HTMLDivElement>(null);

  // Prefilled rather than sent: the user sees exactly what the terminal is
  // about to hand the model, and can trim it or add a question first.
  useEffect(() => {
    if (!initialContext) return;
    setInput((current) =>
      current
        ? current
        : t("ai.terminalContextPrefill", { output: initialContext }),
    );
  }, [initialContext, t]);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  const [position, setPosition] = useState<ToolbarPosition>(
    readStoredAiPanelPosition,
  );
  const positionRef = useRef(position);
  positionRef.current = position;
  const panelRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    basePosition: ToolbarPosition;
  } | null>(null);

  useLayoutEffect(() => {
    const panel = panelRef.current;
    const host = panel?.offsetParent as HTMLElement | null;
    if (!panel || !host || embedded) return;
    const next = clampToolbarPosition(
      positionRef.current,
      panel.getBoundingClientRect(),
      host.getBoundingClientRect(),
      positionRef.current,
    );
    if (next.x !== positionRef.current.x || next.y !== positionRef.current.y) {
      positionRef.current = next;
      setPosition(next);
    }
    // Only re-clamp when the panel first mounts; drag handles the rest.
  }, []);

  const handleDragPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (embedded) return;
    if (event.button !== 0 || event.pointerType === "touch") return;
    if ((event.target as HTMLElement).closest("button")) return;
    event.currentTarget.setPointerCapture?.(event.pointerId);
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      basePosition: positionRef.current,
    };
  };
  const handleDragPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const panel = panelRef.current;
    const host = panel?.offsetParent as HTMLElement | null;
    if (!panel || !host) return;
    const deltaX = event.clientX - drag.startX;
    const deltaY = event.clientY - drag.startY;
    const next = clampToolbarPosition(
      { x: drag.basePosition.x + deltaX, y: drag.basePosition.y + deltaY },
      panel.getBoundingClientRect(),
      host.getBoundingClientRect(),
      positionRef.current,
    );
    positionRef.current = next;
    setPosition(next);
  };
  const handleDragPointerEnd = (event: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    persistAiPanelPosition(positionRef.current);
    dragRef.current = null;
    if (event.type !== "lostpointercapture") {
      try {
        event.currentTarget.releasePointerCapture?.(event.pointerId);
      } catch {
        // The browser may have already released capture for this pointer.
      }
    }
  };

  useEffect(() => {
    setProviders([]);
    try {
      setPreferredId(Number(localStorage.getItem(providerKey)) || null);
    } catch {
      setPreferredId(null);
    }
    let generation = 0;
    async function load() {
      const current = ++generation;
      const list = await getAiProviders().catch(() => []);
      if (current !== generation) return;
      setProviders(
        list.filter(
          (provider) => provider.enabled && provider.providerType !== "chatgpt",
        ),
      );
      setLoading(false);
    }
    void load();
    window.addEventListener(AI_PROVIDERS_CHANGED_EVENT, load);
    return () => {
      generation++;
      window.removeEventListener(AI_PROVIDERS_CHANGED_EVENT, load);
    };
  }, [providerKey]);

  useEffect(() => {
    window.requestAnimationFrame(() => textareaRef.current?.focus());
  }, []);

  useEffect(() => {
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight });
  }, [state.assistantText, state.tools.length, history.length]);

  const handleResolved = useCallback(
    (
      id: number,
      status: "applied" | "failed" | "rejected",
      resultSummary?: string,
    ) => {
      setResolvedProposals((current) => ({
        ...current,
        [id]: { status, resultSummary },
      }));
    },
    [],
  );

  const handleSend = useCallback(() => {
    const message = input.trim();
    if (!message || !providerId || state.streaming) return;

    setHistory((current) => [...current, userEntry(message)]);
    setInput("");

    void send({
      message,
      providerId,
      conversationId: conversationIdRef.current,
      activeTab: activeTab ?? `terminal:${hostLabel}`,
      onComplete: (conversationId, reply, tools) => {
        conversationIdRef.current = conversationId;
        const runId = runCountRef.current++;
        setHistory((current) => [
          ...current,
          ...finishedRunEntries(runId, tools, reply),
        ]);
      },
    });
  }, [activeTab, hostLabel, input, providerId, send, state.streaming]);

  const proposals: AiProposal[] = state.proposals.map((proposal) => {
    const resolved = resolvedProposals[proposal.id];
    if (!resolved) return proposal;
    return {
      ...proposal,
      status: resolved.status,
      resultSummary: resolved.resultSummary ?? proposal.resultSummary,
    };
  });

  const timeline = buildTimeline(history, state, proposals);

  return (
    <div
      ref={panelRef}
      className={
        embedded
          ? "flex h-full min-h-0 flex-col bg-background"
          : "absolute right-2 top-12 z-[120] flex max-h-[calc(100%-4rem)] w-[min(420px,calc(100vw-1rem))] flex-col border border-border bg-background shadow-xl"
      }
      style={
        embedded
          ? undefined
          : { transform: `translate(${position.x}px, ${position.y}px)` }
      }
      onClick={(event) => event.stopPropagation()}
    >
      <div
        className={`flex items-center justify-between gap-2 border-b border-border px-3 py-2 ${
          embedded ? "" : "cursor-grab active:cursor-grabbing"
        }`}
        onPointerDown={handleDragPointerDown}
        onPointerMove={handleDragPointerMove}
        onPointerUp={handleDragPointerEnd}
        onPointerCancel={handleDragPointerEnd}
        onLostPointerCapture={handleDragPointerEnd}
      >
        <div className="flex min-w-0 items-center gap-2">
          {!embedded && (
            <GripVertical className="size-3.5 shrink-0 text-muted-foreground" />
          )}
          <Bot className="size-4 shrink-0 text-accent-brand" />
          <div className="min-w-0">
            <div className="truncate text-xs font-bold text-foreground">
              {t("ai.assistant")}
            </div>
            <div className="truncate text-[10px] text-muted-foreground">
              {hostLabel}
            </div>
          </div>
        </div>
        <div className="flex items-center gap-1">
          <Button
            type="button"
            size="icon"
            variant="ghost"
            className="size-7"
            onClick={stop}
            disabled={!state.streaming}
            title={t("ai.stop")}
          >
            <Square className="size-3.5" />
          </Button>
          {!embedded && (
            <Button
              type="button"
              size="icon"
              variant="ghost"
              className="size-7"
              onClick={onClose}
              title={t("common.close")}
            >
              <X className="size-3.5" />
            </Button>
          )}
        </div>
      </div>

      <div
        ref={scrollRef}
        className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto p-3"
      >
        {timeline.length === 0 && !loading && (
          <div className="text-xs text-muted-foreground">
            {t("ai.terminalPanelEmpty")}
          </div>
        )}
        {!loading && providers.length === 0 && (
          <div className="border border-border bg-muted/30 px-2 py-1.5 text-xs text-muted-foreground">
            {t("ai.noProvidersConfigured")}
          </div>
        )}
        {state.streaming && (
          <div
            role="status"
            className="flex items-center gap-2 text-xs text-muted-foreground"
          >
            <Loader2 className="size-3.5 animate-spin text-accent-brand" />
            {t("agents.working")}
          </div>
        )}

        {state.error && (
          <div className="border border-destructive/30 bg-destructive/10 px-2 py-1.5 text-xs text-destructive">
            {state.error}
          </div>
        )}
        {timeline.map((item) => {
          if (item.kind === "message") {
            return (
              <AiMessage
                key={item.key}
                role={item.role}
                content={item.content}
              />
            );
          }
          if (item.kind === "tool") {
            return (
              <AiToolCall
                key={item.key}
                tool={item.tool}
                streaming={item.live && state.streaming}
              />
            );
          }
          return (
            <TerminalProposalCard
              key={item.key}
              proposal={item.proposal}
              hostId={hostId}
              onRunInTerminal={onRunInTerminal}
              onResolved={handleResolved}
            />
          );
        })}
      </div>

      <div className="flex flex-col gap-2 border-t border-border p-3">
        {providers.length > 0 && (
          <Select
            value={String(providerId)}
            onValueChange={chooseProvider}
            disabled={state.streaming}
          >
            <SelectTrigger
              aria-label={t("ai.selectProvider")}
              className="h-7 w-full min-w-0 rounded-none text-xs"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {providers.map((provider) => (
                <SelectItem key={provider.id} value={String(provider.id)}>
                  {provider.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
        <textarea
          ref={textareaRef}
          value={input}
          onChange={(event) => setInput(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey) {
              event.preventDefault();
              handleSend();
            }
          }}
          placeholder={t("ai.terminalPanelPlaceholder")}
          rows={3}
          className="min-h-20 resize-none border border-border bg-(--field) px-2 py-1.5 text-xs text-foreground outline-none focus-visible:ring-1 focus-visible:ring-ring"
          disabled={state.streaming || providers.length === 0}
        />
        <Button
          variant="outline"
          type="button"
          size="sm"
          className="h-8 gap-1.5 border-accent-brand/40 text-accent-brand hover:bg-accent-brand/10 hover:text-accent-brand dark:border-accent-brand/40 dark:bg-transparent dark:hover:bg-accent-brand/10"
          disabled={state.streaming || !input.trim() || !providerId}
          onClick={handleSend}
        >
          <Send className="size-3.5" />
          {t("ai.send")}
        </Button>
      </div>
    </div>
  );
}
