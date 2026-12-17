import { afterEach, expect, it } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import plugin, { RETENTION_MS } from "./server";

type Out = { chunks: { seq: number; dataBase64: string }[]; status: string; exitCode: number | null; closeReason: string | null; nextSeq: number; truncated: boolean };

/** A fake PTY: `script` lists the output reads in order; the last one repeats. */
function fakeTerminals(script: Out[]) {
  const created: unknown[] = [];
  const closed: string[] = [];
  let reads = 0;
  const hooks = { beforeCreate: Promise.resolve() };
  return {
    created,
    closed,
    hooks,
    terminals: {
      create: async (args: unknown) => {
        await hooks.beforeCreate;
        created.push(args);
        return { id: "term_1" };
      },
      output: async () => script[Math.min(reads++, script.length - 1)],
      close: async ({ terminalId }: { terminalId: string }) => {
        closed.push(terminalId);
        return { id: terminalId };
      },
    },
  };
}

const b64 = (s: string) => Buffer.from(s).toString("base64");
const text = (r: unknown) => (typeof r === "string" ? r : JSON.stringify(r));
let dispose: (() => Promise<void>) | null = null;
afterEach(async () => {
  await dispose?.();
  dispose = null;
});

async function setup(script: Out[]) {
  const fake = fakeTerminals(script);
  const { bb, harness } = createFakePluginHost({ pluginId: "inline-agent-terminal", sdk: { terminals: fake.terminals } as never });
  await plugin(bb);
  dispose = () => harness.lifecycle.dispose();
  const proposed = text(await harness.behavior.callAgentTool("terminal_propose", { command: "make test" }, { threadId: "thr_1" }));
  const id = /Session (\w+) proposed/.exec(proposed)![1];
  return { fake, harness, id, proposed };
}

it("runs only after the user presses Run and returns output to the agent", async () => {
  const { fake, harness, id, proposed } = await setup([
    { chunks: [{ seq: 1, dataBase64: b64("\u001b[32mok\u001b[0m\r\n") }], status: "running", exitCode: null, closeReason: null, nextSeq: 2, truncated: false },
    { chunks: [{ seq: 2, dataBase64: b64("done\r\n") }], status: "exited", exitCode: 0, closeReason: "process-exit", nextSeq: 3, truncated: false },
  ]);
  expect(proposed).toContain(`::agent-terminal{id="${id}"}`);
  expect(fake.created).toHaveLength(0);
  expect(await harness.behavior.callRpc("proposals", { threadId: "thr_1" })).toEqual([id]);

  const waiting = harness.behavior.callAgentTool("terminal_wait", { sessionId: id, timeoutSeconds: 5 }, { threadId: "thr_1" });
  await harness.behavior.callRpc("run", { id, threadId: "thr_1" });
  expect(await harness.behavior.callRpc("proposals", { threadId: "thr_1" })).toEqual([]);
  const result = text(await waiting);

  expect(fake.created).toEqual([
    expect.objectContaining({ scope: { kind: "thread", threadId: "thr_1" }, start: { mode: "command", command: "make test" } }),
  ]);
  expect(result).toContain("exited with code 0");
  expect(result).toContain("ok\ndone");
  expect(fake.closed).toEqual(["term_1"]);
});

it("reports a declined command without running it", async () => {
  const { fake, harness, id } = await setup([]);
  await harness.behavior.callRpc("stop", { id, threadId: "thr_1" });
  const result = text(await harness.behavior.callAgentTool("terminal_wait", { sessionId: id, timeoutSeconds: 1 }, { threadId: "thr_1" }));
  expect(result).toContain("declined");
  expect(fake.created).toHaveLength(0);
});

it("lists stored proposals after reload, scoped to their thread until declined", async () => {
  const { harness: original, id } = await setup([]);
  const { harness } = await original.lifecycle.reload(plugin);
  dispose = () => harness.lifecycle.dispose();
  expect(await harness.behavior.callRpc("proposals", { threadId: "thr_1" })).toEqual([id]);
  expect(await harness.behavior.callRpc("proposals", { threadId: "thr_other" })).toEqual([]);
  await harness.behavior.callRpc("stop", { id, threadId: "thr_1" });
  expect(await harness.behavior.callRpc("proposals", { threadId: "thr_1" })).toEqual([]);
});

it("marks a session the user stopped", async () => {
  const running: Out = { chunks: [], status: "running", exitCode: null, closeReason: null, nextSeq: 0, truncated: false };
  const exited: Out = { chunks: [], status: "exited", exitCode: 130, closeReason: "user", nextSeq: 0, truncated: false };
  const { fake, harness, id } = await setup([running, running, running, exited]);
  await harness.behavior.callRpc("run", { id, threadId: "thr_1" });
  await harness.behavior.callRpc("stop", { id, threadId: "thr_1" });
  const result = text(await harness.behavior.callAgentTool("terminal_wait", { sessionId: id, timeoutSeconds: 5 }, { threadId: "thr_1" }));
  expect(result).toContain("stopped by the user");
  expect(fake.closed[0]).toBe("term_1");
});

it("hides a session from another thread", async () => {
  const { harness, id } = await setup([]);
  await expect(harness.behavior.callRpc("run", { id, threadId: "thr_other" })).rejects.toThrow();
  const result = await harness.behavior.callAgentTool("terminal_wait", { sessionId: id }, { threadId: "thr_other" });
  expect(text(result)).toContain("No terminal session");
});

it("stops a command the user stopped while its terminal was being created", async () => {
  const { fake, harness, id } = await setup([]);
  let release!: () => void;
  fake.hooks.beforeCreate = new Promise<void>((resolve) => (release = resolve));
  const running = harness.behavior.callRpc("run", { id, threadId: "thr_1" });
  await new Promise((resolve) => setTimeout(resolve, 20));
  await harness.behavior.callRpc("stop", { id, threadId: "thr_1" });
  release();
  await running;
  const result = text(await harness.behavior.callAgentTool("terminal_wait", { sessionId: id, timeoutSeconds: 2 }, { threadId: "thr_1" }));
  expect(result).toContain("stopped by the user");
  expect(fake.closed).toEqual(["term_1"]);
});

it("starts one terminal when Run is pressed twice", async () => {
  const exited: Out = { chunks: [], status: "exited", exitCode: 0, closeReason: "process-exit", nextSeq: 0, truncated: false };
  const { fake, harness, id } = await setup([exited]);
  await Promise.all([
    harness.behavior.callRpc("run", { id, threadId: "thr_1" }),
    harness.behavior.callRpc("run", { id, threadId: "thr_1" }),
  ]);
  expect(fake.created).toHaveLength(1);
});

it("prunes sessions older than the retention window and keeps fresh ones", async () => {
  const fake = fakeTerminals([]);
  const { bb, harness } = createFakePluginHost({ pluginId: "inline-agent-terminal", sdk: { terminals: fake.terminals } as never });
  await plugin(bb);
  dispose = () => harness.lifecycle.dispose();
  const propose = async (command: string) =>
    /Session (\w+) proposed/.exec(text(await harness.behavior.callAgentTool("terminal_propose", { command }, { threadId: "thr_1" })))![1];
  const old = { id: await propose("old") };
  const stored = await bb.storage.kv.get<Record<string, unknown>>(`session:${old.id}`);
  await bb.storage.kv.set(`session:${old.id}`, { ...stored, createdAt: Date.now() - RETENTION_MS - 1 });
  const fresh = await propose("new");
  await harness.behavior.runSchedule("prune-sessions");
  expect(await bb.storage.kv.list("session:")).toEqual([`session:${fresh}`]);
  expect(await harness.behavior.callRpc("proposals", { threadId: "thr_1" })).toEqual([fresh]);
});
