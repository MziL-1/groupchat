import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { buildEnvelope } from "../src/addressing";
import { cmdInvocation, spawnCli, type KillTreeFn, type SpawnFn } from "../src/adapters/cli";
import { DshAdapter } from "../src/adapters/dsh";
import { History, type GroupMessage } from "../src/history";
import { Hub } from "../src/hub";
import { RoundBudget } from "../src/rounds";
import type { GroupConfig, Member } from "../src/types";

/** 真机 spike 捕获的 dsh --json 事件流（含最后一行 stderr 诊断）。 */
const FIXTURE = readFileSync(
  new URL("./fixtures/dsh-basic.ndjson", import.meta.url),
  "utf8",
)
  .split(/\r?\n/)
  .filter((line) => line.length > 0);

const NDJSON_LINES = FIXTURE.filter((line) => line.startsWith("{"));
const STDERR_LINES = FIXTURE.filter((line) => !line.startsWith("{"));

const SESSION_ID = "session-1abe2830-cffa-425e-b0ce-91a658f5fba5";
const DSH_CMD = "E:\\DeepSeek Harness\\resources\\runtime\\cli\\bin\\dsh.cmd";

/** 假子进程的 pid；超时路径的树杀断言以它为参数匹配。 */
const FAKE_PID = 424242;

/**
 * 在 `fn` 期间把 `process.platform` 强制成 `p`，结束后恢复原描述符。
 * `platform` 是可配置的数据属性（无 getter），故用 defineProperty ——
 * `vi.spyOn(process, "platform", "get")` 对数据属性无效。
 */
async function withPlatform<T>(p: NodeJS.Platform, fn: () => Promise<T>): Promise<T> {
  const original = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...original, value: p });
  try {
    return await fn();
  } finally {
    Object.defineProperty(process, "platform", original);
  }
}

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
 * 关闭进程——完全确定性，无真实子进程。`hang` 模式下 kill() 不会
 * 让进程退出，只有 spawnCli 自身的超时逻辑能解围。stdin 是真
 * EventEmitter（无监听的 'error' 会像真实流一样抛出），`stdinError`
 * 模拟进程已死时的 EPIPE（同步抛 / 异步 emit）。
 */
function createFakeSpawn(
  opts: { hang?: boolean; stdinError?: "sync" | "async" } = {},
): FakeSpawn {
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
        if (opts.stdinError === "sync") {
          throw new Error("EPIPE: write after child exit");
        }
        stdinWrites.push(chunk.toString());
        return true;
      },
      end(): void {
        stdinEnded = true;
        if (opts.stdinError === "async") {
          queueMicrotask(() =>
            stdinEmitter.emit("error", new Error("EPIPE: write after child exit")),
          );
        }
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

/** 按真机捕获的形态回放：NDJSON 走 stdout、诊断行走 stderr、退出码 1。 */
function playFixture(fake: FakeSpawn): void {
  fake.emitStdout(NDJSON_LINES.join("\n") + "\n");
  fake.emitStderr(STDERR_LINES.join("\n") + "\n");
  fake.emitClose(1);
}

function setup(opts: {
  dshArgs?: string[];
  timeoutMs?: number;
  spawn?: FakeSpawn;
  /** 注入树杀 seam：单测绝不触发真实 taskkill。 */
  killTree?: KillTreeFn;
} = {}) {
  const spawn = opts.spawn ?? createFakeSpawn();
  const notices: string[] = [];
  const replies: Array<[string, string]> = [];
  const adapter = new DshAdapter({
    dsh: DSH_CMD,
    dshArgs: opts.dshArgs ?? [],
    timeoutMs: opts.timeoutMs ?? 60_000,
    onNotice: (text) => notices.push(text),
    spawnFn: spawn.spawnFn,
    killTree: opts.killTree,
  });
  adapter.onReply((name, text) => replies.push([name, text]));
  const member: Member = { name: "dsh", type: "dsh" };
  return { adapter, member, notices, replies, spawn };
}

describe("DshAdapter.deliver", () => {
  it("首次投递：模板无 --session-id，信封走 stdin，argv 只含字面量 '-'", async () => {
    const { adapter, member, spawn } = setup();

    const pending = adapter.deliver(member, "群聊信封内容", "queue");
    playFixture(spawn);
    await pending;

    expect(spawn.calls).toHaveLength(1);
    expect(spawn.calls[0]!.file).toBe(DSH_CMD);
    expect(spawn.calls[0]!.args).toEqual([
      "headless",
      "--json",
      "--approval-policy",
      "never",
      "-",
    ]);
    expect(spawn.calls[0]!.args).not.toContain("--session-id");
    // 多行信封绝不进 argv —— cmd.exe 会在第一个换行处截断
    expect(spawn.calls[0]!.args.some((a) => a.includes("\n"))).toBe(false);
    expect(member.sessionId).toBe(SESSION_ID);
    expect(spawn.stdinWrites()).toEqual(["群聊信封内容"]);
    expect(spawn.stdinEnded()).toBe(true);
  });

  it("二次投递：参数含 --session-id <sid>（续写同一会话）", async () => {
    const { adapter, member, spawn } = setup();

    const first = adapter.deliver(member, "第一次信封", "queue");
    playFixture(spawn);
    await first;

    const second = adapter.deliver(member, "第二次信封", "queue");
    playFixture(spawn);
    await second;

    expect(spawn.calls).toHaveLength(2);
    expect(spawn.calls[1]!.args).toEqual([
      "headless",
      "--json",
      "--session-id",
      SESSION_ID,
      "--approval-policy",
      "never",
      "-",
    ]);
    expect(spawn.calls[1]!.args.some((a) => a.includes("\n"))).toBe(false);
  });

  it("cfg.commands.dshArgs 附加在 headless 之后", async () => {
    const { adapter, member, spawn } = setup({
      dshArgs: ["--add-dir", "E:\\repo"],
    });

    const pending = adapter.deliver(member, "信封", "queue");
    playFixture(spawn);
    await pending;

    expect(spawn.calls[0]!.args).toEqual([
      "headless",
      "--add-dir",
      "E:\\repo",
      "--json",
      "--approval-policy",
      "never",
      "-",
    ]);
  });

  it("信封经 stdin 送达：多行信封（含规则行）逐字节完整，argv 无换行", async () => {
    const { adapter, member, spawn } = setup();
    const messages: GroupMessage[] = [
      {
        id: "m1",
        ts: 1,
        from: "you",
        to: ["dsh"],
        text: 'he said "hi" & more',
        kind: "human",
        round: 1,
      },
    ];
    const config: GroupConfig = {
      maxTurns: 5,
      contextHistoryCount: 10,
      members: [member, { name: "you", type: "human" }],
      opencode: { baseUrl: "http://127.0.0.1:4096" },
      commands: { codex: "codex", dsh: DSH_CMD, dshArgs: [] },
    };
    const envelope = buildEnvelope("dsh", "you", messages, config);
    expect(envelope.split("\n").length).toBeGreaterThan(5); // 真·多行
    expect(envelope).toContain("规则:");

    const pending = adapter.deliver(member, envelope, "queue");
    playFixture(spawn);
    await pending;

    const argv = spawn.calls[0]!.args;
    expect(argv[argv.length - 1]).toBe("-");
    expect(argv.some((a) => a.includes("\n"))).toBe(false);
    // 逐字节完整：单次写入 = 整条信封，随后 stdin 关闭
    expect(spawn.stdinWrites()).toEqual([envelope]);
    expect(spawn.stdinEnded()).toBe(true);
  });

  it("进程已死时 stdin 同步 EPIPE —— 被吞掉，投递照常完成", async () => {
    const spawn = createFakeSpawn({ stdinError: "sync" });
    const { adapter, member, replies } = setup({ spawn });

    const pending = adapter.deliver(member, "信封", "queue");
    playFixture(spawn);
    await pending;

    expect(replies).toHaveLength(1);
  });

  it("stdin 异步 EPIPE 事件被吞掉（无监听的 'error' 会炸，故此为真验证）", async () => {
    const spawn = createFakeSpawn({ stdinError: "async" });
    const { adapter, member, replies } = setup({ spawn });

    const pending = adapter.deliver(member, "信封", "queue");
    playFixture(spawn);
    await pending;
    await new Promise((resolve) => setImmediate(resolve)); // 让 error 微任务真正执行

    expect(replies).toHaveLength(1);
  });

  it("fixture 播完触发恰好 1 次 onReply（取 final.text）", async () => {
    const { adapter, member, replies, notices, spawn } = setup();

    const pending = adapter.deliver(member, "信封", "queue");
    playFixture(spawn);
    await pending;

    expect(replies).toHaveLength(1);
    expect(replies[0]).toEqual(["dsh", ""]);
    // 失败的 final（MISSING_CREDENTIAL）不吞：以 warn 形式浮出
    expect(notices.some((t) => t.includes("no API key"))).toBe(true);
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

  it("hub 不挂起：超时投递后 hub.notice 出现告警", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dsh-hub-"));
    try {
      const spawn = createFakeSpawn({ hang: true });
      const member: Member = { name: "dsh", type: "dsh" };
      const you: Member = { name: "you", type: "human" };
      // onNotice 路由与 src/index.ts 的接线一致：直达 hub.notice
      let hub!: Hub;
      const adapter = new DshAdapter({
        dsh: DSH_CMD,
        timeoutMs: 10,
        spawnFn: spawn.spawnFn,
        killTree: () => {}, // 单测不触发真实 taskkill
        onNotice: (text) => hub.notice.push({ level: "warn", text }),
      });
      const config: GroupConfig = {
        maxTurns: 5,
        contextHistoryCount: 10,
        members: [member, you],
        opencode: { baseUrl: "http://127.0.0.1:4096" },
        commands: { codex: "codex", dsh: DSH_CMD, dshArgs: [] },
      };
      hub = new Hub(
        config,
        { [member.name]: adapter },
        new History(join(dir, "history.jsonl")),
        new RoundBudget(5),
      );

      hub.humanSay("@dsh ping");

      await vi.waitFor(
        () =>
          expect(
            hub.notice.some((n) => n.text.includes("超时")),
          ).toBe(true),
        { timeout: 2000 },
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/**
 * 本进程在 tmpdir 生成的 `groupchat-<清洗名>-<pid>-*.yml` patch 文件
 * （文件名含 pid，绝不误伤其他进程/用户的文件）。
 */
function listPatchFiles(safeName: string): string[] {
  const prefix = `groupchat-${safeName}-${process.pid}-`;
  return readdirSync(tmpdir())
    .filter((f) => f.startsWith(prefix) && f.endsWith(".yml"))
    .map((f) => join(tmpdir(), f));
}

describe("DshAdapter 运行时切模型（setModel → --patch overlay）", () => {
  const MODEL = { providerID: "deepseek-official", modelID: "deepseek-flash" };

  /** 差集法取本次 setModel 新建的 patch 文件（先于调用拍 before 快照）。 */
  function newPatchFile(safeName: string, before: string[]): string | null {
    const created = listPatchFiles(safeName).filter((p) => !before.includes(p));
    return created[created.length - 1] ?? null;
  }

  it("setModel 写 id-targeted patch 到 tmpdir", () => {
    const { adapter } = setup();
    const member: Member = { name: "oc-dsh", type: "dsh" };
    const before = listPatchFiles("oc-dsh");
    try {
      adapter.setModel(member, MODEL);

      const path = newPatchFile("oc-dsh", before);
      expect(path).not.toBeNull();
      expect(dirname(path!)).toBe(tmpdir());
      expect(path!.endsWith(".yml")).toBe(true);
      expect(path).toContain("oc-dsh"); // 清洗后的成员名进了文件名
      const content = readFileSync(path!, "utf8");
      expect(content).toContain("- id: agent-default-model");
      expect(content).toContain(JSON.stringify("deepseek-official"));
      expect(content).toContain(JSON.stringify("deepseek-flash"));
      // 只有 provider/model 字符串——不含任何密钥字段
      expect(content).not.toMatch(/key|token|secret|password|auth/i);
    } finally {
      for (const p of listPatchFiles("oc-dsh")) rmSync(p, { force: true });
    }
  });

  it("切换后投递 argv 带 --patch 且紧跟 headless", async () => {
    const { adapter, member, spawn } = setup();
    const before = listPatchFiles("dsh");
    try {
      adapter.setModel(member, MODEL);
      const patch = newPatchFile("dsh", before);
      expect(patch).not.toBeNull();

      const pending = adapter.deliver(member, "信封", "queue");
      playFixture(spawn);
      await pending;

      const args = spawn.calls[0]!.args;
      expect(args[0]).toBe("headless");
      expect(args[1]).toBe("--patch");
      expect(args[2]).toBe(patch);
      expect(args[2]!.endsWith(".yml")).toBe(true);
      expect(dirname(args[2]!)).toBe(tmpdir());
      expect(args).toContain("--json");
      expect(args[args.length - 1]).toBe("-");
      expect(args.indexOf("--json")).toBeGreaterThan(args.indexOf("--patch"));
      // 既有顺序不回归：--patch 之后 dshArgs/--json → --session-id… → 尾部 -
      expect(args).toEqual([
        "headless",
        "--patch",
        patch!,
        "--json",
        "--approval-policy",
        "never",
        "-",
      ]);
    } finally {
      for (const p of listPatchFiles("dsh")) rmSync(p, { force: true });
    }
  });

  it("未切换时 argv 无 --patch", async () => {
    const { adapter, member, spawn } = setup();

    const pending = adapter.deliver(member, "信封", "queue");
    playFixture(spawn);
    await pending;

    const args = spawn.calls[0]!.args;
    expect(args[0]).toBe("headless");
    expect(args).not.toContain("--patch");
    expect(args).toEqual([
      "headless",
      "--json",
      "--approval-policy",
      "never",
      "-",
    ]);
  });

  it("setModel(null) 回默认 → argv 不再带 --patch", async () => {
    const { adapter, member, spawn } = setup();
    const before = listPatchFiles("dsh");
    try {
      adapter.setModel(member, MODEL);
      expect(newPatchFile("dsh", before)).not.toBeNull();

      const first = adapter.deliver(member, "切换后信封", "queue");
      playFixture(spawn);
      await first;
      expect(spawn.calls[0]!.args).toContain("--patch");

      adapter.setModel(member, null); // 回配置/工具默认模型
      const second = adapter.deliver(member, "回默认信封", "queue");
      playFixture(spawn);
      await second;

      const args = spawn.calls[1]!.args;
      expect(args[0]).toBe("headless");
      expect(args).not.toContain("--patch");
      expect(args).toEqual([
        "headless",
        "--json",
        "--session-id",
        SESSION_ID,
        "--approval-policy",
        "never",
        "-",
      ]);
    } finally {
      for (const p of listPatchFiles("dsh")) rmSync(p, { force: true });
    }
  });

  it("setModel 写入失败不抛出：onNotice 告警且 patchPath 保持未设置", async () => {
    const { adapter, member, spawn, notices } = setup();
    // 把 os.tmpdir() 指到不存在的目录 → writeFileSync 同步 ENOENT（控制器裁定：
    // setModel 绝不把异常抛进 hub，失败走 onNotice 且不改 patchPath）
    const keys = ["TMPDIR", "TMP", "TEMP"] as const;
    const saved = keys.map((k) => process.env[k]);
    const ghost = join(tmpdir(), `groupchat-no-such-${process.pid}`);
    process.env.TMPDIR = ghost;
    process.env.TMP = ghost;
    process.env.TEMP = ghost;
    try {
      expect(() => adapter.setModel(member, MODEL)).not.toThrow();
      expect(
        notices.some((t) =>
          t.includes(`dsh 模型 patch 写入失败（${member.name}）`),
        ),
      ).toBe(true);
    } finally {
      keys.forEach((k, i) => {
        if (saved[i] === undefined) delete process.env[k];
        else process.env[k] = saved[i]!;
      });
    }

    // patchPath 未被写失败的路径污染 → 投递仍是无 --patch 的默认 argv
    const pending = adapter.deliver(member, "信封", "queue");
    playFixture(spawn);
    await pending;
    expect(spawn.calls[0]!.args[0]).toBe("headless");
    expect(spawn.calls[0]!.args).not.toContain("--patch");
  });
});

describe("spawnCli", () => {
  it("按行回调：跨块拼接、\\r 剥离、stderr 行、尾行冲刷", async () => {
    const fake = createFakeSpawn();
    const lines: string[] = [];

    const pending = spawnCli(
      DSH_CMD,
      ["headless"],
      { timeoutMs: 5_000, onLine: (line) => lines.push(line) },
      fake.spawnFn,
    );
    fake.emitStdout('{"type":"session","ses');
    fake.emitStdout('sionId":"x"}\r\n{"type":"final","te');
    fake.emitStdout('xt":"pong"}\n');
    fake.emitStderr("dsh: 诊断行\n");
    fake.emitStdout('{"type":"tail"'); // 无换行的尾行靠 close 冲刷
    fake.emitClose(0);

    const result = await pending;
    expect(result).toEqual({ code: 0, timedOut: false });
    expect(lines).toEqual([
      '{"type":"session","sessionId":"x"}',
      '{"type":"final","text":"pong"}',
      "dsh: 诊断行",
      '{"type":"tail"',
    ]);
  });

  it("超时：win32 走树杀（killTree(child.pid)），不再只 kill 包装层", async () => {
    const fake = createFakeSpawn({ hang: true });
    const killTree = vi.fn();

    await withPlatform("win32", () =>
      spawnCli(
        DSH_CMD,
        ["headless"],
        { timeoutMs: 10, onLine: () => {}, killTree },
        fake.spawnFn,
      ),
    );

    expect(killTree).toHaveBeenCalledTimes(1);
    expect(killTree).toHaveBeenCalledWith(FAKE_PID);
    expect(fake.wasKilled()).toBe(false); // 树杀接管，不再打直接子进程
  });

  it("超时：树杀抛异常也不炸——仍如期 resolve {code:-1, timedOut:true}", async () => {
    const fake = createFakeSpawn({ hang: true });
    const killTree = vi.fn(() => {
      throw new Error("taskkill exploded");
    });

    const result = await withPlatform("win32", () =>
      spawnCli(
        DSH_CMD,
        ["headless"],
        { timeoutMs: 10, onLine: () => {}, killTree },
        fake.spawnFn,
      ),
    );

    expect(result).toEqual({ code: -1, timedOut: true });
    expect(killTree).toHaveBeenCalledWith(FAKE_PID);
  });

  it("超时：非 win32 仍走普通 child.kill()，树杀 seam 不被调用", async () => {
    const fake = createFakeSpawn({ hang: true });
    const killTree = vi.fn();

    const result = await withPlatform("linux", () =>
      spawnCli(
        DSH_CMD,
        ["headless"],
        { timeoutMs: 10, onLine: () => {}, killTree },
        fake.spawnFn,
      ),
    );

    expect(result).toEqual({ code: -1, timedOut: true });
    expect(fake.wasKilled()).toBe(true);
    expect(killTree).not.toHaveBeenCalled();
  });
});

describe("cmdInvocation（真机 .cmd 启动路径）", () => {
  it.runIf(process.platform === "win32")(
    "win32 .cmd/.bat → cmd.exe /d /s /c，整条命令外层包引号、参数逐个 MSVCRT 引号",
    () => {
      const inv = cmdInvocation(DSH_CMD, [
        "headless",
        "--json",
        'he said "hi" & more',
      ]);

      expect(inv.file).toBe(process.env.ComSpec ?? "cmd.exe");
      expect(inv.args.slice(0, 3)).toEqual(["/d", "/s", "/c"]);
      expect(inv.options.windowsVerbatimArguments).toBe(true);
      expect(inv.args[3]).toBe(
        `""${DSH_CMD}" headless --json "he said \\"hi\\" & more""`,
      );
    },
  );

  it.runIf(process.platform === "win32")(
    "win32 裸命令名（如默认 codex，无 .exe 后缀）→ 也走 cmd.exe，让 PATHEXT 解析出 codex.cmd",
    () => {
      const inv = cmdInvocation("codex", ["exec", "--json", "-"]);

      expect(inv.file).toBe(process.env.ComSpec ?? "cmd.exe");
      expect(inv.args.slice(0, 3)).toEqual(["/d", "/s", "/c"]);
      expect(inv.options.windowsVerbatimArguments).toBe(true);
      expect(inv.args[3]).toBe('"codex exec --json -"');
    },
  );

  it.runIf(process.platform === "win32")(
    "win32 绝对 .exe 路径 / 已加引号的路径 → 保持原样不包装",
    () => {
      expect(cmdInvocation("C:\\tools\\run.exe", ["--flag"])).toEqual({
        file: "C:\\tools\\run.exe",
        args: ["--flag"],
        options: {},
      });
      expect(
        cmdInvocation('"C:\\Program Files\\run.exe"', ["--flag"]),
      ).toEqual({
        file: '"C:\\Program Files\\run.exe"',
        args: ["--flag"],
        options: {},
      });
    },
  );

  it("非 win32 平台：任何命令都直接透传（platform 为可注入的测试缝）", () => {
    expect(cmdInvocation("codex", ["exec", "--json", "-"], "linux")).toEqual({
      file: "codex",
      args: ["exec", "--json", "-"],
      options: {},
    });
    expect(cmdInvocation("dsh", ["headless"], "darwin")).toEqual({
      file: "dsh",
      args: ["headless"],
      options: {},
    });
  });

  it.runIf(process.platform === "win32")(
    "win32 相对路径但带 .exe → 直接透传",
    () => {
      expect(cmdInvocation("tools\\codex.exe", ["exec"])).toEqual({
        file: "tools\\codex.exe",
        args: ["exec"],
        options: {},
      });
    },
  );
});
