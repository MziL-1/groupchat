import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { GroupAdapter } from "../src/adapters/adapter";
import { History } from "../src/history";
import { Hub } from "../src/hub";
import { RoundBudget } from "../src/rounds";
import type { GroupConfig, Member } from "../src/types";

/** Records every deliver call; the test triggers onReply manually. */
class FakeAdapter implements GroupAdapter {
  readonly deliveries: Array<{
    member: Member;
    envelope: string;
    mode: "queue" | "steer";
  }> = [];
  started = false;
  stopped = false;
  private cb: ((memberName: string, text: string) => void) | null = null;

  async start(): Promise<void> {
    this.started = true;
  }

  async stop(): Promise<void> {
    this.stopped = true;
  }

  async deliver(
    member: Member,
    envelope: string,
    mode: "queue" | "steer",
  ): Promise<void> {
    this.deliveries.push({ member, envelope, mode });
  }

  onReply(cb: (memberName: string, text: string) => void): void {
    this.cb = cb;
  }

  /** Simulate this member answering into the hub. */
  reply(memberName: string, text: string): void {
    if (!this.cb) throw new Error("hub never registered an onReply callback");
    this.cb(memberName, text);
  }
}

const A: Member = { name: "a", type: "opencode" };
const B: Member = { name: "b", type: "opencode" };
const YOU: Member = { name: "you", type: "human" };
const CODEX: Member = { name: "codex", type: "codex" };

function cfg(members: Member[], maxTurns = 5): GroupConfig {
  return {
    maxTurns,
    contextHistoryCount: 10,
    members,
    opencode: { baseUrl: "http://127.0.0.1:4096" },
    commands: { codex: "codex", dsh: "dsh", dshArgs: [] },
  };
}

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "groupchat-hub-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function makeHub(
  config: GroupConfig,
  opts?: {
    factory?: (member: Member) => GroupAdapter | null;
    withoutAdapters?: string[];
  },
): { hub: Hub; fakes: Map<string, FakeAdapter>; history: History } {
  const history = new History(join(dir, "history.jsonl"));
  const budget = new RoundBudget(config.maxTurns);
  const fakes = new Map<string, FakeAdapter>();
  const adapters: Record<string, GroupAdapter> = {};
  for (const member of config.members) {
    if (member.type === "human") continue;
    if (opts?.withoutAdapters?.includes(member.name)) continue;
    const fake = new FakeAdapter();
    fakes.set(member.name, fake);
    adapters[member.name] = fake;
  }
  const hub = new Hub(config, adapters, history, budget, opts?.factory);
  return { hub, fakes, history };
}

describe("Hub.humanSay", () => {
  it('@all 开工 delivers once to each agent and appends one human message (sender excluded)', () => {
    const { hub, fakes, history } = makeHub(cfg([A, B, YOU]));

    hub.humanSay("@all 开工");

    expect(fakes.get("a")!.deliveries).toHaveLength(1);
    expect(fakes.get("b")!.deliveries).toHaveLength(1);
    expect(fakes.get("a")!.deliveries[0]!.mode).toBe("queue");

    const messages = history.all();
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      from: "you",
      to: ["a", "b"], // @all expands to the roster minus the sender
      text: "@all 开工",
      kind: "human",
    });
    expect(fakes.get("a")!.started).toBe(true); // hub owns adapter lifecycle
    expect(fakes.get("b")!.started).toBe(true);
  });

  it("humanSay without @ broadcasts to the whole roster by default", () => {
    const { hub, fakes, history } = makeHub(cfg([A, B, YOU]));

    hub.humanSay("不带@");

    expect(fakes.get("a")!.deliveries).toHaveLength(1);
    expect(fakes.get("b")!.deliveries).toHaveLength(1);
    // the human roster member is the sender and has no adapter — no warning for it
    expect(history.all()[0]!.to).toEqual(["a", "b"]);
    expect(hub.notice.filter((n) => n.level === "warn")).toEqual([]);
  });

  it("a human message addressing only the sender itself delivers to nobody", () => {
    const { hub, fakes, history } = makeHub(cfg([A, B, YOU]));

    hub.humanSay("@you 提醒自己");

    expect(fakes.get("a")!.deliveries).toHaveLength(0);
    expect(fakes.get("b")!.deliveries).toHaveLength(0);
    expect(history.all()).toHaveLength(1);
  });
});

describe("Hub.agentReply", () => {
  it("routes only to the mentioned member; no @ means history-only, no delivery, no charge", () => {
    const { hub, fakes, history } = makeHub(cfg([A, B]));
    hub.humanSay("开工"); // broadcast opens the round
    expect(hub.budget.state().used).toBe(0); // human speech never charges
    fakes.get("a")!.deliveries.length = 0;
    fakes.get("b")!.deliveries.length = 0;

    fakes.get("a")!.reply("a", "@b 你先");

    expect(fakes.get("b")!.deliveries).toHaveLength(1);
    expect(fakes.get("a")!.deliveries).toHaveLength(0);
    expect(fakes.get("b")!.deliveries[0]!.envelope).toContain(
      "[GroupChat] from=a to=b",
    );
    // history append happens before delivery, so the envelope carries the message
    expect(fakes.get("b")!.deliveries[0]!.envelope).toContain("a: @b 你先");

    fakes.get("a")!.reply("a", "我觉得不行");

    expect(fakes.get("b")!.deliveries).toHaveLength(1); // 0 new deliveries
    expect(hub.budget.state().used).toBe(1); // unaddressed reply charges nothing

    const messages = history.all();
    expect(messages).toHaveLength(3);
    expect(messages[1]).toMatchObject({
      from: "a",
      to: ["b"],
      text: "@b 你先",
      kind: "agent",
    });
    expect(messages[2]).toMatchObject({
      from: "a",
      to: [],
      text: "我觉得不行",
      kind: "agent",
    });
  });

  it("refuses the 6th addressed delivery with the ⏸ notice; a new humanSay restores the round", () => {
    const { hub, fakes } = makeHub(cfg([A, B], 5));
    hub.humanSay("开工");
    fakes.get("b")!.deliveries.length = 0;

    for (let i = 0; i < 5; i++) fakes.get("a")!.reply("a", `@b 第${i}轮`);
    expect(fakes.get("b")!.deliveries).toHaveLength(5);

    fakes.get("a")!.reply("a", "@b 第6轮");

    expect(fakes.get("b")!.deliveries).toHaveLength(5); // 6th refused
    expect(hub.notice.map((n) => n.text)).toContain(
      "⏸ 轮次用完，等你发言",
    );
    expect(hub.budget.state()).toEqual({ active: false, used: 5, max: 5 });

    fakes.get("b")!.deliveries.length = 0;
    hub.humanSay("继续"); // re-opens the round (and broadcasts again)
    expect(fakes.get("b")!.deliveries).toHaveLength(1);
    fakes.get("a")!.reply("a", "@b 又来了");

    expect(fakes.get("b")!.deliveries).toHaveLength(2); // delivery resumed
    expect(hub.budget.state()).toEqual({ active: true, used: 1, max: 5 });
  });
});

describe("Hub steer", () => {
  it("delivers only to mentioned members with mode steer, without opening or charging the round", () => {
    const { hub, fakes, history } = makeHub(cfg([A, B], 5));
    hub.humanSay("开工");

    // exhaust the live round first: a real openRound() would reset it
    for (let i = 0; i < 5; i++) fakes.get("a")!.reply("a", `@b 第${i}轮`);
    expect(hub.budget.state()).toEqual({ active: false, used: 5, max: 5 });
    fakes.get("a")!.deliveries.length = 0;
    fakes.get("b")!.deliveries.length = 0;

    hub.steer("@b 紧急改向");

    expect(fakes.get("b")!.deliveries).toHaveLength(1);
    expect(fakes.get("b")!.deliveries[0]!.mode).toBe("steer");
    expect(fakes.get("a")!.deliveries).toHaveLength(0);
    // steer neither re-opened (used would reset to 0) nor charged (used would be 6)
    expect(hub.budget.state()).toEqual({ active: false, used: 5, max: 5 });
    expect(history.all().at(-1)).toMatchObject({
      from: "you",
      to: ["b"],
      text: "@b 紧急改向",
      kind: "human",
    });
  });

  it("an unaddressed steer delivers nothing and pushes a warn notice", () => {
    const { hub, fakes } = makeHub(cfg([A, B]));
    hub.humanSay("开工");
    fakes.get("a")!.deliveries.length = 0;
    fakes.get("b")!.deliveries.length = 0;

    hub.steer("快看这个");

    expect(fakes.get("a")!.deliveries).toHaveLength(0);
    expect(fakes.get("b")!.deliveries).toHaveLength(0);
    expect(
      hub.notice.some((n) => n.level === "warn" && n.text.includes("steer")),
    ).toBe(true);
  });
});

describe("Hub reload", () => {
  it("swaps cfg, stops removed members, starts added members via the factory, and routes to them", () => {
    const fakeC = new FakeAdapter();
    const { hub, fakes } = makeHub(cfg([A, B]), {
      factory: (member) => (member.name === "c" ? fakeC : null),
    });

    hub.reload(cfg([A, { name: "c", type: "opencode" }]));

    expect(hub.cfg.members.map((m) => m.name)).toEqual(["a", "c"]);
    expect(fakes.get("b")!.stopped).toBe(true);
    expect(fakes.get("a")!.stopped).toBe(false);
    expect(fakeC.started).toBe(true);

    hub.humanSay("@c 收到吗");
    expect(fakeC.deliveries).toHaveLength(1);
    expect(fakeC.deliveries[0]!.envelope).toContain("to=c");
    expect(fakes.get("a")!.deliveries).toHaveLength(0);

    fakeC.reply("c", "@a 我在"); // factory-built adapter is wired into the loop
    expect(fakes.get("a")!.deliveries).toHaveLength(1);
  });

  it("downgrades an added member when the factory has no adapter — warn notice, never throw", () => {
    const { hub } = makeHub(cfg([A]), { factory: () => null });

    expect(() => hub.reload(cfg([A, CODEX]))).not.toThrow();

    expect(
      hub.notice.some((n) => n.level === "warn" && n.text.includes("codex")),
    ).toBe(true);
  });
});

describe("Hub codex downgrade (no adapter in the map)", () => {
  it("warns at construction instead of throwing, and routing to it still does not throw", () => {
    const { hub, fakes } = makeHub(cfg([A, CODEX]), {
      withoutAdapters: ["codex"],
    });

    expect(
      hub.notice.some((n) => n.level === "warn" && n.text.includes("codex")),
    ).toBe(true);

    expect(() => hub.humanSay("@codex 看下这个")).not.toThrow();
    expect(fakes.get("a")!.deliveries).toHaveLength(0);
  });
});
