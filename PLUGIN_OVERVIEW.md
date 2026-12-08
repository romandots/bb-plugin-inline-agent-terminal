Let the agent work in your terminal while you stay in control: it proposes a
command right in the thread, you press **Run**, and it reads the output.

## What you get

- An inline terminal card in the agent's reply with the exact command it wants
  to run, and **Run** / **Decline** buttons.
- Live output in the card while the command runs, with **Stop** and a button
  that opens the same session in bb's terminal panel when you need to type
  into it.
- The exit code and the output tail go back to the agent when the command
  finishes.

## How it works

Nothing runs until you press Run. The command then runs in a terminal in the
thread's own environment and working directory, on whatever machine the thread
lives on. Commands, statuses and the last 64 KB of output are kept in the
plugin's storage for 14 days, so the card survives a reload.

## For agents

Two tools: `terminal_propose` creates the card and returns a directive line to
put in the reply; `terminal_wait` waits for the result.
