// Inline Agent Terminal backend.
//
// The agent proposes a command with terminal_propose; the reply shows it in an
// inline terminal card (the `agent-terminal` directive). Nothing runs until the
// user presses Run in that card. The command then runs in a PTY in the
// thread's environment through bb.sdk.terminals, the card streams its output,
// and terminal_wait hands the result back to the agent.
import { randomBytes } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  DIRECTIVE,
  FINAL,
  proposalsTag,
  rpcContract,
  sessionIdSchema,
  sessionSchema,
  sessionTag,
  type Session,
} from "./lib/contract";
import { tail, toPlainText } from "./lib/output";

/** Raw PTY text kept in memory per session. */
const RAW_MAX = 1_000_000;
/** Plain-text tail the card shows and storage keeps (KV values cap at 256 KB). */
const VIEW_MAX = 64_000;
/** Plain-text tail a terminal_wait result carries by default. */
const AGENT_MAX = 16_000;
const POLL_MS = 300;
const PERSIST_MS = 3_000;
/** Consecutive failed output reads before the session counts as lost. */
const MAX_POLL_ERRORS = 10;
/** Sessions untouched this long are deleted, except running ones. */
export const RETENTION_MS = 14 * 24 * 60 * 60 * 1000;
const COLS = 120;
const ROWS = 32;

const storageKey = (id: string) => `session:${id}`;

interface Live {
  session: Session;
  stopRequested: boolean;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function newId(): string {
  // 12 base-36 characters from 64 random bits.
  const n = randomBytes(8).readBigUInt64BE();
  return n.toString(36).padStart(13, "0").slice(-12);
}

function formatDuration(session: Session): string {
  if (session.startedAt === null) return "";
  const end = session.finishedAt ?? Date.now();
  return `${((end - session.startedAt) / 1000).toFixed(1)}s`;
}

export function describe(session: Session, maxChars = AGENT_MAX): string {
  const head = `Terminal session ${session.id}`;
  const lines: string[] = [];
  switch (session.status) {
    case "proposed":
      lines.push(`${head}: waiting for the user to press Run.`);
      break;
    case "running":
      lines.push(`${head}: still running (${formatDuration(session)}).`);
      break;
    case "exited":
      lines.push(`${head}: exited with code ${session.exitCode ?? "unknown"} after ${formatDuration(session)}.`);
      break;
    case "stopped":
      lines.push(`${head}: stopped by the user after ${formatDuration(session)}.`);
      break;
    case "declined":
      lines.push(`${head}: the user declined to run it. Do not retry the same command without asking.`);
      break;
    case "failed":
      lines.push(`${head}: failed — ${session.error ?? "unknown error"}.`);
      break;
  }
  lines.push(`Command: ${session.command}`);
  if (session.status !== "proposed" && session.status !== "declined") {
    const out = tail(session.output, maxChars);
    const cut = out.truncated || session.truncated;
    lines.push(cut ? `Output (last ${out.text.length} characters):` : "Output:");
    lines.push(out.text.trim() === "" ? "(no output yet)" : out.text);
  }
  return lines.join("\n");
}

export default async function plugin(bb: BbPluginApi) {
  // One promise per session id, so concurrent loads share one entry.
  const live = new Map<string, Promise<Live | null>>();
  let disposed = false;

  const invalidate = (id: string) => bb.rpc.experimental_invalidate([sessionTag(id)]);
  const invalidateProposals = (threadId: string) => bb.rpc.experimental_invalidate([proposalsTag(threadId)]);
  const persist = (session: Session) => bb.storage.kv.set(storageKey(session.id), session);

  async function readStored(id: string): Promise<Live | null> {
    const stored = sessionSchema.safeParse(await bb.storage.kv.get(storageKey(id)));
    if (!stored.success) return null;
    const entry: Live = { session: stored.data, stopRequested: false };
    if (entry.session.status === "running") {
      // A previous plugin instance was polling it; that loop is gone.
      Object.assign(entry.session, {
        status: "failed",
        error: "the plugin reloaded while the command ran; its output stops here",
        finishedAt: Date.now(),
      } satisfies Partial<Session>);
      await persist(entry.session);
    }
    return entry;
  }

  function load(id: string): Promise<Live | null> {
    let entry = live.get(id);
    if (entry === undefined) {
      entry = readStored(id);
      live.set(id, entry);
      entry.then((found) => found ?? live.delete(id), () => live.delete(id));
    }
    return entry;
  }

  async function loadFor(id: string, threadId: string): Promise<Live> {
    const entry = await load(id);
    if (entry === null || entry.session.threadId !== threadId) {
      throw new Error(`No terminal session ${id} in this thread; sessions are kept for 14 days`);
    }
    return entry;
  }

  async function finish(entry: Live, patch: Partial<Session>) {
    Object.assign(entry.session, { finishedAt: Date.now(), ...patch });
    invalidate(entry.session.id);
    await persist(entry.session).catch((error) => bb.log.warn(`persist failed: ${(error as Error).message}`));
    if (entry.session.status === "declined" || entry.session.status === "failed") {
      invalidateProposals(entry.session.threadId);
    }
  }

  /** Streams a running terminal's output into the session until it ends. */
  async function pump(entry: Live, terminalId: string) {
    const { session } = entry;
    const decoder = new TextDecoder();
    let raw = "";
    let nextSeq = 0;
    let errors = 0;
    let persistedAt = Date.now();
    while (!disposed) {
      let out;
      try {
        out = await bb.sdk.terminals.output({ terminalId, sinceSeq: nextSeq });
        errors = 0;
      } catch (error) {
        if (disposed) return;
        if (entry.stopRequested) return finish(entry, { status: "stopped" });
        if (++errors < MAX_POLL_ERRORS) {
          await sleep(POLL_MS * errors);
          continue;
        }
        // The command may still run; leave its terminal for the user.
        return finish(entry, { status: "failed", error: `lost the terminal: ${(error as Error).message}` });
      }
      const ended = out.status === "exited" || out.closeReason !== null;
      if (out.truncated) {
        session.truncated = true;
        decoder.decode(); // drop a multibyte sequence split by the skipped chunks
      }
      if (out.chunks.length > 0 || ended) {
        for (const chunk of out.chunks) {
          raw += decoder.decode(Buffer.from(chunk.dataBase64, "base64"), { stream: true });
        }
        if (ended) raw += decoder.decode();
        if (raw.length > RAW_MAX) {
          raw = raw.slice(raw.length - RAW_MAX);
          session.truncated = true;
        }
        const view = tail(toPlainText(raw), VIEW_MAX);
        session.output = view.text;
        if (view.truncated) session.truncated = true;
        nextSeq = out.nextSeq;
      }
      if (ended) {
        const byUser = entry.stopRequested || out.closeReason === "user";
        await finish(
          entry,
          byUser
            ? { status: "stopped", exitCode: out.exitCode }
            : out.status === "exited"
              ? { status: "exited", exitCode: out.exitCode }
              : { status: "failed", exitCode: out.exitCode, error: `terminal closed (${out.closeReason})` },
        );
        // An exited session holds no process; drop it from the host's list.
        bb.sdk.terminals.close({ terminalId, mode: "force" }).catch(() => {});
        return;
      }
      if (out.chunks.length > 0) {
        invalidate(session.id);
        if (Date.now() - persistedAt >= PERSIST_MS) {
          persistedAt = Date.now();
          await persist(session).catch(() => {});
        }
      }
      await sleep(POLL_MS);
    }
  }

  async function run(entry: Live): Promise<Session> {
    const { session } = entry;
    if (session.status !== "proposed") return session;
    // Synchronous claim: a second Run sees "running" and returns.
    Object.assign(session, { status: "running", startedAt: Date.now() } satisfies Partial<Session>);
    try {
      await persist(session);
      invalidate(session.id);
      invalidateProposals(session.threadId);
      const terminal = await bb.sdk.terminals.create({
        scope: { kind: "thread", threadId: session.threadId },
        cols: COLS,
        rows: ROWS,
        title: session.title,
        start: { mode: "command", command: session.command },
      });
      session.terminalId = terminal.id;
      if (entry.stopRequested || disposed) {
        await bb.sdk.terminals.close({ terminalId: terminal.id, mode: "force" }).catch(() => {});
        await finish(entry, { status: "stopped" });
        return session;
      }
      await persist(session);
      invalidate(session.id);
      void pump(entry, terminal.id);
    } catch (error) {
      await finish(entry, { status: "failed", error: `could not start: ${(error as Error).message}` });
    }
    return session;
  }

  /** Decline a proposed command, or stop a running one. */
  async function stop(entry: Live): Promise<Session> {
    const { session } = entry;
    if (session.status === "proposed") {
      await finish(entry, { status: "declined" });
    } else if (session.status === "running") {
      entry.stopRequested = true;
      // Without a terminal id, run() is still creating it and closes it itself.
      if (session.terminalId !== null) {
        await bb.sdk.terminals.close({ terminalId: session.terminalId, mode: "force" });
      }
    }
    return session;
  }

  bb.rpc.register(rpcContract, {
    proposals: async ({ threadId }) => {
      const proposals: Session[] = [];
      for (const key of await bb.storage.kv.list("session:")) {
        const stored = sessionSchema.safeParse(await bb.storage.kv.get(key));
        if (stored.success && stored.data.threadId === threadId && stored.data.status === "proposed") {
          proposals.push(stored.data);
        }
      }
      return proposals.sort((a, b) => a.createdAt - b.createdAt).map(({ id }) => id);
    },
    get: async ({ id, threadId }) => (await loadFor(id, threadId)).session,
    run: async ({ id, threadId }) => run(await loadFor(id, threadId)),
    stop: async ({ id, threadId }) => stop(await loadFor(id, threadId)),
  });

  const directive = (id: string) => `::${DIRECTIVE}{id="${id}"}`;

  bb.agents.registerTool({
    name: "terminal_propose",
    description:
      "Propose a shell command to run in an inline terminal inside this thread. The user sees the command and runs it with the Run button; nothing runs before that. Returns a session id and a directive to put in your reply.",
    instructions:
      "Inline terminal: use terminal_propose when the user wants to see and approve the commands you run, asks for the inline terminal, or when a command must run under the user's control (commit/push guarded to the user's terminal, deploys, interactive logins, anything destructive). Routine read-only commands stay with your own shell tool. " +
      "The proposed command appears above the message composer. After terminal_propose, write its directive line, exactly as returned, as a standalone line of your reply, outside code fences, to keep the terminal and its output in the transcript; then call terminal_wait with the session id to get the exit code and output. " +
      "If terminal_wait says the session is still waiting or running, call it again or tell the user what you are waiting for. A declined session means the user refused: ask before trying something else. " +
      "Never start a proposed session yourself (for example through the plugin's RPC): only the user runs it.",
    presentation: {
      label: { pending: "Proposing a terminal command", completed: "Proposed a terminal command" },
      icon: { glyph: "Terminal" },
    },
    parameters: z.object({
      command: z
        .string()
        .min(1)
        .max(8_000)
        .describe("Shell command; runs in the thread's working directory. Multi-line scripts are fine."),
      title: z.string().trim().min(1).max(80).optional().describe("Short label for the terminal card."),
    }),
    async execute({ command, title }, { threadId }) {
      if (!threadId) {
        return { content: [{ type: "text" as const, text: "terminal_propose works only inside a thread." }], isError: true };
      }
      const session: Session = {
        id: newId(),
        threadId,
        title: title ?? command.split("\n")[0].slice(0, 80),
        command,
        status: "proposed",
        exitCode: null,
        error: null,
        terminalId: null,
        output: "",
        truncated: false,
        createdAt: Date.now(),
        startedAt: null,
        finishedAt: null,
      };
      await persist(session);
      live.set(session.id, Promise.resolve({ session, stopRequested: false }));
      invalidateProposals(threadId);
      return [
        `Session ${session.id} proposed. Put this line in your reply now, on its own line and outside code fences:`,
        directive(session.id),
        `Then call terminal_wait with sessionId "${session.id}".`,
      ].join("\n");
    },
  });

  bb.agents.registerTool({
    name: "terminal_wait",
    description:
      "Wait for an inline terminal session from terminal_propose: until the user runs it and the command finishes, the user declines or stops it, or the timeout passes. Returns the status, exit code and the output tail.",
    presentation: {
      label: { pending: "Waiting for the inline terminal", completed: "Read the inline terminal" },
      icon: { glyph: "Terminal" },
    },
    parameters: z.object({
      sessionId: sessionIdSchema,
      timeoutSeconds: z.number().int().min(1).max(1_800).default(600).describe("How long to wait, 1–1800 s."),
      maxOutputChars: z.number().int().min(200).max(VIEW_MAX).default(AGENT_MAX).describe("Output tail to return."),
    }),
    async execute({ sessionId, timeoutSeconds, maxOutputChars }, { threadId, signal }) {
      const entry = threadId ? await load(sessionId) : null;
      if (entry === null || entry.session.threadId !== threadId) {
        return { content: [{ type: "text" as const, text: `No terminal session ${sessionId} in this thread.` }], isError: true };
      }
      const deadline = Date.now() + timeoutSeconds * 1_000;
      while (!FINAL.has(entry.session.status) && Date.now() < deadline && !signal?.aborted && !disposed) {
        await sleep(Math.min(POLL_MS, Math.max(0, deadline - Date.now())));
      }
      return describe(entry.session, maxOutputChars);
    },
  });

  /** Deletes sessions that finished, or were never run, more than RETENTION_MS ago. */
  async function prune(now = Date.now()): Promise<number> {
    let removed = 0;
    for (const key of await bb.storage.kv.list("session:")) {
      const parsed = sessionSchema.safeParse(await bb.storage.kv.get(key));
      if (parsed.success) {
        const { id, status, finishedAt, createdAt } = parsed.data;
        if (status === "running") continue;
        if (now - (finishedAt ?? createdAt) < RETENTION_MS) continue;
        live.delete(id);
      }
      await bb.storage.kv.delete(key);
      if (parsed.success && parsed.data.status === "proposed") invalidateProposals(parsed.data.threadId);
      removed++;
    }
    return removed;
  }

  bb.background.schedule("prune-sessions", "17 4 * * *", async () => {
    const removed = await prune();
    if (removed > 0) bb.log.info(`pruned ${removed} terminal sessions`);
  });

  bb.onDispose(() => {
    disposed = true;
  });
  bb.log.info("loaded");
}
