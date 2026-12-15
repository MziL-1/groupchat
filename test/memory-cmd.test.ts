import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { History } from "../src/history";
import { Hub } from "../src/hub";
import { Memory } from"../src/memory";
import { handleCommand } from "../src/panel/commands";
import { RoundBudget } from "../src/rounds";
import type { GroupConfig, Member } from "../src/types";

const YOU: Member = { name: "you", type: "human" };
const OC: Member = { name: "oc", type: "opencode" };

const cfg: GroupConfig = {
  maxTurns: 5,
  contextHistoryCount: 10,
  members: [YOU, OC],
  opencode: { baseUrl: "http://127.0.0.1:4096"},
  commands: { codex: "codex", dsh: "dsh", dshArgs: [] },
};

let dir: string;
let hub: Hub;
let memory: Memory;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "groupchat-memory-cmd-"));
  hub = new Hub(
    cfg,
    {},
    new History(join(dir, "history.jsonl")),
    new RoundBudget(cfg.maxTurns),
  );
  // Injected root: the command must never write into the repository.
  memory = new Memory(join(dir, "memory.jsonl"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const run = (line: string): string => {
  const result = handleCommand(line, {
    hub,
    configPath: join(dir, "group.json"),
    history: new History(join(dir, "history.jsonl")),
    memory,
  });
  if(typeof result !== "string") {
    throw new Error(`expected a synchronous echo, got ${typeof result}`);
  }
  return result;
};

describe("/memory", () => {
  it("空库给出可执行的下一步，而不是打印一个空标题", () => {
    const out = run("/memory");
    expect(out).toContain("还没有条目");
    expect(out).toContain("/memory add");
  });

  it("add 记入共享记忆，作者取人类成员名，list 能列出来", () => {
    expect(run("/memory add 信封只发增量")).toContain("已记入共享记忆（1 条）");

    const list = run("/memory list");
    expect(list).toContain("信封只发增量");
    expect(list).toContain("you"); // 谁记的
    expect(memory.all()).toHaveLength(1);
  });

  it("search 命中列出条目，未命中给出明确回执", () => {
    run("/memory add 迟到回复标 late");

    expect(run("/memory search 迟到")).toContain("late");
    expect(run("/memory search 根本没有")).toContain("没有匹配");
  });

  it("缺参数或未知子命令给出用法", () => {
    expect(run("/memory add")).toContain("用法");
    expect(run("/memory search")).toContain("用法");
    expect(run("/memory bogus")).toContain("用法");
  });

  it("/help里有 /memory 一行", () => {
    expect(run("/help")).toContain("/memory [add 文本|search 词|list]");
  });
});
