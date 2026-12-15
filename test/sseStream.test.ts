import { describe, expect, it } from "vitest";
import { dispatchFrame, type SseEvent } from "../src/adapters/sseStream";

describe("dispatchFrame", () => {
  it("parses event + JSON data and skips comment lines", () => {
    const events: SseEvent[] = [];
    dispatchFrame(
      ': keepalive\nevent: session.text.delta\ndata: {"a":1}',
      (ev) => events.push(ev),
    );
    expect(events).toEqual([{ event: "session.text.delta", data: { a: 1 } }]);
  });

  it("joins multiple data lines and keeps raw text when not JSON", () => {
    const events: SseEvent[] = [];
    dispatchFrame("data: line1\ndata: line2", (ev) => events.push(ev));
    expect(events).toEqual([{ event: "message", data: "line1\nline2" }]);
  });

  it("ignores a frame with no data lines", () => {
    const events: SseEvent[] = [];
    dispatchFrame("event: ping", (ev) => events.push(ev));
    expect(events).toEqual([]);
  });
});
