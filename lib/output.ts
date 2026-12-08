// Turns raw PTY bytes into plain text a person and an agent can read.

// CSI (`ESC [ … final`), OSC (`ESC ] … BEL|ST`), and the other two-byte escapes.
const ANSI =
  /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-Z\\-_]/g;

/**
 * Strips escape sequences and applies carriage returns the way a terminal
 * shows them: a progress bar redrawn with `\r` keeps only its last state.
 */
export function toPlainText(raw: string): string {
  return raw
    .replace(ANSI, "")
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => {
      const parts = line.split("\r").filter((part) => part !== "");
      return parts.length === 0 ? "" : parts[parts.length - 1];
    })
    .join("\n")
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "");
}

/** Keeps the last `max` characters, cut at a line start when one is close. */
export function tail(text: string, max: number): { text: string; truncated: boolean } {
  if (text.length <= max) return { text, truncated: false };
  const cut = text.slice(text.length - max);
  const newline = cut.indexOf("\n");
  const start = newline >= 0 && newline < 200 ? newline + 1 : 0;
  return { text: cut.slice(start), truncated: true };
}
