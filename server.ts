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
const INVALIDATE_MS = 250;
const COLS = 120;
const ROWS = 32;

const storageKey = (id: string) => `session:${id}`;

interface Live {
  session: Session;
  raw: string;
  decoder: TextDecoder;
  nextSeq: number;
  stopRequested: boolean;
  waiters: Set<(force?: boolean) => void>;
  persistedAt: number;
  invalidateTimer: ReturnType<typeof setTimeout> | null;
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
  const live = new Map<string, Live>();
  let disposed = false;

  function invalidateSoon(entry: Live) {
    if (entry.invalidateTimer !== null) return;
    entry.invalidateTimer = setTimeout(() => {
      entry.invalidateTimer = null;
      bb.rpc.experimental_invalidate([sessionTag(entry.session.id)]);
    }, INVALIDATE_MS);
  }

  async function persist(entry: Live) {
    entry.persistedAt = Date.now();
    await bb.storage.kv.set(storageKey(entry.session.id), entry.session);
  }

  /** Publishes a state change: storage, open cards, and waiting tools. */
  async function changed(entry: Live, { final = false } = {}) {
    if (final || Date.now() - entry.persistedAt >= PERSIST_MS) await persist(entry);
    if (final) {
      if (entry.invalidateTimer !== null) clearTimeout(entry.invalidateTimer);
      entry.invalidateTimer = null;
      bb.rpc.experimental_invalidate([sessionTag(entry.session.id)]);
    } else {
      invalidateSoon(entry);
    }
    for (const wake of entry.waiters) wake();
  }

  async function load(id: string): Promise<Live | null> {
    const cached = live.get(id);
    if (cached) return cached;
    const stored = sessionSchema.safeParse(await bb.storage.kv.get(storageKey(id)));
    if (!stored.success) return null;
    const entry: Live = {
      session: stored.data,
      raw: "",
      decoder: new TextDecoder(),
      nextSeq: 0,
      stopRequested: false,
      waiters: new Set(),
      persistedAt: Date.now(),
      invalidateTimer: null,
    };
    live.set(id, entry);
    if (entry.session.status === "running") {
      // A previous plugin instance was polling it; that loop is gone.
      Object.assign(entry.session, {
        status: "failed",
        error: "the plugin reloaded while the command ran; its output stops here",
        finishedAt: Date.now(),
      } satisfies Partial<Session>);
      await persist(entry);
    }
    return entry;
  }

  async function loadFor(id: string, threadId: string): Promise<Live> {
    const entry = await load(id);
    if (entry === null || entry.session.threadId !== threadId) {
      throw new Error(`No terminal session ${id} in this thread`);
    }
    return entry;
  }

  function appendOutput(entry: Live, text: string) {
    entry.raw += text;
    if (entry.raw.length > RAW_MAX) {
      entry.raw = entry.raw.slice(entry.raw.length - RAW_MAX);
      entry.session.truncated = true;
    }
    const view = tail(toPlainText(entry.raw), VIEW_MAX);
    entry.session.output = view.text;
    if (view.truncated) entry.session.truncated = true;
  }

  async function finish(entry: Live, patch: Partial<Session>) {
    Object.assign(entry.session, { finishedAt: Date.now(), ...patch });
    await changed(entry, { final: true });
  }

  async function pump(entry: Live, terminalId: string) {
    try {
      for (;;) {
        if (disposed) return;
        const out = await bb.sdk.terminals.output({ terminalId, sinceSeq: entry.nextSeq });
        if (out.truncated) entry.session.truncated = true;
        if (out.chunks.length > 0) {
          for (const chunk of out.chunks) {
            appendOutput(entry, entry.decoder.decode(Buffer.from(chunk.dataBase64, "base64"), { stream: true }));
          }
          entry.nextSeq = out.nextSeq;
          await changed(entry);
        }
        if (out.status === "exited" || out.closeReason !== null) {
          await finish(
            entry,
            entry.stopRequested
              ? { status: "stopped", exitCode: out.exitCode }
              : out.status === "exited"
                ? { status: "exited", exitCode: out.exitCode }
                : { status: "failed", exitCode: out.exitCode, error: `terminal closed (${out.closeReason})` },
          );
          break;
        }
        await sleep(POLL_MS);
      }
    } catch (error) {
      await finish(entry, { status: "failed", error: `lost the terminal: ${(error as Error).message}` });
    }
    // An exited session holds no process; drop it from the host's list.
    bb.sdk.terminals.close({ terminalId, mode: "force" }).catch(() => {});
  }

  async function run(entry: Live): Promise<Session> {
    const { session } = entry;
    if (session.status !== "proposed") return session;
    Object.assign(session, { status: "running", startedAt: Date.now() } satisfies Partial<Session>);
    await changed(entry, { final: true });
    try {
      const terminal = await bb.sdk.terminals.create({
        scope: { kind: "thread", threadId: session.threadId },
        cols: COLS,
        rows: ROWS,
        title: session.title,
        start: { mode: "command", command: session.command },
      });
      session.terminalId = terminal.id;
      await changed(entry, { final: true });
      void pump(entry, terminal.id);
    } catch (error) {
      await finish(entry, { status: "failed", error: `could not start: ${(error as Error).message}` });
    }
    return session;
  }

  async function stop(entry: Live): Promise<Session> {
    const { session } = entry;
    if (session.status === "proposed") {
      await finish(entry, { status: "declined" });
    } else if (session.status === "running" && session.terminalId !== null) {
      entry.stopRequested = true;
      await bb.sdk.terminals.close({ terminalId: session.terminalId, mode: "force" });
    }
    return session;
  }

  bb.rpc.register(rpcContract, {
    get: async ({ id, threadId }) => (await loadFor(id, threadId)).session,
    run: async ({ id, threadId }) => run(await loadFor(id, threadId)),
    decline: async ({ id, threadId }) => {
      const entry = await loadFor(id, threadId);
      if (entry.session.status === "proposed") await finish(entry, { status: "declined" });
      return entry.session;
    },
    stop: async ({ id, threadId }) => stop(await loadFor(id, threadId)),
  });

  const directive = (id: string) => `::${DIRECTIVE}{id="${id}"}`;

  bb.agents.registerTool({
    name: "terminal_propose",
    description:
      "Propose a shell command to run in an inline terminal inside this thread. The user sees the command and runs it with the Run button; nothing runs before that. Returns a session id and a directive to put in your reply.",
    instructions:
      "Inline terminal: use terminal_propose when the user wants to see and approve the commands you run, asks for the inline terminal, or when a command must run under the user's control (commit/push guarded to the user's terminal, deploys, interactive logins, anything destructive). Routine read-only commands stay with your own shell tool. " +
      "After terminal_propose, write its directive line, exactly as returned, as a standalone line of your reply, outside code fences, so the user sees the terminal card; then call terminal_wait with the session id to get the exit code and output. " +
      "If terminal_wait says the session is still waiting or running, call it again or tell the user what you are waiting for. A declined session means the user refused: ask before trying something else.",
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
      const entry: Live = {
        session,
        raw: "",
        decoder: new TextDecoder(),
        nextSeq: 0,
        stopRequested: false,
        waiters: new Set(),
        persistedAt: 0,
        invalidateTimer: null,
      };
      live.set(session.id, entry);
      await persist(entry);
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
        await new Promise<void>((resolve) => {
          const done = () => {
            clearTimeout(timer);
            entry.waiters.delete(wake);
            signal?.removeEventListener("abort", done);
            resolve();
          };
          // Output changes wake waiters too; only a status change ends the wait.
          const before = entry.session.status;
          const wake = (force?: boolean) => {
            if (force || entry.session.status !== before) done();
          };
          const timer = setTimeout(done, Math.max(0, deadline - Date.now()));
          entry.waiters.add(wake);
          signal?.addEventListener("abort", done, { once: true });
        });
      }
      return describe(entry.session, maxOutputChars);
    },
  });

  bb.onDispose(() => {
    disposed = true;
    for (const entry of live.values()) {
      if (entry.invalidateTimer !== null) clearTimeout(entry.invalidateTimer);
      for (const wake of [...entry.waiters]) wake(true);
    }
  });
  bb.log.info("loaded");
}
