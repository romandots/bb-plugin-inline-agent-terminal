// Shared between server.ts and app.tsx. Type-only SDK import: the frontend
// bundles this file, and a Git install has no SDK to resolve at runtime.
import type { PluginRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

/** Directive name: `::agent-terminal{id="…"}` in an assistant message. */
export const DIRECTIVE = "agent-terminal";

export const STATUSES = [
  "proposed", // shown to the user, waiting for Run
  "running",
  "exited", // the command finished on its own
  "stopped", // the user stopped it
  "declined", // the user declined to run it
  "failed", // could not start, or the plugin lost track of it
] as const;
export const statusSchema = z.enum(STATUSES);
export type Status = z.infer<typeof statusSchema>;

export const FINAL: ReadonlySet<Status> = new Set(["exited", "stopped", "declined", "failed"]);

export const sessionIdSchema = z.string().regex(/^[a-z0-9]{12}$/);

export const sessionSchema = z.object({
  id: sessionIdSchema,
  threadId: z.string(),
  title: z.string(),
  command: z.string(),
  status: statusSchema,
  exitCode: z.number().nullable(),
  error: z.string().nullable(),
  terminalId: z.string().nullable(),
  /** Plain text: escapes stripped, carriage returns applied, tail kept. */
  output: z.string(),
  truncated: z.boolean(),
  createdAt: z.number(),
  startedAt: z.number().nullable(),
  finishedAt: z.number().nullable(),
});
export type Session = z.infer<typeof sessionSchema>;

const target = z.object({ id: sessionIdSchema, threadId: z.string().min(1) }).strict();
type Target = z.infer<typeof target>;

export const sessionTag = (id: string) => `session:${id}`;
export const proposalsTag = (threadId: string) => `proposals:${threadId}`;
const tags = ({ id }: Target) => [sessionTag(id)];

export const rpcContract = {
  proposals: {
    input: target.pick({ threadId: true }),
    output: z.array(sessionIdSchema),
    tags: ({ threadId }: Pick<Target, "threadId">) => [proposalsTag(threadId)],
  },
  get: { input: target, output: sessionSchema, tags },
  run: { input: target, output: sessionSchema, tags },
  /** Declines a proposed session or stops a running one. */
  stop: { input: target, output: sessionSchema, tags },
} satisfies PluginRpcContract;

/** Characters that make the shown command differ from what runs: bidi controls, zero-width, other invisible controls. */
export const HIDDEN_CHARS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/;
