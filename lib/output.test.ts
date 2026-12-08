import { describe, expect, it } from "vitest";
import { tail, toPlainText } from "./output";

describe("toPlainText", () => {
  it("strips colors and OSC titles", () => {
    expect(toPlainText("\u001b]0;title\u0007\u001b[1;32mok\u001b[0m\r\n")).toBe("ok\n");
  });
  it("keeps the last redraw of a carriage-return line", () => {
    expect(toPlainText("10%\r50%\r100%\r\ndone")).toBe("100%\ndone");
  });
  it("keeps a line that ends with a carriage return", () => {
    expect(toPlainText("abc\r")).toBe("abc");
  });
});

describe("tail", () => {
  it("returns short text untouched", () => {
    expect(tail("abc", 10)).toEqual({ text: "abc", truncated: false });
  });
  it("cuts at a line start", () => {
    expect(tail("first line\nsecond\nthird", 10)).toEqual({ text: "third", truncated: true });
  });
});
