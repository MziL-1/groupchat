import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Member, ModelRef } from "../types.js";
import type { GroupAdapter } from "./adapter.js";
import { spawnCli, type KillTreeFn, type SpawnFn } from "./cli.js";

/** Default per-delivery kill deadline: LLM turns are slow, but bounded. */
const DEFAULT_TIMEOUT_MS = 120_000;

/** patch 文件序号（模块级）：同一 pid 内保证每次切换拿到不冲突的新路径。 */
let patchSeq = 0;

export interface DshAdapterOptions {
  /** `cfg.commands.dsh` — the dsh launcher path (a `.cmd` on Windows). */
  dsh: string;
  /**
   * `cfg.commands.dshArgs` — 排在 `headless` 与（切换过模型时的）
   * `--patch <file>` 之后：实际顺序为 `headless` → `--patch <file>`
   * （切换时）→ `dshArgs`。
   */
  dshArgs?: string[];
  /** Per-delivery kill deadline; defaults to 120 s. */
  timeoutMs?: number;
  onNotice: (text: string) => void;
  /** Spawn seam — tests inject a fake; production uses the real spawn. */
  spawnFn?: SpawnFn;
  /** Tree-kill seam for the win32 timeout path; defaults to `taskkill /T /F`. */
  killTree?: KillTreeFn;
}

/** Parse one NDJSON event line; non-JSON diagnostics (stderr) return null. */
function parseEvent(line: string): Record<string, unknown> | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    const value: unknown = JSON.parse(trimmed);
    if (typeof value === "object" && value !== null) {
      return value as Record<string, unknown>;
    }
  } catch {
    // not an event line — stderr noise is ignored
  }
  return null;
}

/** Extract `reason.error.message` from a failed `final` event. */
function errorMessage(reason: unknown): string | null {
  if (typeof reason !== "object" || reason === null) return null;
  const error = (reason as { kind?: unknown; error?: { message?: unknown } })
    .error;
  if (!error || typeof error.message !== "string" || error.message.length === 0) {
    return null;
  }
  return error.message;
}

/**
 * DeepSeek Harness adapter — the CLI-backed `GroupAdapter`.
 *
 * One `dsh headless` subprocess per delivery
 * (`headless [--patch <file>] [dshArgs…] --json [--session-id <sid>] --approval-policy never -`
 * — `--patch` 是紧跟 profile 名的 launcher 标志，仅在运行时切过模型后出现):
 * the task argument is the literal `-` (dsh reads the task from stdin, per
 * `dsh headless --help`) and the full multi-line envelope is written to the
 * child's stdin, then stdin closed — argv cannot carry it, because `cmd.exe`
 * truncates an argument at the first embedded newline and the envelope is
 * always multi-line (rules + history).
 *
 * The first delivery has no `--session-id`; every later delivery resumes the
 * session whose id the `session`/`final` events reported — written back into
 * `member.sessionId`, which is the roster record the hub passes in, so the
 * next turn picks it up.
 *
 * When the process finishes, the last `final` event's `text` is the agent's
 * answer and triggers exactly one `onReply` (an error `final` still replies —
 * its `text` is simply empty — but the failure also surfaces via `onNotice`).
 * A timeout kills the subprocess and warns instead, so the hub never hangs.
 */
export class DshAdapter implements GroupAdapter {
  private readonly dsh: string;
  private readonly dshArgs: string[];
  private readonly timeoutMs: number;
  private readonly onNotice: (text: string) => void;
  private readonly spawnFn?: SpawnFn;
  private readonly killTree?: KillTreeFn;
  private cb: ((memberName: string, text: string) => void) | null = null;
  /** 当前钉模 patch 文件（可空 = 回配置/工具默认；`setModel` 可变改写）。 */
  private patchPath?: string;

  constructor(opts: DshAdapterOptions) {
    this.dsh = opts.dsh;
    this.dshArgs = opts.dshArgs ?? [];
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.onNotice = opts.onNotice;
    this.spawnFn = opts.spawnFn;
    this.killTree = opts.killTree;
  }

  /** Hub calls this on attach; dsh runs per delivery, nothing to boot. */
  async start(): Promise<void> {}

  /** Hub calls this on detach; no persistent session to tear down. */
  async stop(): Promise<void> {}

  onReply(cb: (memberName: string, text: string) => void): void {
    this.cb = cb;
  }

  /**
   * 运行时切换该成员下一条投递所用模型：写出单条 id-targeted 的
   * YAML patch（非 insert 条目按 id 定位 `agent-default-model`、
   * config 整体替换；标量用 `JSON.stringify` 输出双引号转义字符串），
   * 存入 `patchPath`，`deliver` 再以 `--patch` 挂到 headless 上。
   * 只改内部状态、不立即生效——实际钉模发生在下一条投递；
   * `model` 为 `null` 时清 `patchPath`、回到配置/工具默认模型。
   * 写失败绝不能抛进 hub（hub 会把异常直推面板）：走 `onNotice`
   * 告警并把 `patchPath` 清为未设置——首次切换失败即无 patch 可用，
   * 重复切换失败则连同此前有效的 patch 一起丢弃、回退到默认模型
   * （不引用可能残缺的文件）。
   */
  setModel(member: Member, model: ModelRef | null): void {
    if (model === null) {
      this.patchPath = undefined;
      return;
    }
    const safe = member.name.replace(/[^A-Za-z0-9_-]/g, "_");
    const path = join(
      tmpdir(),
      `groupchat-${safe}-${process.pid}-${++patchSeq}.yml`,
    );
    // patch 内容只含 provider/model 字符串，绝不落任何密钥。
    const yaml =
      "- id: agent-default-model\n" +
      "  config:\n" +
      `    provider: ${JSON.stringify(model.providerID)}\n` +
      `    model: ${JSON.stringify(model.modelID)}\n`;
    try {
      writeFileSync(path, yaml);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.onNotice(`dsh 模型 patch 写入失败（${member.name}）: ${msg}`);
      this.patchPath = undefined;
      return;
    }
    this.patchPath = path;
  }

  async deliver(
    member: Member,
    envelope: string,
    _mode: "queue" | "steer",
  ): Promise<void> {
    // `-` = task text comes from stdin (documented in `dsh headless --help`);
    // the envelope rides stdin below because cmd.exe would truncate a
    // multi-line argument at its first newline. `--patch` is a launcher
    // flag and must sit immediately after the profile name `headless`.
    const args = ["headless"];
    if (this.patchPath) args.push("--patch", this.patchPath);
    args.push(...this.dshArgs, "--json");
    if (member.sessionId) args.push("--session-id", member.sessionId);
    args.push("--approval-policy", "never", "-");

    // Collected, not narrowed live: the lines arrive from the spawn seam's
    // callbacks while `spawnCli` is still running.
    const events: Array<Record<string, unknown>> = [];

    const result = await spawnCli(
      this.dsh,
      args,
      {
        timeoutMs: this.timeoutMs,
        stdin: envelope,
        killTree: this.killTree,
        onLine: (line) => {
          const event = parseEvent(line);
          if (event) events.push(event);
        },
      },
      this.spawnFn,
    );

    // Session id → roster record, so the next delivery resumes this session.
    for (const event of events) {
      const sid = event.sessionId;
      if (typeof sid === "string" && sid.length > 0) member.sessionId = sid;
    }

    if (result.timedOut) {
      this.onNotice(
        `dsh 超时（${this.timeoutMs}ms），已终止投递给 ${member.name}`,
      );
      return;
    }

    const finals = events.filter((event) => event.type === "final");
    const final = finals[finals.length - 1];
    if (!final) {
      this.onNotice(
        `dsh 未产生 final 事件（退出码 ${result.code}），${member.name} 未回复`,
      );
      return;
    }

    const error = errorMessage(final.reason);
    if (error) this.onNotice(`dsh 运行异常（${member.name}）: ${error}`);

    const text = typeof final.text === "string" ? final.text : "";
    this.cb?.(member.name, text);
  }
}
