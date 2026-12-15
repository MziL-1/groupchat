import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GroupAdapter } from "../src/adapters/adapter";
import { History } from "../src/history";
import { Hub } from "../src/hub";
import { RoundBudget } from "../src/rounds";
import type {GroupConfig, Member } from "../src/types";

const A: Member = { name: "a", type: "opencode" };
const B: Member = { name: "b", type: "opencode" };
const YOU: Member = { name: "you", type: "human" };

const cfg: GroupConfig = {
maxTurns: 10,
  contextHistoryCount: 10,
  members: [A, B, YOU],
  opencode: { baseUrl: "http://127.0.0.1:4096" },
  commands: { codex: "codex", dsh: "dsh", dshArgs: [] },
};

/** Records deliveries; `reply()` feeds the hub like an adapter would. */
class FakeAdapter implements GroupAdapter {
  readonly envelopes: string[] = [];
  private cb: ((memberName: string, text: string) => void) | null = null;

  constructor(readonly name: string) {}

  async start(): Promise<void> {}
  async stop(): Promise<void> {}

  async deliver(_member: Member, envelope: string): Promise<void> {
    this.envelopes.push(envelope);
  }

  onReply(cb: (memberName: string, text: string) => void): void {
    this.cb = cb;
  }

  reply(text: string): void {
    if (!this.cb) throw new Error("hub never registered onReply");
    this.cb(this.name, text);
  }
}

/** Fails its first `failTimes` deliveries, then behaves normally. */
class FlakyAdapter extends FakeAdapter {
  failTimes = 0;
  attempts = 0;

  override async deliver(member: Member, envelope: string): Promise<void> {
    this.attempts++;
    if (this.failTimes > 0) {
      this.failTimes--;
      throw new Error("HTTP 500");
    }
    return super.deliver(member, envelope);
  }
}

let dir: string;
let hub: Hub;
let a: FakeAdapter;
let b: FlakyAdapter;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "groupchat-receipt-"));
  a = new FakeAdapter("a");
  b = new FlakyAdapter("b");
  hub = new Hub(
    cfg,
    { a, b },
    new History(join(dir, "history.jsonl")),
    new RoundBudget(cfg.maxTurns),
  );
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/**
 * Let every pending `adapter.deliver(...)` chain settle.
 *
 * The hubadvances its per-member cursor in a `.then`, so asserting
 * right after an envelope arrives can race it — one macrotask is enough
 * for the microtask queue to drain.
 */
async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe("D3 — delivery failures tell their author", () => {
  it("a failed delivery is reportedback to the sender, once per round", async () => {
    b.failTimes = 99;
    hub.humanSay("@b 第一轮的活"); // human sender: nothing to inject into
    a.reply("@b a的第一条"); // a → b fails
    await flush();

    const receipts = a.envelopes.filter((e) => e.includes("没有投递给 b"));
    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toContain("HTTP 500"); // the reason, not a blank
  });

  it("does not repeat itself inside one round, but reports again in the next", async () => {
    b.failTimes = 99;
    hub.humanSay("@b 开工");
    a.reply("@b 一次");
    await flush();
    a.reply("@b 两次");
    await flush();
    expect(a.envelopes.filter((e) => e.includes("没有投递给 b"))).toHaveLength(1);

    hub.humanSay("下一轮"); // new round resets the once-per-round guard
a.reply("@b 三次");
    await flush();
    expect(a.envelopes.filter((e) => e.includes("没有投递给 b"))).toHaveLength(2);
  });

  it("a human sender gets no receipt (there is no session to inject into)", async () => {
    b.failTimes = 99;
    hub.humanSay("@b 只有面板会知道");

    await flush();
    expect(a.envelopes).toHaveLength(0); // no adapter for `you`
    expect(hub.notice.some((n) => n.text.includes("投递给 b 失败"))).toBe(true);
  });
});

describe("D3 — a failed delivery must not lose the messages", () => {
  it("does not advance the per-member cursor on failure", async () => {
    b.failTimes = 1;
    hub.humanSay("@b 第一条没送到");
    await flush();

    hub.humanSay("@b 第二条送到了");
    await vi.waitFor(() => expect(b.envelopes).toHaveLength(1));
    await flush();

    // The cursor must not have moved past the message that never arrived:
    // the next envelope still carries it, so the member can catch up.
    expect(b.envelopes[0]).toContain("第一条没送到");
    expect(b.envelopes[0]).toContain("第二条送到了");
  });

  it("advances the cursor once a delivery succeeds", async () => {
    hub.humanSay("@b 第一条");
    await vi.waitFor(() => expect(b.envelopes).toHaveLength(1));
    await flush();
    hub.humanSay("@b 第二条");
    await vi.waitFor(() => expect(b.envelopes).toHaveLength(2));
    await flush();

    // Incremental from here: the old line is no longer replayed.
    expect(b.envelopes[1]).not.toContain("第一条");
    expect(b.envelopes[1]).toContain("第二条");
  });
});

describe("D3 — a late reply tells its author why nobody reacted", () => {
  it("receipts the author instead of silently dropping the reply", () => {
    hub.humanSay("第一轮");
    hub.humanSay("第二轮");

    a.reply("[R1] 我还在答上一轮的话题");

    const receipt = a.envelopes.find((e) => e.includes("被判迟到"));
    expect(receipt).toBeDefined();
    expect(receipt).toContain("[R2]"); // theround to re-send with
    expect(hub.notice.some((n) => n.text.includes("判定迟到"))).toBe(true);
  });

  it("a timely reply gets no such receipt", () => {
    hub.humanSay("第一轮");

    a.reply("[R1] 正常回答");

    expect(a.envelopes.some((e) => e.includes("被判迟到"))).toBe(false);
  });
});
