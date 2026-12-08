import { describe as group, expect, it } from "vitest";
import { describe } from "./server";
import type { Session } from "./lib/contract";

const base: Session = {
  id: "abcdefghijkl",
  threadId: "thr_1",
  title: "ls",
  command: "ls",
  status: "proposed",
  exitCode: null,
  error: null,
  terminalId: null,
  output: "",
  truncated: false,
  createdAt: 0,
  startedAt: null,
  finishedAt: null,
};

group("describe", () => {
  it("omits output while waiting for the user", () => {
    const text = describe(base);
    expect(text).toContain("waiting for the user to press Run");
    expect(text).not.toContain("Output");
  });
  it("reports exit code, duration and output", () => {
    const text = describe({ ...base, status: "exited", exitCode: 2, startedAt: 0, finishedAt: 1500, output: "boom\n" });
    expect(text).toContain("exited with code 2 after 1.5s");
    expect(text).toContain("Output:\nboom");
  });
  it("marks a trimmed tail", () => {
    const text = describe({ ...base, status: "exited", exitCode: 0, startedAt: 0, finishedAt: 1, output: "x".repeat(500) }, 200);
    expect(text).toContain("Output (last 200 characters):");
  });
});
