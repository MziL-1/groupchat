import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanup, render } from "ink-testing-library";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GroupAdapter } from "../src/adapters/adapter";
import { History } from "../src/history";
import { Hub } from "../src/hub";
import { Root } from "../src/panel/app";
import type { PanelEnv } from "../src/rooms";
import { handleCommand }from "../src/panel/commands";
import { RoundBudget } from "../src/rounds";
import { DEFAULT_ROOM_ID } from "../src/types";
import type { GroupConfig, Member, ModelRef } from"../src/types";

// ink 只有在色彩启用时才输出样式码（测试环境默认无 TTY → 无 ANSI）；
// 强制色彩让“高亮”断言可执行（@you 行会带 bold 标记码）。
vi.hoisted(() => {
  process.env.FORCE_COLOR = "1";
});

/** ANSI 控制字符（避免源码里出现裸转义字节）。 */
const ESC = String.fromCharCode(27);

const YOU: Member = { name: "you", type: "human" };
const CODEX: Member = { name: "codex", type: "codex" };

function makeCfg(members: Member[]): GroupConfig {
  return {
    maxTurns: 5,
    contextHistoryCount: 10,
    members,
    opencode: { baseUrl: "http://127.0.0.1:4096" },
    commands: { codex: "codex", dsh: "dsh", dshArgs: [] },
  };
}

const settle = (ms = 40): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/** 具备运行时切模能力的最小假适配器：记录每次 setModel 调用。 */
class ModelCapableFake implements GroupAdapter {
  readonly modelCalls: Array<{ member: Member; model: ModelRef | null }> = [];

  async start(): Promise<void> {}
  async stop(): Promise<void> {}
  async deliver(
    _member: Member,
    _envelope: string,
    _mode: "queue" | "steer",
  ): Promise<void> {}
  onReply(_cb: (memberName: string, text: string) => void): void {}

  setModel(member: Member, model: ModelRef | null): void {
    this.modelCalls.push({ member, model });
  }
}

function count(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

interface Panel {
  stdin: { write(data: string): unknown };
  lastFrame: () => string | undefined;
  unmount(): void;
}

let dir: string;
let history: History;
let hub: Hub;
let configPath: string;
let seq = 0;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "groupchat-panel-"));
  history = new History(join(dir, "history.jsonl"));
  const cfg = makeCfg([YOU, CODEX]);
  hub = new Hub(cfg, {}, history, new RoundBudget(cfg.maxTurns));
  configPath = join(dir, "group.json");
  writeFileSync(configPath, JSON.stringify(cfg), "utf8");
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

function seed(text: string, kind: "human" | "agent" = "human", from = "you"): void {
  history.append({
    id: `m-${++seq}`,
    ts: Date.now(),
    from,
    to: [],
    text,
    kind,
    round: 1,
  });
}

const ctx = () => ({ hub, configPath, history });

/**
 * Wrap a hub + history in thepanel's environment.
 *
 * The panel is now room-aware: `<App>` renders inside `<Root>`, which
 * owns the room set.Tests hand it a single room so every existing
 * assertion keeps talking to the same hub italways did.
 */
function envFor(target: Hub, targetHistory: History): PanelEnv {
  return {
    runtimes: [
      { id: DEFAULT_ROOM_ID, name: "默认", hub: target, history: targetHistory },
    ],
    initialRoomId: DEFAULT_ROOM_ID,
    configPath,
    createRuntime: () => {
      throw new Error("tests never create rooms");
    },
    publishConfig: () => {},
    stopAll: () => {
      void target.stopAll();
    },
  };
}

async function openPanel(): Promise<Panel>{
  const panel = render(
    createElement(Root, { env: envFor(hub, history) }),
  ) as unknown as Panel;
  await settle();
return panel;
}

async function typeLine(panel: Panel, text: string): Promise<void> {
  panel.stdin.write(text);
  await settle();
  panel.stdin.write("\r");
  await settle();
}

describe("handleCommand", () => {
  it("returns null for a non-command line", () => {
    expect(handleCommand("@codex hi", ctx())).toBeNull();
  });

  it("lists every command in /help", () => {
    const out = handleCommand("/help", ctx());
    expect(out).toContain("/status");
    expect(out).toContain("/members");
    expect(out).toContain("/history [n]");
    expect(out).toContain("/reload");
    expect(out).toContain("/steer @x 文本");
  });

  it("命令表含 /model 用法与例子", () => {
    const out = handleCommand("/help", ctx());
    expect(out).toContain("/model @x provider/model");
    expect(out).toContain("例：/model @oc deepseek/deepseek-flash");
  });

  it("群规则段", () => {
    const out = handleCommand("/help", ctx());
    expect(out).toContain("群规则");
    expect(out).toContain("只有被 @ 的成员收到");
    expect(out).toContain("超过参考上限只提示");
    expect(out).toContain("信封 = 群规则 + 最近 10 条历史");
  });

  it("名册段渲染模型/会话/工作目录", () => {
    const localCfg = makeCfg([
      { name: "oc", type: "opencode", sessionId: "s-oc" },
      { name: "you", type: "human" },
      { name: "dsh", type: "dsh" },
    ]);
    localCfg.opencode.model = {
      providerID: "deepseek",
      modelID: "deepseek-flash",
    };
    const localHub = new Hub(localCfg, {}, history, new RoundBudget(5));
    const out = handleCommand("/help", { hub: localHub, configPath, history });

    expect(out).toContain(`名册 3 人 · 工作目录 ${process.cwd()}`);
    expect(out).toContain(
      "oc (opencode) · 模型 deepseek/deepseek-flash · 会话已建立",
    );
    expect(out).toContain("you (human) · —");
    expect(out).toContain("dsh (dsh) · 模型 默认 · 会话未建立");
  });

  it("运行时切换后 /help 显示新模型", () => {
    const localCfg = makeCfg([{ name: "oc", type: "opencode" }]);
    const localHub = new Hub(
      localCfg,
      { oc: new ModelCapableFake() },
      history,
      new RoundBudget(5),
    );
    const localCtx = () => ({ hub: localHub, configPath, history });

    const switched = handleCommand("/model @oc p2/m2", localCtx());
    expect(switched).toContain("已切换 oc 的模型：p2/m2");

    const out = handleCommand("/help", localCtx());
    expect(out).toContain("模型 p2/m2");
  });

  it("shows roster names and types for /members", () => {
    const out = handleCommand("/members", ctx());
    expect(out).toContain("名册 2 人");
    expect(out).toContain("you (human)");
    expect(out).toContain("codex (codex)");
  });

  it("shows RoundBudget.state() for /status", () => {
    expect(handleCommand("/status", ctx())).toContain("0/5 · 未开始");
    hub.budget.openRound();
    hub.budget.charge();
    expect(handleCommand("/status", ctx())).toContain("1/5 · 进行中");
  });

  it("returns the last n messages for /history n", () => {
    for (let i = 1; i <= 7; i++) seed(`m${i}`);
    const out = handleCommand("/history 5", ctx());
    expect(out).toContain("m3");
    expect(out).toContain("m7");
    expect(out).not.toContain("m1");
    expect(out).not.toContain("m2");
    // no argument: falls back to the config history window (10)
    expect(handleCommand("/history", ctx())).toContain("m1");
  });

  it("reloads config from disk for /reload", () => {
    const next = makeCfg([YOU, CODEX, { name: "carol", type: "opencode" }]);
    writeFileSync(configPath, JSON.stringify(next), "utf8");
        const out = handleCommand("/reload", ctx());
    expect(out).toBe("已重载 1 个群聊 · 3 名成员");
expect(hub.cfg.members).toHaveLength(3);
  });

  it("reports a config error instead of throwing for /reload", () => {
    rmSync(configPath);
    const out = handleCommand("/reload", ctx());
    expect(out).toContain("重载失败");
    expect(hub.cfg.members).toHaveLength(2);
  });

  it("forwards /steer text to hub.steer without echoing the row", () => {
    const spy = vi.spyOn(hub, "steer");
    const out = handleCommand("/steer @codex hi", ctx());
    expect(spy).toHaveBeenCalledWith("@codex hi");
    expect(out).toBe("steer 已发送");
    expect(out).not.toContain("@codex hi");
    // hub.steer already appends the history row — exactly one copy exists
    expect(history.last(1)[0]?.text).toBe("@codex hi");
  });

  it("forwards /queue text to hub.humanSay with forced queue mode", () => {
    const spy = vi.spyOn(hub, "humanSay");
    const out = handleCommand("/queue @codex hi", ctx());
    expect(spy).toHaveBeenCalledWith("@codex hi", undefined, "queue");
    expect(out).toBe("已按排队投递");
    expect(history.last(1)[0]?.text).toBe("@codex hi");
  });

  it("starts / reports / stops task mode", () => {
    const out = handleCommand("/task 实现登录页", ctx());
    expect(out).toContain("已启动任务");
    expect(hub.taskState()).toMatchObject({
      goal: "实现登录页",
      steps: 0,
    });
    expect(handleCommand("/task status", ctx())).toContain("任务进行中");
    expect(handleCommand("/task stop", ctx())).toBe("任务已停止");
    expect(hub.taskState()).toBeNull();
    expect(handleCommand("/task", ctx())).toContain("用法：/task");
  });

  it("forwards /interrupt to hub.interrupt", async () => {
    const spy = vi.spyOn(hub, "interrupt").mockResolvedValue(true);
    const out = await handleCommand("/interrupt @codex", ctx());
    expect(spy).toHaveBeenCalledWith("codex");
    expect(out).toContain("已中断");
    spy.mockRestore();
  });

  it("/resume 复位循环熔断（幂等：未熔断时明说）", () => {
    // 未熔断 → 明确告诉用户"没有可恢复的"，不装作恢复成功
    expect(handleCommand("/resume", ctx())).toContain("没有被熔断");

    const spy = vi.spyOn(hub, "resumeLoopGuard").mockReturnValue(true);
    expect(handleCommand("/resume", ctx())).toContain("已恢复");
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  });

  it("/status 在熔断时可见（否则'它们怎么不动了'只能靠猜）", () => {
    expect(handleCommand("/status", ctx())).not.toContain("循环熔断");
    const spy = vi.spyOn(hub, "loopGuardPaused", "get").mockReturnValue(true);
    expect(handleCommand("/status", ctx())).toContain("循环熔断中");
    expect(handleCommand("/status", ctx())).toContain("/resume");
    spy.mockRestore();
  });

  it("hints at /help for an unknown command", () => {
    expect(handleCommand("/bogus", ctx())).toContain("/help");
  });

  it("用法行的七种缺参形态", () => {
    const forms = [
      "/model",
      "/model @oc",
      "/model @oc deepseek",
      "/model @oc /flash",
      "/model @oc deepseek/",
      "/model oc deepseek/flash",
      "/model @oc deepseek/flash extra",
    ];
    for (const line of forms) {
      expect(handleCommand(line, ctx())).toContain("用法：/model @x provider/model");
    }
  });

  it("未知成员回不在名册", () => {
    expect(handleCommand("/model @nobody p/m", ctx())).toContain(
      "成员 nobody 不在名册",
    );
  });

  it("人类成员回不支持", () => {
    expect(handleCommand("/model @you p/m", ctx())).toContain(
      "该成员不支持运行时切模型",
    );
  });

  it("成功回显、改状态、不计轮不入历史", () => {
    const localCfg = makeCfg([{ name: "oc", type: "opencode" }]);
    const localHub = new Hub(
      localCfg,
      { oc: new ModelCapableFake() },
      history,
      new RoundBudget(5),
    );
    const localCtx = () => ({ hub: localHub, configPath, history });

    const before = history.all().length;
    const out = handleCommand("/model @oc deepseek/deepseek-flash", localCtx());

    expect(out).toBe(
      "已切换 oc 的模型：deepseek/deepseek-flash（下一条投递生效）",
    );
    expect(history.all().length).toBe(before);
    expect(localHub.budget.state().used).toBe(0);
    expect(localHub.modelOf("oc")).toEqual({
      providerID: "deepseek",
      modelID: "deepseek-flash",
    });
  });
});

describe("panel", () => {
  it("renders message flow, status bar and input", async () => {
    seed("hello room");
    const panel = await openPanel();
    const frame = panel.lastFrame() ?? "";
    expect(frame).toContain("you: hello room");
    expect(frame).toContain("轮次 0/5");
    expect(frame).toContain(">");
  });

  it("forwards typed input to hub.humanSay", async () => {
    const spy = vi.spyOn(hub, "humanSay");
    const panel = await openPanel();
    await typeLine(panel, "@codex hi");
    expect(spy).toHaveBeenCalledWith("@codex hi");
    const frame = panel.lastFrame() ?? "";
    expect(count(frame, "you: @codex hi")).toBe(1);
  });

  it("shows the roster for /members", async () => {
    const panel = await openPanel();
    await typeLine(panel, "/members");
    const frame = panel.lastFrame() ?? "";
    expect(frame).toContain("you (human)");
    expect(frame).toContain("codex (codex)");
  });

  it("shows budget state for /status", async () => {
    const panel = await openPanel();
    await typeLine(panel, "/status");
    expect(panel.lastFrame() ?? "").toContain("0/5 · 未开始");
  });

  it("outputs the last 5 messages for /history 5", async () => {
    for (let i = 1; i <= 7; i++) seed(`m${i}`);
    const panel = await openPanel();
    await typeLine(panel, "/history 5");
    const frame = panel.lastFrame() ?? "";
    // flow already shows all 7; the command echo adds exactly m3..m7
    expect(count(frame, "you: m3")).toBe(2);
    expect(count(frame, "you: m7")).toBe(2);
    expect(count(frame, "you: m1")).toBe(1);
  });

  it("hints at /help for an unknown command", async () => {
    const panel = await openPanel();
    await typeLine(panel, "/bogus");
    expect(panel.lastFrame() ?? "").toContain("/help");
  });

  it("shows hub notices as ⏸ lines", async () => {
    hub.notice.push({ level: "warn", text: "⏸ 轮次用完，等你发言" });
    const panel = await openPanel();
    expect(panel.lastFrame() ?? "").toContain("⏸ 轮次用完，等你发言");
  });

  it("drains notices pushed after mount on the next refresh", async () => {
    const panel = await openPanel();
    hub.notice.push({ level: "warn", text: "⏸ 后到的提示" });
    await typeLine(panel, "/status");
    expect(panel.lastFrame() ?? "").toContain("⏸ 后到的提示");
  });

  it("displays the /steer row exactly once plus its acknowledgment", async () => {
    const panel = await openPanel();
    await typeLine(panel, "/steer @codex hi");
    const frame = panel.lastFrame() ?? "";
    expect(count(frame, "@codex hi")).toBe(1);
    expect(frame).toContain("steer 已发送");
  });

  it("unmount (ink Ctrl+C exit path) stops hub adapters so SSE handles release", async () => {
    const spy = vi.spyOn(hub, "stopAll");
    const panel = await openPanel();

    panel.unmount();
    await settle();

    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("agent 消息写 @you → 该行加粗高亮；不带 @you → 不高亮（spec: @you 面板提醒）", async () => {
    seed("@you look at this", "agent", "oc");
    seed("nothing addressing you", "agent", "oc");

    const panel = await openPanel();
    const frame = panel.lastFrame() ?? "";

    // 高亮行 = 外层 kind 颜色里嵌一个 bold 段（bold 开码紧贴行文本）
    expect(frame).toContain(ESC + "[1moc: @you look at this");
    expect(frame).toContain("oc: nothing addressing you");
    expect(frame).not.toContain(ESC + "[1moc: nothing addressing you");
    panel.unmount();
  });

  it("高亮名取自配置的 human 成员，不是硬编码的 you", async () => {
    seed("@boss 请看这个", "agent", "oc");
    seed("@you 不该高亮", "agent", "oc");
    const bossCfg = makeCfg([
      { name: "boss", type: "human" },
      CODEX,
    ]);
        const bossHub = new Hub(bossCfg, {}, history, new RoundBudget(5));
    const panel = render(
      createElement(Root, { env: envFor(bossHub, history) }),
    ) as unknown as Panel;
    await settle();
    const frame = panel.lastFrame() ?? "";

    expect(frame).toContain(ESC + "[1moc: @boss 请看这个");
    expect(frame).not.toContain(ESC + "[1moc: @you 不该高亮");
    panel.unmount();
  });
});
