import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GroupAdapter, MemberStatus as AdapterStatus } from "../src/adapters/adapter";
import { History } from "../src/history";
import { Hub } from "../src/hub";
import { Memory } from "../src/memory";
import { RoundBudget } from "../src/rounds";
import type { GroupConfig, Member, ModelRef } from "../src/types";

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

  /** 这个假适配器代表的成员名——`interject` 用它冒充"哪个窗口"。 */
  constructor(readonly name: string = "?") {}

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

  /** hub 可选注册的人类窗口回调；测试用 interject 触发。 */
  private humanCb: ((memberName: string, text: string) => void) | null = null;

  onHuman(cb: (memberName: string, text: string) => void): void {
    this.humanCb = cb;
  }

  /** hub 可选注册的问题已解决回调；测试用 resolveQuestion 触发。 */
  private questionCb: ((memberName: string) => void) | null = null;

  onQuestionResolved(cb: (memberName: string) => void): void {
    this.questionCb = cb;
  }

  /** Simulate the member's question form ending in its own window. */
  resolveQuestion(): void {
    if (!this.questionCb) throw new Error("hub never registered an onQuestionResolved callback");
    this.questionCb(this.name);
  }

  /** hub 可选注册的撤回回调；测试用 revert 触发。 */
  private revertCb: ((memberName: string) => void) | null = null;

  onRevert(cb: (memberName: string) => void): void {
    this.revertCb = cb;
  }

  /** Simulate the member's OpenCode session reverting a message. */
  revert(): void {
    if (!this.revertCb) throw new Error("hub never registered an onRevert callback");
    this.revertCb(this.name);
  }

  /** Simulate a human typing directly into this member's own window. */
  interject(text: string): void {
    if (!this.humanCb) throw new Error("hub never registered an onHuman callback");
    this.humanCb(this.name, text);
  }

  /** Simulate this member answering into the hub. */
  reply(memberName: string, text: string): void {
    if (!this.cb) throw new Error("hub never registered an onReply callback");
    this.cb(memberName, text);
  }
}

/** 具备运行时切模能力的假适配器：记录每次 setModel 调用。 */
class ModelCapableAdapter extends FakeAdapter {
  readonly modelCalls: Array<{ member: Member; model: ModelRef | null }> = [];

  setModel(member: Member, model: ModelRef | null): void {
    this.modelCalls.push({ member, model });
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
    memory?: Memory;
  },
): { hub: Hub; fakes: Map<string, FakeAdapter>; history: History } {
  const history = new History(join(dir, "history.jsonl"));
  const budget = new RoundBudget(config.maxTurns);
  const fakes = new Map<string, FakeAdapter>();
  const adapters: Record<string, GroupAdapter> = {};
  for (const member of config.members) {
    if (member.type === "human") continue;
    if (opts?.withoutAdapters?.includes(member.name)) continue;
    const fake = new FakeAdapter(member.name);
    fakes.set(member.name, fake);
    adapters[member.name] = fake;
  }
  const hub = new Hub(config, adapters, history, budget, opts?.factory, opts?.memory);
  return { hub, fakes, history };
}

describe("Hub.humanSay", () => {
  it('@all 开工 delivers once to each agent and appends one human message (sender excluded)', () => {
    const { hub, fakes, history } = makeHub(cfg([A, B, YOU]));

    hub.humanSay("@all 开工");

    expect(fakes.get("a")!.deliveries).toHaveLength(1);
    expect(fakes.get("b")!.deliveries).toHaveLength(1);
    expect(fakes.get("a")!.deliveries[0]!.mode).toBe("steer");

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

  it("crosses maxTurns with a one-time advisory notice instead of refusing; a new humanSay resets the count", () => {
    const { hub, fakes } = makeHub(cfg([A, B], 5));
    hub.humanSay("开工");
    fakes.get("b")!.deliveries.length = 0;

    for (let i = 0; i < 5; i++) fakes.get("a")!.reply("a", `@b 第${i}轮`);
    expect(fakes.get("b")!.deliveries).toHaveLength(5);

    fakes.get("a")!.reply("a", "@b 第6轮");

    expect(fakes.get("b")!.deliveries).toHaveLength(6); // no longer refused
    expect(
      hub.notice.filter((n) => n.text.includes("超过参考上限")),
    ).toHaveLength(1); // advised once per round
    expect(hub.notice.some((n) => n.text.includes("轮次用完"))).toBe(false);
    expect(hub.budget.state()).toEqual({ active: true, used: 6, max: 5 });

    fakes.get("a")!.reply("a", "@b 第7轮");
    expect(
      hub.notice.filter((n) => n.text.includes("超过参考上限")),
    ).toHaveLength(1); // not repeated

    fakes.get("b")!.deliveries.length = 0;
    hub.humanSay("继续"); // resets the round count
    expect(fakes.get("b")!.deliveries).toHaveLength(1);
    expect(hub.budget.state()).toEqual({ active: true, used: 0, max: 5 });
    fakes.get("a")!.reply("a", "@b 又来了");

    expect(fakes.get("b")!.deliveries).toHaveLength(2);
    expect(hub.budget.state()).toEqual({ active: true, used: 1, max: 5 });
  });
});

describe("Hub steer", () => {
  it("delivers only to mentioned members with mode steer, without opening or charging the round", () => {
    const { hub, fakes, history } = makeHub(cfg([A, B], 5));
    hub.humanSay("开工");

    // exhaust the live round first: a real openRound() would reset it
    for (let i = 0; i < 5; i++) fakes.get("a")!.reply("a", `@b 第${i}轮`);
    expect(hub.budget.state()).toEqual({ active: true, used: 5, max: 5 });
    fakes.get("a")!.deliveries.length = 0;
    fakes.get("b")!.deliveries.length = 0;

    hub.steer("@b 紧急改向");

    expect(fakes.get("b")!.deliveries).toHaveLength(1);
    expect(fakes.get("b")!.deliveries[0]!.mode).toBe("steer");
    expect(fakes.get("a")!.deliveries).toHaveLength(0);
    // steer neither re-opened (used would reset to 0) nor charged (used would be 6)
    expect(hub.budget.state()).toEqual({ active: true, used: 5, max: 5 });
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

describe("Hub human window interjection (onHuman)", () => {
  it("成员窗口里人类直发的消息计为 you 的群发言：开轮、入历史、按 @ 路由", () => {
    const { hub, fakes, history } = makeHub(cfg([A, B, YOU]));
    fakes.get("a")!.deliveries.length = 0;
    fakes.get("b")!.deliveries.length = 0;

    fakes.get("a")!.interject("@b 我在窗口里插一句");

    // 面板显示为 you 的群发言
    expect(history.all()[0]).toMatchObject({
      from: "you",
      to: ["b"],
      text: "@b 我在窗口里插一句",
      kind: "human",
    });
    // 定向寻址：只有被 @ 的成员收到；发言开了新一轮（人工不计费）
    expect(fakes.get("b")!.deliveries).toHaveLength(1);
    expect(fakes.get("a")!.deliveries).toHaveLength(0);
    expect(hub.budget.state()).toEqual({ active: true, used: 0, max: 5 });

    // 无 @ 的窗口直发 = 对来源成员的单聊：入群历史但谁也不投
    fakes.get("a")!.deliveries.length = 0;
    fakes.get("b")!.deliveries.length = 0;
    fakes.get("a")!.interject("再插一句");
    expect(history.all().at(-1)).toMatchObject({
      from: "you",
      to: ["a"], // 记为"对 a 说的"
      text: "再插一句",
      kind: "human",
    });
    // a 的窗口里已有原文，回投只会让它看到两遍；b 与这条单聊无关
    expect(fakes.get("a")!.deliveries).toHaveLength(0);
    expect(fakes.get("b")!.deliveries).toHaveLength(0);
    // 仍然开轮：a 之后 @b 接话照常计费
    expect(hub.budget.state()).toEqual({ active: true, used: 0, max: 5 });
  });

  it("窗口里显式 @（含 @all）保持正常寻址：被点名的成员照收，来源窗口也在内", () => {
    const { hub, fakes, history } = makeHub(cfg([A, B, YOU]));

    fakes.get("a")!.interject("@all 有件事说一下");

    expect(history.all()[0]).toMatchObject({ from: "you", to: ["a", "b"] });
    expect(fakes.get("a")!.deliveries).toHaveLength(1); // 显式点名 → 照常投
    expect(fakes.get("b")!.deliveries).toHaveLength(1);
    expect(hub.budget.state().active).toBe(true);
  });

  it("面板路径（无来源窗口）无@ 仍然广播全体", () => {
    const { hub, fakes, history } = makeHub(cfg([A, B, YOU]));

    hub.humanSay("面板里的广播");

    expect(history.all()[0]!.to).toEqual(["a", "b"]);
    expect(fakes.get("a")!.deliveries).toHaveLength(1);
    expect(fakes.get("b")!.deliveries).toHaveLength(1);
  });
});

describe("Hub reload", () => {
  it("swaps cfg, stops removed members, starts added members via the factory, and routes to them", () => {
    const fakeC = new FakeAdapter("c");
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

  it("carries sessionId over for retained members — /reload keeps the run's sessions", () => {
    const a: Member = { name: "a", type: "opencode", sessionId: "s-a" };
    const { hub } = makeHub(cfg([a, YOU]));
    hub.humanSay("@a 开工"); // 会话在用
    expect(hub.cfg.members.find((m) => m.name === "a")!.sessionId).toBe("s-a");

    // loadConfig 产出的是全新成员对象（无 sessionId）——按名保留旧 id
    hub.reload(cfg([{ name: "a", type: "opencode" }, YOU]));

    expect(hub.cfg.members.find((m) => m.name === "a")!.sessionId).toBe("s-a");
  });

  it("maxTurns 改动 + /reload → 预算按新上限重建（启动时的清零语义）", () => {
    const { hub, fakes } = makeHub(cfg([A, B], 5));
    hub.humanSay("@all 开工");
    fakes.get("a")!.reply("a", "@b 第一笔");
    expect(hub.budget.state()).toEqual({ active: true, used: 1, max: 5 });

    hub.reload(cfg([A, B], 8));

    expect(hub.budget.state()).toEqual({ active: false, used: 0, max: 8 });
    // maxTurns 未变 → 不重建：在途轮次的已用计数保留
    hub.humanSay("@all 继续");
    fakes.get("a")!.reply("a", "@b 第二笔");
    expect(hub.budget.state().used).toBe(1);
    hub.reload(cfg([A, B], 8));
    expect(hub.budget.state()).toEqual({ active: true, used: 1, max: 8 });
  });

  it("保留成员改了 type → 停掉旧适配器、换上工厂新建的那个", () => {
    const codexFake = new FakeAdapter("codex");
    const { hub, fakes } = makeHub(cfg([{ name: "x", type: "opencode" }]), {
      factory: (member) => (member.type === "codex" ? codexFake : null),
    });
    const old = fakes.get("x")!;

    hub.reload(cfg([{ name: "x", type: "codex" }]));

    expect(old.stopped).toBe(true);
    expect(codexFake.started).toBe(true);
    hub.humanSay("@x 你在吗");
    expect(codexFake.deliveries).toHaveLength(1);
    expect(old.deliveries).toHaveLength(0);
  });
});

describe("Hub stopAll (面板 EOF 收尾)", () => {
  it("stops every attached adapter so lingering handles release the event loop", async () => {
    const { hub, fakes } = makeHub(cfg([A, B, YOU]));

    await hub.stopAll();

    expect(fakes.get("a")!.stopped).toBe(true);
    expect(fakes.get("b")!.stopped).toBe(true);
  });

  it("one adapter's failing stop downgrades to a warn notice, never a throw", async () => {
    const { hub, fakes } = makeHub(cfg([A, B]));
    vi.spyOn(fakes.get("a")!, "stop").mockRejectedValue(new Error("boom"));

    await expect(hub.stopAll()).resolves.toBeUndefined();

    expect(fakes.get("b")!.stopped).toBe(true); // 其余照常停止
    expect(
      hub.notice.some((n) => n.level === "warn" && n.text.includes("boom")),
    ).toBe(true);
  });

  it("is idempotent: EOF then unmount (or vice versa) stops each adapter once", async () => {
    const { hub, fakes } = makeHub(cfg([A, B]));
    const spy = vi.spyOn(fakes.get("a")!, "stop");

    await hub.stopAll();
    await hub.stopAll();

    expect(spy).toHaveBeenCalledTimes(1);
    expect(fakes.get("b")!.stopped).toBe(true);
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

describe("Hub 模型映射（modelOf / setModel）", () => {
  const DEFAULT_MODEL: ModelRef = {
    providerID: "deepseek",
    modelID: "deepseek-flash",
  };

  /** cfg() 基础上补 opencode.model 配置默认。 */
  function cfgWithModel(members: Member[]): GroupConfig {
    const base = cfg(members);
    return { ...base, opencode: { ...base.opencode, model: DEFAULT_MODEL } };
  }

  it("模型映射：构造时带回 opencode 配置默认，未配置成员为 null", () => {
    const { hub } = makeHub(cfgWithModel([A, YOU, CODEX]));

    expect(hub.modelOf("a")).toEqual({
      providerID: "deepseek",
      modelID: "deepseek-flash",
    });
    expect(hub.modelOf("you")).toBeNull();
    expect(hub.modelOf("codex")).toBeNull();
    expect(hub.modelOf("nobody")).toBeNull();
  });

  it("setModel 分派到适配器并更新映射", () => {
    const capable = new ModelCapableAdapter("a");
    const config = cfg([A]);
    const hub = new Hub(
      config,
      { a: capable },
      new History(join(dir, "history.jsonl")),
      new RoundBudget(config.maxTurns),
    );

    expect(hub.setModel("a", { providerID: "p2", modelID: "m2" })).toBe(true);

    const lastCall = capable.modelCalls.at(-1);
    expect(lastCall!.member).toBe(A); // 名册对象本身
    expect(lastCall!.model).toEqual({ providerID: "p2", modelID: "m2" });
    expect(hub.modelOf("a")).toEqual({ providerID: "p2", modelID: "m2" });
  });

  it("setModel 对无能力适配器与人类成员返回 false 且映射不变", () => {
    const { hub } = makeHub(cfg([A, YOU])); // 普通 FakeAdapter：无 setModel 方法

    expect(hub.setModel("a", { providerID: "p2", modelID: "m2" })).toBe(false);
    expect(hub.setModel("you", { providerID: "p2", modelID: "m2" })).toBe(false);
    expect(hub.setModel("nobody", { providerID: "p2", modelID: "m2" })).toBe(
      false,
    );
    expect(hub.modelOf("a")).toBeNull();
    expect(hub.modelOf("you")).toBeNull();
  });

  it("reload 把映射与适配器一起回配置默认", () => {
    const DSH: Member = { name: "dsh", type: "dsh" };
    const aCapable = new ModelCapableAdapter();
    const dshCapable = new ModelCapableAdapter();
    const config = cfgWithModel([A, DSH]);
    const hub = new Hub(
      config,
      { a: aCapable, dsh: dshCapable },
      new History(join(dir, "history.jsonl")),
      new RoundBudget(config.maxTurns),
    );

    // 各自切到运行时值
    expect(hub.setModel("a", { providerID: "p2", modelID: "m2" })).toBe(true);
    expect(hub.setModel("dsh", { providerID: "p3", modelID: "m3" })).toBe(true);
    expect(hub.modelOf("a")).toEqual({ providerID: "p2", modelID: "m2" });
    expect(hub.modelOf("dsh")).toEqual({ providerID: "p3", modelID: "m3" });

    hub.reload(cfgWithModel([A, DSH])); // 同结构的新 cfg

    expect(hub.modelOf("a")).toEqual(DEFAULT_MODEL);
    expect(hub.modelOf("dsh")).toBeNull();
    expect(aCapable.modelCalls.at(-1)).toEqual({
      member: A,
      model: DEFAULT_MODEL,
    });
    expect(dshCapable.modelCalls.at(-1)).toEqual({ member: DSH, model: null });
  });
});

describe("Hub.answerQuestion", () => {
  class AnsweringAdapter extends FakeAdapter {
    readonly answers: Array<[string, string]> = [];
    ok = true;

    async answerQuestion(member: Member, answer: string): Promise<boolean> {
      this.answers.push([member.name, answer]);
      return this.ok;
    }
  }

  function setup() {
    const history = new History(join(dir, "history.jsonl"));
    const answering = new AnsweringAdapter("a");
    const hub = new Hub(
      cfg([A, B, YOU]),
      { a: answering, b: new FakeAdapter("b") },
      history,
      new RoundBudget(5),
    );
    return { hub, answering };
  }

  it("routes the group answer to the member's adapter", async () => {
    const { hub, answering } = setup();
    expect(await hub.answerQuestion("a", "蓝色")).toBe(true);
    expect(answering.answers).toEqual([["a", "蓝色"]]);
  });

  it("routes a plain next group message to the currently surfaced question", async () => {
    const { hub, answering } = setup();
    hub.agentReply("a", "❓ 提问——请在群里回复 /answer @a <你的答案>：\n\n选一个");
    hub.humanSay("蓝色");
    await new Promise((resolve) => setImmediate(resolve));
    expect(answering.answers).toEqual([["a", "蓝色"]]);
    expect(hub.history.all().at(-1)).toMatchObject({ from: "you", text: "蓝色", to: ["a"] });
    expect(hub.pendingQuestion).toBeNull();
  });

  it("keeps the question pending when OpenCode rejects the submitted answer", async () => {
    const { hub, answering } = setup();
    answering.ok = false;
    hub.agentReply("a", "❓ 提问：选一个");
    hub.humanSay("蓝色");
    await new Promise((resolve) => setImmediate(resolve));
    expect(hub.pendingQuestion).toBe("a");
    expect(hub.notice.some((notice) => notice.text.includes("问题回答失败"))).toBe(true);
  });

  it("warns instead of throwing when no question is pending", async () => {
    const { hub, answering } = setup();
    answering.ok = false;
    expect(await hub.answerQuestion("a", "蓝色")).toBe(false);
    expect(hub.notice.some((n) => n.text.includes("没有待答提问"))).toBe(true);
  });

  it("warns for a member whose adapter has no answer capability", async () => {
    const { hub } = setup();
    expect(await hub.answerQuestion("b", "蓝色")).toBe(false);
    expect(hub.notice.some((n) => n.text.includes("不支持群里回答"))).toBe(true);
  });

  it("clears pendingQuestion when the form ends in the member's own window", () => {
    const { hub, answering } = setup();
    hub.agentReply("a", "❓ 提问：选一个");
    expect(hub.pendingQuestion).toBe("a");
    answering.resolveQuestion();
    expect(hub.pendingQuestion).toBeNull();
    expect(hub.notice.some((n) => n.text.includes("问题已解决"))).toBe(true);
  });

  it("delivers the message as normal speech when the pending question is already gone", async () => {
    const history = new History(join(dir, "history.jsonl"));
    const answering = new AnsweringAdapter("a");
    // The form is gone when the group tries to answer: adapter reports
    // resolved (stale state) and returns false.
    answering.answerQuestion = async () => {
      answering.resolveQuestion();
      return false;
    };
    const b = new FakeAdapter("b");
    const hub = new Hub(
      cfg([A, B, YOU]),
      { a: answering, b },
      history,
      new RoundBudget(5),
    );
    hub.agentReply("a", "❓ 提问：选一个");
    hub.humanSay("@b 已确认，按你的分工建议来");
    await new Promise((resolve) => setImmediate(resolve));
    expect(hub.pendingQuestion).toBeNull();
    // Message is not swallowed: delivered to the addressed member as speech.
    expect(b.deliveries).toHaveLength(1);
    expect(b.deliveries[0]!.envelope).toContain("已确认，按你的分工建议来");
  });
});

describe("Hub notice buffer (bounded tail)", () => {
  it("caps the tail but absolute cursors keep advancing", () => {
    const { hub } = makeHub(cfg([A]));
    // NOTICE_CAP is 500 — 505 pushes must trim 5 without losing the tail.
    for (let i = 0; i < 505; i++) {
      hub.notice.push({ level: "warn", text: `n${i}` });
    }

    const all = hub.noticesAfter(0);
    expect(all).toHaveLength(500);
    expect(all[0]!.text).toBe("n5");
    expect(all.at(-1)!.text).toBe("n504");
    expect(hub.noticeEnd).toBe(505);
  });

  it("two independent readers never steal each other's notices", () => {
    const { hub } = makeHub(cfg([A]));
    hub.notice.push({ level: "warn", text: "one" });

    const panel = hub.noticesAfter(0);
    const panelCursor = hub.noticeEnd;
    expect(panel.map((n) => n.text)).toEqual(["one"]);
    expect(hub.noticesAfter(panelCursor)).toEqual([]);

    hub.notice.push({ level: "warn", text: "two" });
    expect(hub.noticesAfter(panelCursor).map((n) => n.text)).toEqual(["two"]);

    const webCursor = hub.noticeEnd;
    hub.notice.push({ level: "warn", text: "three" });
    expect(hub.noticesAfter(webCursor).map((n) => n.text)).toEqual(["three"]);
  });
});

describe("Hub envelope wiring (D1/D2)", () => {
  it("passes round / replied / identity and sends only the delta after the first delivery", () => {
    const { hub, fakes } = makeHub(cfg([A, B, YOU]));
    hub.humanSay("开工");

    const first = fakes.get("b")!.deliveries[0]!.envelope;
    expect(first).toContain("round=R1");
    expect(first).toContain("你是群成员 b。");
    expect(first).toContain("[R1]");
    expect(first).toContain("you: 开工");

    fakes.get("b")!.deliveries.length = 0;
    fakes.get("a")!.reply("a", "@b 第一句");

    const second = fakes.get("b")!.deliveries[0]!.envelope;
    expect(second).toContain("a: @b 第一句");
    expect(second).not.toContain("you: 开工"); // already seen, not replayed
    expect(second).toContain("本轮已回: a");
  });

  it("humanSay accepts a forced queue mode", () => {
    const { hub, fakes } = makeHub(cfg([A, B, YOU]));
    hub.humanSay("@b 跑完这轮", undefined, "queue");
    expect(fakes.get("b")!.deliveries[0]!.mode).toBe("queue");
    expect(fakes.get("a")!.deliveries).toHaveLength(0);
  });

  it("renders this room's shared memory into envelopes; empty memory adds no section", () => {
    const memory = new Memory(join(dir, "memory.jsonl"));
    memory.add("w", "约定：改完先跑测试");
    const { hub, fakes } = makeHub(cfg([A, B, YOU]), { memory });
    hub.humanSay("开工");
    const env = fakes.get("a")!.deliveries[0]!.envelope;
    expect(env).toContain("房间共享记忆");
    expect(env).toContain("- 约定：改完先跑测试");

    const empty = makeHub(cfg([A, B, YOU]), {
      memory: new Memory(join(dir, "no-memory.jsonl")),
    });
    empty.hub.humanSay("开工");
    expect(empty.fakes.get("a")!.deliveries[0]!.envelope).not.toContain(
      "房间共享记忆",
    );
  });
});

describe("Hub late replies (M1)", () => {
  it("strips a [Rn] echo and marks an earlier-round reply late: no delivery, no charge; later envelopes carry it only in the late section", () => {
    const { hub, fakes, history } = makeHub(cfg([A, B, YOU]));
    hub.humanSay("第一轮");
    hub.humanSay("第二轮"); // round 2
    fakes.get("b")!.deliveries.length = 0;

    fakes.get("a")!.reply("a", "@b [R1] 旧话题的回复");

    expect(fakes.get("b")!.deliveries).toHaveLength(0);
    expect(hub.budget.state().used).toBe(0);
    const late = history.all().at(-1)!;
    expect(late).toMatchObject({
      from: "a",
      text: "@b 旧话题的回复",
      round: 1,
      late: true,
    });
    expect(hub.notice.some((n) => n.text.includes("迟到"))).toBe(true);

    // A fresh delivery afterwards must not replay it as this round's
    // answer — but it must stay VISIBLE in its own marked section
    // (只标不删): the correction is gold, only the timing is wrong.
    hub.humanSay("第三轮"); // round 3
    const envelope = fakes.get("b")!.deliveries.at(-1)!.envelope;
    expect(envelope).toContain("⚠ 迟到消息");
    expect(envelope.split("⚠ 迟到消息")[0]).not.toContain("旧话题的回复");
  });

  it("heuristic fallback: silent for >= 2 rounds then replying without an echo is late", () => {
    const { hub, fakes, history } = makeHub(cfg([A, B, YOU]));
    hub.humanSay("第一轮");
    fakes.get("a")!.reply("a", "@b 回了"); // lastReplyRound[a] = 1
    expect(history.all().at(-1)!.late).toBeUndefined();

    hub.humanSay("第二轮");
    hub.humanSay("第三轮"); // round 3 — two rounds since a last spoke
    fakes.get("b")!.deliveries.length = 0;

    fakes.get("a")!.reply("a", "@b 没带轮次");
    expect(history.all().at(-1)!.late).toBe(true);
    expect(fakes.get("b")!.deliveries).toHaveLength(0);
  });

  it("a one-round lag without an echo is not flagged late", () => {
    const { hub, fakes, history } = makeHub(cfg([A, B, YOU]));
    hub.humanSay("第一轮");
    fakes.get("a")!.reply("a", "@b 答");
    hub.humanSay("第二轮");
    fakes.get("b")!.deliveries.length = 0;

    fakes.get("a")!.reply("a", "@b 慢一轮");
    expect(history.all().at(-1)!.late).toBeUndefined();
    expect(fakes.get("b")!.deliveries).toHaveLength(1);
  });

  it("carries a late correction to peers in the dedicated ⚠ section, not the fresh window", () => {
    const { hub, fakes } = makeHub(cfg([A, B, YOU]));
    hub.humanSay("第一轮");
    hub.humanSay("第二轮"); // round 2
    fakes.get("b")!.deliveries.length = 0;

    fakes.get("a")!.reply("a", "@b [R1] 旧话题更正：密码字段要去掉");
    expect(fakes.get("b")!.deliveries).toHaveLength(0); // not delivered as fresh

    hub.humanSay("第三轮");
    const env = fakes.get("b")!.deliveries.at(-1)!.envelope;
    expect(env).toContain("⚠ 迟到消息");
    expect(env).toContain("旧话题更正");
    // Only in the late section — never duplicated into 最近消息.
    expect(env.split("旧话题更正").length - 1).toBe(1);
    expect(env.indexOf("⚠ 迟到消息")).toBeGreaterThan(
      env.indexOf("最近消息:"),
    );
  });
});

describe("Hub.retract (web 撤回 / OpenCode /undo)", () => {
  it("retracting the latest human message rolls back the round so a resend reuses it", () => {
    const { hub, history } = makeHub(cfg([A, B, YOU]));
    const round = hub.humanSay("第一轮");
    expect(round).toBe(1);
    const id = history.all().at(-1)!.id;

    expect(hub.retract(id)).toBe(true);
    expect(history.all().at(-1)!.retracted).toBe(true);
    // 重新发送仍落在同一轮
    expect(hub.humanSay("第一轮（重发）")).toBe(1);
  });

  it("retracting an older message leaves the current round alone", () => {
    const { hub, history } = makeHub(cfg([A, B, YOU]));
    hub.humanSay("第一轮");
    const firstId = history.all().at(-1)!.id;
    hub.humanSay("第二轮");
    expect(hub.retract(firstId)).toBe(true);
    expect(hub.humanSay("第三轮")).toBe(3);
  });

  it("a retracted message is excluded from later envelopes", () => {
    const config = cfg([A, B, YOU]);
    const { hub, history } = makeHub(config);
    hub.humanSay("第一轮");
    const id = history.all().at(-1)!.id;
    hub.retract(id);
    // A fresh hub (no per-member cursor) falls back to the full window.
    const freshA = new FakeAdapter("a");
    const freshB = new FakeAdapter("b");
    const fresh = new Hub(
      config,
      { a: freshA, b: freshB },
      history,
      new RoundBudget(5),
    );
    fresh.humanSay("第二轮");
    const envelope = freshA.deliveries.at(-1)!.envelope;
    expect(envelope).not.toContain("第一轮");
    expect(envelope).toContain("第二轮");
  });

  it("an OpenCode revert retracts the latest human message involving that member", () => {
    const { hub, fakes, history } = makeHub(cfg([A, B, YOU]));
    hub.humanSay("第一轮");
    fakes.get("a")!.revert();
    expect(history.all().at(-1)!.retracted).toBe(true);
  });
});

describe("Hub task mode (/task, M2)", () => {
  it("startTask broadcasts the goal to every agent and relays replies without @", () => {
    const { hub, fakes, history } = makeHub(cfg([A, B, YOU]));
    hub.startTask("实现登录页", 12, 3);

    expect(fakes.get("a")!.deliveries).toHaveLength(1);
    expect(fakes.get("b")!.deliveries).toHaveLength(1);
    expect(fakes.get("a")!.deliveries[0]!.envelope).toContain("【任务】实现登录页");
    expect(hub.taskState()).toMatchObject({
      goal: "实现登录页",
      steps: 0,
      maxSteps: 12,
      reportEvery: 3,
    });

    fakes.get("a")!.deliveries.length = 0;
    fakes.get("b")!.deliveries.length = 0;
    // No @ in task mode → relayed to every other agent, not history-only.
    fakes.get("a")!.reply("a", "我先搭好路由层");
    expect(fakes.get("b")!.deliveries).toHaveLength(1);
    expect(fakes.get("a")!.deliveries).toHaveLength(0);
    expect(hub.taskState()!.steps).toBe(1);
    expect(history.all().at(-1)!.to).toEqual(["b"]);
  });

  it("reports progress every reportEvery steps and stops at the hard cap", () => {
    const { hub, fakes } = makeHub(cfg([A, B, YOU]));
    hub.startTask("测试任务", 4, 2);
    fakes.get("a")!.deliveries.length = 0;
    fakes.get("b")!.deliveries.length = 0;

    fakes.get("a")!.reply("a", "第1步");
    fakes.get("b")!.reply("b", "第2步");
    expect(
      hub.notice.filter((n) => n.text.includes("任务进度")),
    ).toHaveLength(1);
    fakes.get("a")!.reply("a", "第3步");
    fakes.get("b")!.reply("b", "第4步");
    expect(hub.taskState()!.steps).toBe(4);

    fakes.get("a")!.deliveries.length = 0;
    fakes.get("b")!.deliveries.length = 0;
    fakes.get("a")!.reply("a", "第5步");
    expect(hub.taskState()).toBeNull(); // hard cap stopped it
    expect(hub.notice.some((n) => n.text.includes("硬上限"))).toBe(true);
    expect(fakes.get("b")!.deliveries).toHaveLength(0);
  });

  it("ends early when an agent says 任务完成", () => {
    const { hub } = makeHub(cfg([A, B, YOU]));
    hub.startTask("做个页面");
    hub.agentReply("a", "任务完成：页面已交付");
    expect(hub.taskState()).toBeNull();
    expect(hub.notice.some((n) => n.text.includes("任务结束"))).toBe(true);
  });

  it("explicit @ in task mode still addresses only the mentioned member", () => {
    const { hub, fakes } = makeHub(cfg([A, B, YOU]));
    hub.startTask("任务", 12, 5);
    fakes.get("a")!.deliveries.length = 0;
    fakes.get("b")!.deliveries.length = 0;

    fakes.get("a")!.reply("a", "@b 你接手");
    expect(fakes.get("b")!.deliveries).toHaveLength(1);
    expect(fakes.get("a")!.deliveries).toHaveLength(0);
  });
});

describe("Hub.interrupt", () => {
  class InterruptingAdapter extends FakeAdapter {
    readonly calls: string[] = [];
    ok = true;

    async interrupt(member: Member): Promise<boolean> {
      this.calls.push(member.name);
      return this.ok;
    }
  }

  function setup() {
    const history = new History(join(dir, "history.jsonl"));
    const target = new InterruptingAdapter("a");
    const hub = new Hub(
      cfg([A, B, YOU]),
      { a: target, b: new FakeAdapter("b") },
      history,
      new RoundBudget(5),
    );
    return { hub, target };
  }

  it("routes the interrupt to the member's adapter", async () => {
    const { hub, target } = setup();
    expect(await hub.interrupt("a")).toBe(true);
    expect(target.calls).toEqual(["a"]);
  });

  it("warns when nothing was running or the adapter lacks the capability", async () => {
    const { hub, target } = setup();
    target.ok = false;
    expect(await hub.interrupt("a")).toBe(false);
    expect(hub.notice.some((n) => n.text.includes("没有正在执行"))).toBe(true);

    expect(await hub.interrupt("b")).toBe(false);
    expect(hub.notice.some((n) => n.text.includes("不支持中断"))).toBe(true);
  });
});

describe("Hub 互认循环熔断（M4 loopGuard）", () => {
  /** 末5 条两人往返的确认话语——触发检测的最短样本。 */
  function fireLoop(hub: Hub): void {
    hub.humanSay("开工");
    hub.agentReply("a", "[R1] @b 收到，已确认，无新事项");
    hub.agentReply("b", "@a 收到，确认无新事项");
    hub.agentReply("a", "@b 已确认，收到，无新事项");
    hub.agentReply("b", "@a 确认收到，无新事项");
    hub.agentReply("a", "@b 收到已确认无新事项");
  }

  it("第 5 条确认消息触发熔断：入历史、不投递、不计预算、推 notice、给回执", () => {
    const { hub, fakes } = makeHub(cfg([A, B, YOU]));
    hub.humanSay("开工");
    hub.agentReply("a", "[R1] @b 收到，已确认，无新事项");
    hub.agentReply("b", "@a 收到，确认无新事项");
    hub.agentReply("a", "@b已确认，收到，无新事项");
    hub.agentReply("b", "@a 确认收到，无新事项");

    const toB = fakes.get("b")!.deliveries.length;
    hub.agentReply("a", "@b 收到已确认无新事项"); // 第 5 条 → 触发

    expect(hub.loopGuardPaused).toBe(true);
    expect(fakes.get("b")!.deliveries.length).toBe(toB); // 触发那条没投给 b
    expect(hub.history.all()).toHaveLength(6); // 历史照记：1 human + 5 agent
    const notice = hub.notice.find((n) => n.text.includes("互认循环"));
    expect(notice?.text).toContain("a、b"); // 证据：涉及成员
    expect(hub.budget.state().used).toBe(4); // 只给已投递的 4 条计预算
    expect(fakes.get("a")!.deliveries.at(-1)!.envelope).toContain("熔断"); // 回执
  });

  it("熔断期间的迟到一跳：入历史、不投递、给发言者回执", () => {
    const { hub, fakes } = makeHub(cfg([A, B, YOU]));
    fireLoop(hub);
    expect(hub.loopGuardPaused).toBe(true);

    const toA = fakes.get("a")!.deliveries.length;
    hub.agentReply("b", "@a 收到，已确认"); // 迟到一跳

    expect(fakes.get("a")!.deliveries.length).toBe(toA); // 没投给 a
    expect(hub.history.all()).toHaveLength(7); // 照记
    expect(fakes.get("b")!.deliveries.at(-1)!.envelope).toContain("熔断");
  });

  it("人类发言复位：清熔断清窗、推恢复 notice、投递恢复", () => {
    const { hub, fakes } = makeHub(cfg([A, B, YOU]));
    fireLoop(hub);
    expect(hub.loopGuardPaused).toBe(true);

    hub.humanSay("大家停一下");

    expect(hub.loopGuardPaused).toBe(false);
    expect(hub.notice.some((n) => n.text.includes("人类发言复位"))).toBe(true);
    // 触发时撤掉的"掉队"标记没有留下误报
    expect(hub.notice.some((n) => n.text.includes("还在等"))).toBe(false);

        const toB = fakes.get("b")!.deliveries.length;
    hub.agentReply("a", "@b 我改完了签名检查，你接着看粘贴逻辑");
    expect(fakes.get("b")!.deliveries.length).toBe(toB + 1);
  });

  it("/resume 手动复位（幂等），复位后投递恢复", () => {
    const { hub, fakes } = makeHub(cfg([A, B, YOU]));
    fireLoop(hub);
    expect(hub.loopGuardPaused).toBe(true);

    expect(hub.resumeLoopGuard()).toBe(true);
    expect(hub.loopGuardPaused).toBe(false);
    expect(hub.notice.some((n) => n.text.includes("/resume"))).toBe(true);
    expect(hub.resumeLoopGuard()).toBe(false); // 幂等：没熔断时返回 false

    const toB = fakes.get("b")!.deliveries.length;
    hub.agentReply("a", "@b 换个话题：门禁还差哪几类形状");
    expect(fakes.get("b")!.deliveries.length).toBe(toB + 1);
  });

  it("内容各不相同的正常协作不触发", () => {
    const { hub, fakes } = makeHub(cfg([A, B, YOU]));
    hub.humanSay("开工");
    hub.agentReply("a", "@b 我看了 server.ts 的房间签名逻辑");
    hub.agentReply("b", "@a 我改完 composer 的粘贴处理");
    hub.agentReply("a", "@b 我补了 web.test 的图片用例");
    hub.agentReply("b", "@a 我跑构建，你看 style.css");
    hub.agentReply("a", "@b 构建过了，我再扫一遍门禁");

    expect(hub.loopGuardPaused).toBe(false);
    expect(hub.notice.some((n) => n.text.includes("互认循环"))).toBe(false);
    expect(fakes.get("b")!.deliveries).toHaveLength(4); // 开工 + 3 条点名
  });

  it("/task 运行中不检测（12 步硬上限已兜底），确认话语照常投递", () => {
    const { hub, fakes } = makeHub(cfg([A, B, YOU]));
    hub.startTask("把循环检测补上");

    hub.agentReply("a", "@b 收到，已确认任务进度");
    hub.agentReply("b", "@a 收到，确认任务进度");
    hub.agentReply("a", "@b 已确认，收到任务进度");
    hub.agentReply("b", "@a 确认收到任务进度");
    hub.agentReply("a", "@b 收到已确认任务进度");

    expect(hub.loopGuardPaused).toBe(false);
    expect(hub.notice.some((n) => n.text.includes("互认循环"))).toBe(false);
    expect(fakes.get("b")!.deliveries).toHaveLength(4); // 任务广播 + 3 条点名
  });
});

describe("Hub.memberStatuses（右栏状态行数据）", () => {
  class StatusAdapter extends FakeAdapter {
    current: AdapterStatus | null = null;
    status(): AdapterStatus | null {
      return this.current;
    }
  }

  function setup() {
    const history = new History(join(dir, "status.jsonl"));
    const a = new StatusAdapter("a");
    const b = new StatusAdapter("b");
    const hub = new Hub(cfg([A, B, YOU]), { a, b }, history, new RoundBudget(5));
    return { hub, a, b };
  }

  it("excludes humans and defaults to idle with empty detail", () => {
    const { hub } = setup();
    const statuses = hub.memberStatuses();
    expect(Object.keys(statuses).sort()).toEqual(["a", "b"]);
    expect(statuses.a).toEqual({ kind: "idle", detail: "" });
  });

  it("maps running / stuck / awaiting_answer / idle to the agreed kinds", () => {
    const { hub, a } = setup();
    a.current = {
      executing: true,
      lastActiveAt: Date.now() - 12_000,
      stuck: false,
      awaitingAnswer: false,
    };
    const running = hub.memberStatuses().a!;
    expect(running.kind).toBe("running");
    expect(running.detail).toMatch(/前活动$/);

    a.current = {
      executing: true,
      lastActiveAt: Date.now() - 45_000,
      stuck: true,
      awaitingAnswer: false,
    };
    const stuck = hub.memberStatuses().a!;
    expect(stuck.kind).toBe("stuck");
    expect(stuck.detail).toMatch(/^\d+s 无进展$/);

    a.current = {
      executing: true,
      lastActiveAt: Date.now() - 1_000,
      stuck: false,
      awaitingAnswer: true,
    };
    expect(hub.memberStatuses().a!.kind).toBe("awaiting_answer");

    a.current = {
      executing: false,
      lastActiveAt: Date.now() - 3_600_000,
      stuck: false,
      awaitingAnswer: false,
    };
    const idle = hub.memberStatuses().a!;
    expect(idle.kind).toBe("idle");
    expect(idle.detail).toMatch(/前活动$/);
  });

  it("priority: stuck > awaiting_answer > awaiting_reply > running > idle", () => {
    const { hub, a } = setup();
    hub.humanSay("@a 请确认");
    expect(hub.memberStatuses().a!.kind).toBe("awaiting_reply");
    expect(hub.memberStatuses().a!.detail).toMatch(/^已 \d+ 轮$/);

    a.current = {
      executing: true,
      lastActiveAt: Date.now(),
      stuck: false,
      awaitingAnswer: false,
    };
    expect(hub.memberStatuses().a!.kind).toBe("awaiting_reply");

    a.current = { ...a.current, awaitingAnswer: true };
    expect(hub.memberStatuses().a!.kind).toBe("awaiting_answer");

    a.current = { ...a.current, stuck: true };
    expect(hub.memberStatuses().a!.kind).toBe("stuck");
  });

  it("a surfaced question marks the member awaiting_answer without an adapter flag", () => {
    const { hub } = setup();
    hub.humanSay("开始");
    hub.agentReply("a", "❓ 提问：选一个");
    expect(hub.memberStatuses().a!.kind).toBe("awaiting_answer");
  });
});
