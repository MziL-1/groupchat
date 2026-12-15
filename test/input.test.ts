import { cleanup, render } from "ink-testing-library";
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PanelInput } from "../src/panel/input";

// ink only emits stylecodes when colour is enabled (test env defaults to
// no TTY → no ANSI); force it so the inverse-video caret is assertable.
vi.hoisted(() => {
  process.env.FORCE_COLOR = "1";
});

const ESC = String.fromCharCode(27);

afterEach(() => cleanup());

/** Strip ANSI so assertions talk about visible characters, not codes. */
const strip= (s: string) => s.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "");

interface Panel {
  stdin: { write(data: string): unknown };
lastFrame: () => string | undefined;
}

const settle = (ms = 40) =>
  new Promise((resolve) => setTimeout(resolve, ms));

async function open(): Promise<Panel> {
  const panel = render(createElement(PanelInput, { onSubmit: () => {} })) as
    unknown as Panel;
  await settle();
  return panel;
}

describe("PanelInput cursor", () => {
  it("rendersan inverse block right after the prompt", async () => {
    const panel = await open();
const frame = panel.lastFrame() ?? "";

    // inverse video (SGR 7) on the space that stands in for the caret
    expect(frame).toContain(ESC + "[7m");
    expect(strip(frame).trimEnd()).toBe(">");
  });

  it("keeps the caret at the end of the typed text", async () => {
    const panel = await open();
    panel.stdin.write("hel");
    await settle();

    const frame = panel.lastFrame() ?? "";
// the block sits immediately after the text, not before it
    expect(frame).toContain("hel" + ESC + "[7m");
  });

  it("blinks on a steady cadence while raw mode is live", async () => {
    const panel = await open();
    const lit = () => (panel.lastFrame() ?? "").includes(ESC + "[7m");

    expect(lit()).toBe(true); // lit on first paint
    await settle(700);
    expect(lit()).toBe(false); // one period later it is in the dark phase
    await settle(600);
    expect(lit()).toBe(true); // and back again
  });
});
