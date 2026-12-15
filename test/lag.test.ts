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
  private cb: ((memberName: string, text: string) => void) | null = null;

  constructor(readonly name: string) {}

  async start(): Promise<void> {}
  async stop(): Promise<void> {}
  async deliver(): Promise<void> {}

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
  dir = mkdtempSync(join(tmpdir(), "groupchat-lag-"));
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

/** The single `还在等` notice, if any. */
function lagNotice(): string | undefined {
  return hub.notice.map((n) => n.text).find((t) => t.includes("还在等"));
}

describe("掉队提醒（谁被点名了却一直没回）", () => {
  it("点名后开新一轮还没回 → 提示是谁、第几轮被点名、落后几轮", () => {
    hub.humanSay("@b 帮我看下这个"); // 第 1 轮：b 进等待表
    hub.humanSay("先说着别的"); // 第 2 轮：b 还没动静

    const msg = lagNotice();
    expect(msg).toBeDefined();
    expect(msg).toContain("b（第 1 轮被点名，已 1 轮未回）");
  });

  it("回答了就不再算掉队", () => {
    hub.humanSay("@b 你说");
    b.reply("收到，这就看");
    hub.humanSay("下一轮");

    expect(lagNotice()).toBeUndefined();
  });

  it("广播不会把人算成掉队（沉默是正常回答）", () => {
    hub.humanSay("大家好");
    hub.humanSay("再说一句");

    expect(lagNotice()).toBeUndefined();
  });

  it("agent 之间点名同样计入", () => {
    hub.humanSay("开工");
    a.reply("@b 你接一下");
    hub.humanSay("继续");

    const msg = lagNotice();
    expect(msg).toBeDefined();
    expect(msg).toContain("b（第 1 轮被点名");
  });

  it("一直不回则每轮都出现，滞后数字递增", () => {
    hub.humanSay("@b 第一条");
    hub.humanSay("第二");
    hub.humanSay("第三");

    const notices = hub.notice
      .map((n) => n.text)
      .filter((t) => t.includes("还在等"));
    expect(notices).toHaveLength(2); // 第 2、3 轮各一次
    expect(notices[1]).toContain("已 2 轮未回");
  });
});
