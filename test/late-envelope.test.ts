import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { GroupAdapter } from "../src/adapters/adapter";
import { History } from "../src/history";
import { Hub } from "../src/hub";
import { RoundBudget } from "../src/rounds";
import type { GroupConfig, Member } from "../src/types";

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

let dir: string;
let hub: Hub;
let a: FakeAdapter;
let b: FakeAdapter;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "groupchat-late-env-"));
  a = new FakeAdapter("a");
  b = new FakeAdapter("b");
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

describe("迟到回复进信封（只标不删）", () => {
  it("迟到条目在下一封信封里单独成段，带轮次，不混进最近消息", () => {
    hub.humanSay("第一轮");
    hub.humanSay("第二轮");
    a.reply("[R1] 重要更正：上一轮的结论有误"); // 1 < 2 → 迟到
    hub.humanSay("第三轮"); // 下一封投递

    const last = b.envelopes.at(-1)!;
    expect(last).toContain("⚠ 迟到消息");
    expect(last).toContain("（第 1 轮）");
    expect(last).toContain("重要更正");

    // 最近消息区不含它：没被当成"这一轮的回答"
    const recentSection = last.split("⚠ 迟到消息")[0]!;
    expect(recentSection).not.toContain("重要更正");
  });

  it("没有迟到回复时不会出现该段", () => {
    hub.humanSay("第一轮");
    a.reply("[R1] 正常回答");
    hub.humanSay("第二轮");

    expect(b.envelopes.at(-1)).not.toContain("迟到消息");
  });
});
