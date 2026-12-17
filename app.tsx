// Inline Agent Terminal frontend: the `agent-terminal` message directive.
// The card shows the command the agent proposed; Run starts it in the
// thread's environment and the card streams the output.
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import {
  definePluginApp,
  experimental_useRpcQuery,
  useBbNavigate,
  useComposer,
  useRpc,
  type PluginMessageDirectiveProps,
} from "@get-bb/plugin-sdk/app";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import { DIRECTIVE, HIDDEN_CHARS, rpcContract, sessionIdSchema, type Session } from "./lib/contract";

function statusLine(session: Session, now: number): string {
  const elapsed =
    session.startedAt === null ? "" : `${(((session.finishedAt ?? now) - session.startedAt) / 1000).toFixed(1)}s`;
  switch (session.status) {
    case "proposed":
      return "Waiting for you to run it";
    case "running":
      return `Running · ${elapsed}`;
    case "exited":
      return `Exited ${session.exitCode ?? "?"} · ${elapsed}`;
    case "stopped":
      return `Stopped · ${elapsed}`;
    case "declined":
      return "Declined";
    case "failed":
      return `Failed: ${session.error ?? "unknown error"}`;
  }
}

function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(timer);
  }, [active]);
  return now;
}

function TerminalCard({ attributes, message }: PluginMessageDirectiveProps) {
  const id = sessionIdSchema.safeParse(attributes.id);
  if (!id.success) {
    return <Frame><p className="px-3 py-2 text-xs text-destructive">Bad terminal directive: no valid id.</p></Frame>;
  }
  return <SessionCard id={id.data} threadId={message.threadId} />;
}

const terminalColors = {
  "--background": "light-dark(#18181b, #fafafa)",
  "--foreground": "light-dark(#fafafa, #18181b)",
  "--muted-foreground": "light-dark(#a1a1aa, #52525b)",
  "--border": "light-dark(#52525b, #a1a1aa)",
  "--input": "var(--border)",
  "--ring": "var(--foreground)",
  "--state-hover": "light-dark(#3f3f46, #e4e4e7)",
  "--state-active": "var(--state-hover)",
  "--destructive": "light-dark(#fca5a5, #b91c1c)",
} as CSSProperties;

function Frame({ children }: { children: ReactNode }) {
  return (
    <div style={terminalColors} className="my-3 overflow-hidden rounded-lg border border-border bg-background text-sm text-foreground">
      {children}
    </div>
  );
}

function ProposalBanner() {
  const { scope } = useComposer();
  return scope.kind === "thread" ? <ThreadProposals threadId={scope.threadId} /> : null;
}

function ThreadProposals({ threadId }: { threadId: string }) {
  const { data: ids } = experimental_useRpcQuery({
    contract: rpcContract,
    method: "proposals",
    input: { threadId },
  });
  if (!ids?.length) return null;

  return (
    <div className="max-h-64 overflow-y-auto">
      {ids.map((id) => <SessionCard key={id} id={id} threadId={threadId} proposalOnly />)}
    </div>
  );
}

function SessionCard({ id, threadId, proposalOnly = false }: { id: string; threadId: string; proposalOnly?: boolean }) {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useBbNavigate();
  const { data: session, error } = experimental_useRpcQuery({
    contract: rpcContract,
    method: "get",
    input: { id, threadId },
  });
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const outputRef = useRef<HTMLPreElement>(null);
  const running = session?.status === "running";
  const now = useNow(running);

  useEffect(() => {
    const el = outputRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [session?.output]);

  if (proposalOnly && session?.status !== "proposed") return null;

  if (!session) {
    return (
      <Frame>
        <p className="px-3 py-2 text-xs text-muted-foreground">
          {error ? `Terminal session unavailable: ${error.message}` : "Loading terminal…"}
        </p>
      </Frame>
    );
  }

  const act = (method: "run" | "stop") => {
    setBusy(true);
    setActionError(null);
    rpc
      .call(method, { id, threadId })
      .catch((err: Error) => setActionError(err.message))
      .finally(() => setBusy(false));
  };

  const failed = session.status === "failed" || (session.status === "exited" && session.exitCode !== 0);

  return (
    <Frame>
      <div className="flex items-center gap-2 border-b border-border/60 px-3 py-1.5">
        <Icon name="Terminal" className="size-4 text-muted-foreground" />
        <span className="min-w-0 flex-1 truncate text-xs font-medium text-muted-foreground" title={session.title}>
          {session.title}
        </span>
        {session.status === "proposed" ? (
          <>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => act("stop")} aria-label="Don't run">
              <Icon name="X" />
              Decline
            </Button>
            <Button size="sm" disabled={busy} onClick={() => act("run")} aria-label="Run in this thread's environment">
              <Icon name="Play" />
              Run
            </Button>
          </>
        ) : null}
        {running ? (
          <>
            {session.terminalId ? (
              <Button
                size="sm"
                variant="ghost"
                aria-label="Open in the terminal panel to type into it"
                onClick={() => void navigate.experimental_openTerminal({ terminalId: session.terminalId! })}
              >
                <Icon name="PanelRight" />
              </Button>
            ) : null}
            <Button size="sm" variant="outline" disabled={busy} onClick={() => act("stop")}>
              <Icon name="Square" />
              Stop
            </Button>
          </>
        ) : null}
      </div>
      <pre className={cn("m-0 overflow-auto whitespace-pre-wrap break-words px-3 py-2 font-mono text-[13px] leading-relaxed", proposalOnly && "max-h-32")}>
        <span className="select-none text-muted-foreground">$ </span>
        {session.command}
      </pre>
      {session.status === "proposed" && HIDDEN_CHARS.test(session.command) ? (
        <p className="m-0 border-t border-border/60 px-3 py-1.5 text-xs text-destructive">
          The command contains invisible or direction-changing characters, so what runs may differ from what you see.
        </p>
      ) : null}
      {session.status === "proposed" || session.status === "declined" ? null : (
        <pre
          ref={outputRef}
          className="m-0 max-h-80 overflow-auto whitespace-pre-wrap break-words border-t border-border/60 px-3 py-2 font-mono text-xs leading-relaxed"
        >
          {session.truncated ? <span className="text-muted-foreground">… earlier output trimmed{"\n"}</span> : null}
          {session.output === "" && running ? <span className="text-muted-foreground">…</span> : session.output}
        </pre>
      )}
      <div
        className={cn(
          "flex items-center gap-2 border-t border-border/60 px-3 py-1 text-xs",
          failed ? "text-destructive" : "text-muted-foreground",
        )}
      >
        {running ? <Icon name="Loader2" className="size-3 animate-spin" /> : null}
        <span>{statusLine(session, now)}</span>
        {actionError ? <span className="text-destructive">· {actionError}</span> : null}
      </div>
    </Frame>
  );
}

export default definePluginApp((app) => {
  app.slots.messageDirective({ id: DIRECTIVE, component: TerminalCard });
  app.composer.customize({
    id: DIRECTIVE,
    scopes: ["thread"],
    banners: [{ id: DIRECTIVE, chrome: "bare", component: ProposalBanner }],
  });
});
