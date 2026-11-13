import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import type { KillTreeFn, SpawnFn } from "../src/adapters/cli";
import { CodexAdapter } from "../src/adapters/codex";
import type { Member } from "../src/types";

/**
 * 手写 fixture（真机 spike 因 codex 额度耗尽而 [BLOCKED]）：基于公开的
 * `codex exec --json` JSONL 事件格式 —— `thread.started` 携带 `thread_id`，
 * 最终回复是末条 `item.completed`（`item.type === "agent_message"`）的
 * `text`。文件头注释行不以 `{` 开头，走 stderr 回放路径（噪声行）。
 */
const FIXTURE = readFileSync(
  new URL("./fixtures/codex-basic.ndjson", import.meta.url),
  "utf8",
)
  .split(/\r?\n/)
  .filter((line) => line.length > 0);

const NDJSON_LINES = FIXTURE.filter((line) => line.startsWith("{"));
const NOISE_LINES = FIXTURE.filter((line) => !line.startsWith("{"));

const THREAD_ID = "0199a213-81c0-7800-8aa1-bbab2a035a53";
const FINAL_TEXT = "收到，我是 codex，群里第 1 条消息已读。";
/** 本机 codex 的真实启动器：npm 全局的 `.cmd` shim（cmd.exe 截断问题因此适用）。 */
const CODEX_CMD = "C:\\Users\\Lenovo\\npm-global\\codex.cmd";

/** 假子进程的 pid；超时路径的树杀断言以它为参数匹配。 */
const FAKE_PID = 424242;

interface FakeSpawn {
  spawnFn: SpawnFn;
  readonly calls: Array<{ file: string; args: string[] }>;
  wasKilled(): boolean;
  emitStdout(text: string): void;
  emitStderr(text: string): void;
  emitClose(code: number): void;
  /** 每次 spawn 收到的 stdin 写入（按写入次数分段）。 */
  stdinWrites(): string[];
  /** stdin 是否收到过 end()（信封写完即关闭）。 */
  stdinEnded(): boolean;
}

/**
 * 假 spawn（注入 spawnCli）：记录 cmd+args，由测试手动投喂输出行并
 * 关闭进程——完全确定性，无真实子进程。`hang` 模式下 kill() 不会让
 * 进程退出，只有 spawnCli 自身的超时逻辑能解围。
 */
function createFakeSpawn(opts: { hang?: boolean } = {}): FakeSpawn {
  const calls: Array<{ file: string; args: string[] }> = [];
  let killed = false;
  let stdoutCbs: Array<(chunk: Buffer | string) => void> = [];
  let stderrCbs: Array<(chunk: Buffer | string) => void> = [];
  let closeCbs: Array<(code: number | null) => void> = [];
  let stdinWrites: string[] = [];
  let stdinEnded = false;

  const spawnFn: SpawnFn = (file, args) => {
    calls.push({ file, args: [...args] });
    stdoutCbs = [];
    stderrCbs = [];
    closeCbs = [];
    stdinWrites = [];
    stdinEnded = false;

    const stdinEmitter = new EventEmitter();
    const stdin = Object.assign(stdinEmitter, {
      write(chunk: Buffer | string): boolean {
        stdinWrites.push(chunk.toString());
        return true;
      },
      end(): void {
        stdinEnded = true;
      },
    });

    const child = {
      pid: FAKE_PID,
      stdin,
      stdout: {
        on(event: string, cb: (chunk: Buffer | string) => void): void {
          if (event === "data") stdoutCbs.push(cb);
        },
      },
      stderr: {
        on(event: string, cb: (chunk: Buffer | string) => void): void {
          if (event === "data") stderrCbs.push(cb);
        },
      },
      on(event: string, cb: (code: number | null) => void): void {
        if (event === "close") closeCbs.push(cb);
      },
      kill(): boolean {
        killed = true;
        return true; // hang 模式：不触发 close，模拟进程杀不死/卡死
      },
    };
    return child as unknown as ChildProcess;
  };

  return {
    spawnFn,
    calls,
    wasKilled: () => killed,
    emitStdout: (text) => stdoutCbs.forEach((cb) => cb(text)),
    emitStderr: (text) => stderrCbs.forEach((cb) => cb(text)),
    emitClose: (code) => closeCbs.forEach((cb) => cb(code)),
    stdinWrites: () => stdinWrites,
    stdinEnded: () => stdinEnded,
  };
}

/** 按真机形态回放：NDJSON 走 stdout、头注释（噪声行）走 stderr、退出码 0。 */
function playFixture(fake: FakeSpawn, code = 0): void {
  fake.emitStdout(NDJSON_LINES.join("\n") + "\n");
  fake.emitStderr(NOISE_LINES.join("\n") + "\n");
  fake.emitClose(code);
}

function setup(opts: {
  timeoutMs?: number;
  spawn?: FakeSpawn;
  /** 注入树杀 seam：单测绝不触发真实 taskkill。 */
  killTree?: KillTreeFn;
} = {}) {
  const spawn = opts.spawn ?? createFakeSpawn();
  const notices: string[] = [];
  const replies: Array<[string, string]> = [];
  const adapter = new CodexAdapter({
    codex: CODEX_CMD,
    timeoutMs: opts.timeoutMs ?? 60_000,
    onNotice: (text) => notices.push(text),
    spawnFn: spawn.spawnFn,
    killTree: opts.killTree,
  });
  adapter.onReply((name, text) => replies.push([name, text]));
  const member: Member = { name: "codex", type: "codex" };
  return { adapter, member, notices, replies, spawn };
}

describe("CodexAdapter.deliver", () => {
  it("首次投递：argv 为 exec --json -，信封走 stdin，thread_id 写回 member.sessionId", async () => {
    const { adapter, member, spawn } = setup();
    // 多行信封（真实信封总是多行：规则 + 历史）——cmd.exe 会在首个 \n 截断 argv
    const envelope = "规则:\n- 回复用中文\n- 引号 \"hi\" & 符号\n第二段内容";

    const pending = adapter.deliver(member, envelope, "queue");
    playFixture(spawn);
    await pending;

    expect(spawn.calls).toHaveLength(1);
    expect(spawn.calls[0]!.file).toBe(CODEX_CMD);
    expect(spawn.calls[0]!.args).toEqual(["exec", "--json", "-"]);
    expect(spawn.calls[0]!.args).not.toContain("resume");
    // 多行信封绝不进 argv —— 本机 codex 是 .cmd shim，cmd.exe 会截断
    expect(spawn.calls[0]!.args.some((a) => a.includes("\n"))).toBe(false);
    // 逐字节完整：单次 stdin 写入 = 整条信封，随后 stdin 关闭
    expect(spawn.stdinWrites()).toEqual([envelope]);
    expect(spawn.stdinEnded()).toBe(true);
    // 会话 ID 捕获：thread.started.thread_id → 成员花名册记录
    expect(member.sessionId).toBe(THREAD_ID);
  });

  it("二次投递：argv 为 exec --json resume <sid> -（续写同一 thread）", async () => {
    const { adapter, member, spawn } = setup();

    const first = adapter.deliver(member, "第一次信封", "queue");
    playFixture(spawn);
    await first;

    const second = adapter.deliver(member, "第二次信封", "queue");
    playFixture(spawn);
    await second;

    expect(spawn.calls).toHaveLength(2);
    expect(spawn.calls[1]!.args).toEqual([
      "exec",
      "--json",
      "resume",
      THREAD_ID,
      "-",
    ]);
    expect(spawn.calls[1]!.args.some((a) => a.includes("\n"))).toBe(false);
    expect(spawn.stdinWrites()).toEqual(["第二次信封"]);
    expect(spawn.stdinEnded()).toBe(true);
  });

  it("fixture 播完触发恰好 1 次 onReply（取末条 agent_message 的 text），噪声行不告警", async () => {
    const { adapter, member, replies, notices, spawn } = setup();

    const pending = adapter.deliver(member, "信封", "queue");
    playFixture(spawn);
    await pending;

    expect(replies).toHaveLength(1);
    expect(replies[0]).toEqual(["codex", FINAL_TEXT]);
    expect(notices).toHaveLength(0); // 头注释/非 JSON 行按 dsh 先例静默忽略
    expect(member.sessionId).toBe(THREAD_ID);
  });

  it("无法解析的 { 行 → warn 告警、不崩、投递照常完成", async () => {
    const { adapter, member, replies, notices, spawn } = setup();

    const pending = adapter.deliver(member, "信封", "queue");
    spawn.emitStdout('{"type":"thread.started","thread_id":"t-1"}\n');
    spawn.emitStdout('{"type":"turn.completed"'); // 无换行且被截断的畸形行
    spawn.emitClose(0);
    await pending;

    expect(notices.some((t) => t.includes("无法解析"))).toBe(true);
    expect(member.sessionId).toBe("t-1"); // 已到手的 session id 不丢
    expect(replies).toHaveLength(0); // 无终态事件 → 不误回复
    expect(notices.some((t) => t.includes("未产生"))).toBe(true);
  });

  it("turn.failed → warn 告警 + 恰好 1 次空文本 onReply（dsh 错误 final 先例）", async () => {
    const { adapter, member, replies, notices, spawn } = setup();

    const pending = adapter.deliver(member, "信封", "queue");
    spawn.emitStdout(
      '{"type":"thread.started","thread_id":"t-1"}\n' +
        '{"type":"turn.started"}\n' +
        '{"type":"turn.failed","error":{"message":"quota exhausted"}}\n',
    );
    spawn.emitClose(1);
    await pending;

    expect(notices.some((t) => t.includes("quota exhausted"))).toBe(true);
    expect(replies).toEqual([["codex", ""]]); // 空文本仍回复 + 告警，与 dsh 一致
    expect(member.sessionId).toBe("t-1");
  });

  it("error 事件 → warn 告警 + 终态空回复，不崩", async () => {
    const { adapter, member, replies, notices, spawn } = setup();

    const pending = adapter.deliver(member, "信封", "queue");
    spawn.emitStdout(
      '{"type":"thread.started","thread_id":"t-1"}\n' +
        '{"type":"turn.completed","usage":{"input_tokens":1,"cached_input_tokens":0,"output_tokens":1,"reasoning_output_tokens":0}}\n' +
        '{"type":"error","message":"stream disconnected"}\n',
    );
    spawn.emitClose(1);
    await pending;

    expect(notices.some((t) => t.includes("stream disconnected"))).toBe(true);
    expect(replies).toEqual([["codex", ""]]); // 终态存在 → 空文本也回复（dsh 先例）
  });

  it("无终态事件（退出但没跑 turn）→ 告警未回复，session id 仍捕获", async () => {
    const { adapter, member, replies, notices, spawn } = setup();

    const pending = adapter.deliver(member, "信封", "queue");
    spawn.emitStdout('{"type":"thread.started","thread_id":"t-1"}\n');
    spawn.emitClose(0);
    await pending;

    expect(notices.some((t) => t.includes("未产生 agent 消息事件"))).toBe(true);
    expect(replies).toHaveLength(0);
    expect(member.sessionId).toBe("t-1");
  });

  it("空文本 agent_message + turn.completed → 恰好 1 次空回复（dsh 先例）", async () => {
    const { adapter, member, replies, notices, spawn } = setup();

    const pending = adapter.deliver(member, "信封", "queue");
    spawn.emitStdout(
      '{"type":"thread.started","thread_id":"t-1"}\n' +
        '{"type":"turn.started"}\n' +
        '{"type":"item.completed","item":{"id":"item_0","type":"agent_message","text":""}}\n' +
        '{"type":"turn.completed","usage":{"input_tokens":1,"cached_input_tokens":0,"output_tokens":1,"reasoning_output_tokens":0}}\n',
    );
    spawn.emitClose(0);
    await pending;

    expect(replies).toEqual([["codex", ""]]);
    expect(notices).toHaveLength(0); // 无错误 → 只回复不告警（同 dsh）
  });

  it("超时（timeoutMs=10）：树杀走注入 seam、onNotice 告警、投递不挂起", async () => {
    const spawn = createFakeSpawn({ hang: true });
    const killTree = vi.fn();
    const { adapter, member, notices, replies } = setup({
      timeoutMs: 10,
      spawn,
      killTree,
    });

    await adapter.deliver(member, "信封", "queue"); // 不设超时将永远不返回

    expect(killTree).toHaveBeenCalledTimes(1);
    expect(killTree).toHaveBeenCalledWith(FAKE_PID);
    expect(notices.some((t) => t.includes("超时"))).toBe(true);
    expect(replies).toHaveLength(0);
  });
});

describe("CodexAdapter.setModel（-m 切换）", () => {
  it("未切换时 argv 无 -m（回归：与既有断言逐字节全等）", async () => {
    const { adapter, member, spawn } = setup();

    const first = adapter.deliver(member, "第一次信封", "queue");
    playFixture(spawn);
    await first;
    expect(spawn.calls[0]!.args).toEqual(["exec", "--json", "-"]);
    expect(spawn.calls[0]!.args).not.toContain("-m");

    const second = adapter.deliver(member, "第二次信封", "queue");
    playFixture(spawn);
    await second;
    expect(spawn.calls[1]!.args).toEqual([
      "exec",
      "--json",
      "resume",
      THREAD_ID,
      "-",
    ]);
    expect(spawn.calls[1]!.args).not.toContain("-m");
  });

  it("setModel 后 argv 带 -m <modelID> 且不含 provider 前缀", async () => {
    const { adapter, member, spawn } = setup();
    adapter.setModel(member, { providerID: "openai", modelID: "gpt-5-codex" });

    // 无会话：-m 插在 "-" 之前
    const first = adapter.deliver(member, "第一次信封", "queue");
    playFixture(spawn);
    await first;
    expect(spawn.calls[0]!.args).toEqual([
      "exec",
      "--json",
      "-m",
      "gpt-5-codex",
      "-",
    ]);
    expect(spawn.calls[0]!.args.join(" ")).not.toContain("openai/");

    // 有 sessionId（首轮已回写）：resume 形态，-m 仍在 "-" 之前
    const second = adapter.deliver(member, "第二次信封", "queue");
    playFixture(spawn);
    await second;
    expect(spawn.calls[1]!.args).toEqual([
      "exec",
      "--json",
      "resume",
      THREAD_ID,
      "-m",
      "gpt-5-codex",
      "-",
    ]);
    expect(spawn.calls[1]!.args.join(" ")).not.toContain("openai/");
  });

  it("setModel(null) → argv 不再带 -m", async () => {
    const { adapter, member, spawn } = setup();
    adapter.setModel(member, { providerID: "openai", modelID: "gpt-5-codex" });

    const first = adapter.deliver(member, "第一次信封", "queue");
    playFixture(spawn);
    await first;
    expect(spawn.calls[0]!.args).toContain("-m");

    adapter.setModel(member, null);
    const second = adapter.deliver(member, "第二次信封", "queue");
    playFixture(spawn);
    await second;
    expect(spawn.calls[1]!.args).not.toContain("-m");
    expect(spawn.calls[1]!.args).toEqual([
      "exec",
      "--json",
      "resume",
      THREAD_ID,
      "-",
    ]);
  });
});
