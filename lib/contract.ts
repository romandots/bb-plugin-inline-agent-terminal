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
const tags = ({ id }: Target) => [sessionTag(id)];

export const rpcContract = {
  get: { input: target, output: sessionSchema, tags },
  run: { input: target, output: sessionSchema, tags },
  decline: { input: target, output: sessionSchema, tags },
  stop: { input: target, output: sessionSchema, tags },
} satisfies PluginRpcContract;
