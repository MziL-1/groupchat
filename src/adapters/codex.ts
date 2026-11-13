import type { Member, ModelRef } from "../types.js";
import type { GroupAdapter } from "./adapter.js";
import { spawnCli, type KillTreeFn, type SpawnFn } from "./cli.js";

/** Default per-delivery kill deadline: LLM turns are slow, but bounded. */
const DEFAULT_TIMEOUT_MS = 120_000;

export interface CodexAdapterOptions {
  /** `cfg.commands.codex` — the codex launcher (a `.cmd` npm shim on Windows). */
  codex: string;
  /** Per-delivery kill deadline; defaults to 120 s. */
  timeoutMs?: number;
  onNotice: (text: string) => void;
  /** Spawn seam — tests inject a fake; production uses the real spawn. */
  spawnFn?: SpawnFn;
  /** Tree-kill seam for the win32 timeout path; defaults to `taskkill /T /F`. */
  killTree?: KillTreeFn;
}

/**
 * Codex adapter — fixture-tested only, pending live verification
 * (`[BLOCKED]`: 真机 spike 等 codex 额度恢复后补做，格式假设见
 * `test/fixtures/codex-basic.ndjson` 头注释).
 *
 * Public `codex exec --json` JSONL format (grounded in the official
 * `docs/exec.md` event list and `codex-rs/exec/src/exec_events.rs`):
 * `thread.started` carries `thread_id` (the resume key), `item.completed`
 * with `item.type === "agent_message"` carries the reply `text`, and the turn
 * terminates with `turn.completed` or `turn.failed` (`error.message`).
 *
 * One subprocess per delivery, via Task 8's `spawnCli`
 * (`codex exec --json -` first, `codex exec --json resume <sid> -` later):
 * the envelope rides stdin because `codex` on this machine is an npm `.cmd`
 * shim — `cmd.exe` truncates an `/c` command line at the first embedded
 * newline, and the envelope is always multi-line (rules + history). `-` is
 * codex's documented "read the prompt from stdin" marker (same trick as
 * dsh's task argument).
 *
 * The `thread_id` is written back into `member.sessionId` (the roster record
 * the hub passes in) so the next turn resumes that thread. When the process
 * finishes, exactly one `onReply` fires with the last agent message's text —
 * a terminal turn with no/empty message still replies with empty text (the
 * dsh precedent), while a run that never reached a terminal turn only warns.
 * A timeout kills the subprocess and warns instead, so the hub never hangs.
 */
export class CodexAdapter implements GroupAdapter {
  private readonly codex: string;
  private readonly timeoutMs: number;
  private readonly onNotice: (text: string) => void;
  private readonly spawnFn?: SpawnFn;
  private readonly killTree?: KillTreeFn;
  private cb: ((memberName: string, text: string) => void) | null = null;
  /** 当前钉模目标（只存裸 modelID；可空 = 回 codex 配置默认，`setModel` 可变改写）。 */
  private modelId?: string;

  constructor(opts: CodexAdapterOptions) {
    this.codex = opts.codex;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.onNotice = opts.onNotice;
    this.spawnFn = opts.spawnFn;
    this.killTree = opts.killTree;
  }

  /** Hub calls this on attach; codex runs per delivery, nothing to boot. */
  async start(): Promise<void> {}

  /** Hub calls this on detach; no persistent session to tear down. */
  async stop(): Promise<void> {}

  onReply(cb: (memberName: string, text: string) => void): void {
    this.cb = cb;
  }

  /**
   * 运行时切换该成员下一条投递所用模型：只存 **裸 `modelID`**——本机
   * `codex exec --help` 与 `codex exec resume --help` 均确认
   * `-m, --model <MODEL>`（“Model the agent should use”），codex 的模型
   * 引用是裸 slug（如 `gpt-5-codex`），provider 由 codex 自身 `config.toml`
   * 决定，故丢弃 provider 段（真机恢复后复验，若需全串透传是一行改动）。
   * 只改内部状态、不立即生效——实际 `-m` 挂载发生在下一条投递；
   * `model` 为 `null` 时清 `modelId`、回到 codex 配置默认模型。
   */
  setModel(_member: Member, model: ModelRef | null): void {
    this.modelId = model?.modelID;
  }

  async deliver(
    member: Member,
    envelope: string,
    _mode: "queue" | "steer",
  ): Promise<void> {
    // `-` = prompt is read from stdin (documented in `codex exec --help`);
    // the envelope rides stdin below because codex launches through a
    // `.cmd` shim → cmd.exe would truncate a multi-line argument.
    const args = ["exec", "--json"];
    if (member.sessionId) args.push("resume", member.sessionId);
    // 钉模只传裸 modelID（见 setModel 注释：provider 段由 codex config.toml
    // 决定，依据本机 `codex exec --help`）；`codex exec` 与 `codex exec
    // resume` 均接受 `-m`，须插在 prompt 标记 "-" 之前。
    if (this.modelId) args.push("-m", this.modelId);
    args.push("-");

    // Collected, not narrowed live: the lines arrive from the spawn seam's
    // callbacks while `spawnCli` is still running.
    const events: Array<Record<string, unknown>> = [];
    const malformed: string[] = [];

    const result = await spawnCli(
      this.codex,
      args,
      {
        timeoutMs: this.timeoutMs,
        stdin: envelope,
        killTree: this.killTree,
        onLine: (line) => {
          const trimmed = line.trim();
          // Non-JSON lines are stderr diagnostics — ignored, dsh precedent.
          if (!trimmed.startsWith("{")) return;
          try {
            const value: unknown = JSON.parse(trimmed);
            if (typeof value === "object" && value !== null) {
              events.push(value as Record<string, unknown>);
              return;
            }
          } catch {
            // fall through — JSON-shaped but unparseable is worth a warning
          }
          malformed.push(trimmed);
        },
      },
      this.spawnFn,
    );

    // Thread id → roster record, so the next delivery resumes this thread.
    for (const event of events) {
      const tid = event.thread_id;
      if (typeof tid === "string" && tid.length > 0) member.sessionId = tid;
    }

    if (result.timedOut) {
      this.onNotice(
        `codex 超时（${this.timeoutMs}ms），已终止投递给 ${member.name}`,
      );
      return;
    }

    for (const line of malformed) {
      this.onNotice(`codex 无法解析的事件行（${member.name}）: ${line}`);
    }

    const message = (event: Record<string, unknown>): string | null => {
      const raw =
        event.type === "error"
          ? event.message // ThreadErrorEvent: {message}
          : event.type === "turn.failed"
            ? (event.error as { message?: unknown } | undefined)?.message
            : undefined;
      return typeof raw === "string" && raw.length > 0 ? raw : null;
    };
    for (const event of events) {
      const error = message(event);
      if (error) this.onNotice(`codex 运行异常（${member.name}）: ${error}`);
    }

    const terminal = events.some(
      (event) =>
        event.type === "turn.completed" || event.type === "turn.failed",
    );
    if (!terminal) {
      this.onNotice(
        `codex 未产生 agent 消息事件（退出码 ${result.code}），${member.name} 未回复`,
      );
      return;
    }

    // Exactly one reply: the last completed agent message (or empty text,
    // dsh precedent — a terminal turn with no message still answers).
    let text = "";
    for (const event of events) {
      if (event.type !== "item.completed") continue;
      const item = event.item;
      if (typeof item !== "object" || item === null) continue;
      if ((item as { type?: unknown }).type !== "agent_message") continue;
      const body = (item as { text?: unknown }).text;
      if (typeof body === "string") text = body;
    }
    this.cb?.(member.name, text);
  }
}
