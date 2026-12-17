# Inline Agent Terminal — spec

## Goal

A user-controlled terminal for the agent inside a bb thread, like the inline
terminal in Claude Code desktop: the agent shows a command, the user runs it
with one click, the agent reads the output.

## Acceptance

1. The agent proposes a command; the thread shows a card with the command and
   Run / Decline. Nothing runs before Run.
2. Run starts the command in the thread's environment (thread working
   directory, thread machine); the card streams output and shows the status.
3. The agent gets status, exit code and an output tail; a decline or stop is
   reported as such.
4. A session belongs to its thread: other threads cannot read or run it.
5. The card survives reloads of the page (state in plugin storage).
6. Pending commands show Run / Decline above the composer even when bb collapses
   the reasoning. Terminal cards use the opposite light or dark palette from bb.

## Design

- **Backend (`server.ts`).** Sessions `{ id, threadId, command, status,
  exitCode, output, … }` live in memory and in `bb.storage.kv`
  (`session:<id>`). Statuses: `proposed → running → exited | stopped | failed`,
  or `proposed → declined`.
  - Agent tools: `terminal_propose` (creates a `proposed` session, returns
    `::agent-terminal{id="…"}`), `terminal_wait` (blocks until a final status,
    the timeout or thread stop).
  - RPC for the card: `get`, `run`, `stop` (declines a proposed session, stops
    a running one), each matched against the message's `threadId`; tag
    `session:<id>` is invalidated on every poll that brought output.
  - Run = `bb.sdk.terminals.create({ scope: { kind: "thread" }, start: { mode:
    "command" } })`, then polling `terminals.output` every 300 ms until the
    terminal exits or closes; the exited terminal is closed afterwards. Ten
    failed reads in a row mark the session failed but leave the terminal
    running. Stop pressed while the terminal is being created closes it as
    soon as it exists.
  - Output: ANSI stripped, `\r` applied, tail of 64 KB kept (KV values cap at
    256 KB); raw text capped at 1 MB in memory.
- **Frontend (`app.tsx`).** `messageDirective` `agent-terminal` renders the
  card; it reads the session with `experimental_useRpcQuery` and opens the
  live session in bb's terminal panel with `experimental_openTerminal`.
  The thread composer banner reuses the same card for pending command IDs from
  the `proposals` RPC. Proposing, running, declining, or pruning a command
  refreshes the pending list for its thread.

## Decisions

- 2026-12-08: the command runs as the terminal's process (`start.mode =
  "command"`) rather than typed into a shell, so the exit code comes from the
  terminal itself without marker parsing.
- 2026-12-08: a directive in the reply, not a composer form
  (`bb.ui.requestInput`), so the terminal stays inline in the transcript.
- 2026-12-08: no reattach after a plugin reload; a running session is marked
  failed instead (simpler, rare case).
- 2026-12-08: a daily schedule deletes sessions finished (or proposed and
  never run) more than 14 days ago; running ones are kept.
- 2026-12-08: the Run gate is enforced only by the UI. bb's plugin RPC
  does not tell the app from the CLI or an agent, so an agent with its own
  shell can bypass it; documented in the README, forbidden in the tool
  instructions.
