# Inline Agent Terminal

A [bb](https://getbb.app) plugin that gives the agent a terminal inside the
thread, under your control. The agent proposes a command, the thread shows it
in a terminal card, you press **Run**, and the agent reads the output. Pending
commands also appear above the message composer, where you can run or decline
them with the agent's reasoning collapsed. The card is dark in bb's light theme
and light in bb's dark theme.

## Install

```sh
bb plugin install https://github.com/romandots/bb-plugin-inline-agent-terminal
```

## How it works

```mermaid
sequenceDiagram
  participant A as Agent
  participant P as Plugin (server)
  participant U as You (card in the thread)
  participant T as PTY in thread environment
  A->>P: terminal_propose(command)
  P-->>U: pending command above the composer
  P-->>A: session id + ::agent-terminal{id="…"}
  A->>U: reply with the directive line → card with the command
  A->>P: terminal_wait(sessionId)
  U->>P: Run (or Decline)
  P->>T: bb.sdk.terminals.create(start: command)
  T-->>P: output chunks, exit code
  P-->>U: live output
  P-->>A: status, exit code, output tail
```

- **Run / Decline** — nothing runs before you press Run. Decline tells the
  agent you refused.
- **Stop** — closes the running terminal; the agent sees "stopped by the user".
- **Open in panel** — shows the same session in bb's terminal panel, for
  commands that ask for input.
- The command runs through the user's shell, in the thread's environment and
  working directory, on the thread's machine. Multi-line scripts work.

## Agent tools

| Tool | Parameters | Result |
| --- | --- | --- |
| `terminal_propose` | `command` (≤ 8000 chars), `title?` (≤ 80) | Session id and the directive line to put in the reply |
| `terminal_wait` | `sessionId`, `timeoutSeconds` (1–1800, default 600), `maxOutputChars` (200–64000, default 16000) | Status, exit code, duration, plain-text output tail |

The output is plain text: ANSI escapes are stripped and `\r` redraws keep only
their final state. The card keeps the last 64 KB.

## Limits

- Sessions are tied to the thread that proposed them; another thread cannot
  see or run them.
- If the plugin reloads while a command runs, the session is marked failed and
  its output stops at that point.
- **Run is a UI gate, not a sandbox.** bb serves plugin RPC to the app, the
  `bb` CLI and agents alike, so an agent with its own unrestricted shell could
  call the `run` method directly. The tool instructions forbid it; do not rely
  on this plugin to confine an agent that already has shell access.
- The card warns when a command contains invisible or direction-changing
  characters, since the text you see may then differ from what runs.
- Sessions stay in plugin storage (up to 64 KB of output each) for 14 days
  after they finish or since an unanswered proposal; a daily schedule deletes
  older ones, and their cards then show the session as unavailable.

## Development

```sh
npm install
npm test          # vitest
npm run typecheck
bb plugin build
bb plugin install . --yes
```

See [SPEC.md](SPEC.md) for the design.

## License

MIT
