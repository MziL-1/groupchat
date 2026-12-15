import { describe, expect, it } from "vitest";
import { ReplyBuffer } from "../src/adapters/replyBuffer";

describe("ReplyBuffer", () => {
  it("joins deltas and full parts, flushes once, and dedupes by message id", () => {
    const buffer = new ReplyBuffer();
    buffer.appendPart("s", "m1|0", "你");
    buffer.appendPart("s", "m1|0", "好");
    buffer.setPart("s", "m2|0", "完成");

    expect(buffer.flush("s")).toBe("你好完成");
    expect(buffer.flush("s")).toBeNull();
    expect(buffer.isDone("m1")).toBe(true);
    expect(buffer.isDone("m2")).toBe(true);
  });

  it("prefixes the active round unless the reply already echoes one", () => {
    const buffer = new ReplyBuffer();
    buffer.tagDelivery("inbox-1", 4);
    buffer.consume("inbox-1", "s");
    buffer.setPart("s", "m1|0", "@b 进展");
    expect(buffer.flush("s")).toBe("[R4] @b 进展");

    buffer.tagDelivery("inbox-2", 5);
    buffer.consume("inbox-2", "s");
    buffer.setPart("s", "m2|0", "@b [R5] 自带");
    expect(buffer.flush("s")).toBe("@b [R5] 自带");
  });

  it("keeps the active round across flushes until the execution ends", () => {
    const buffer = new ReplyBuffer();
    buffer.tagDelivery("i", 3);
    buffer.consume("i", "s");
    buffer.setPart("s", "m1|0", "一");
    expect(buffer.flush("s")).toBe("[R3] 一");

    buffer.setPart("s", "m2|0", "二");
    expect(buffer.flush("s")).toBe("[R3] 二");

    buffer.forgetExecution("s");
    buffer.setPart("s", "m3|0", "三");
    expect(buffer.flush("s")).toBe("三");
  });

  it("clearPending drops text but keeps inbox→round; clear resets everything", () => {
    const buffer = new ReplyBuffer();
    buffer.setPart("s", "m1|0", "x");
    buffer.tagDelivery("i", 2);
    buffer.clearPending("s");
    expect(buffer.flush("s")).toBeNull();

    buffer.consume("i", "s");
    buffer.setPart("s", "m2|0", "y");
    expect(buffer.flush("s")).toBe("[R2] y");

    buffer.clear();
    buffer.setPart("s", "m3|0", "z");
    expect(buffer.flush("s")).toBe("z"); // round mapping gone
  });
});
