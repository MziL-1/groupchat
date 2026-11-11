import type { Member } from "../types.js";
import type { GroupAdapter } from "./adapter.js";
import { spawnCli, type KillTreeFn, type SpawnFn } from "./cli.js";

/** Default per-delivery kill deadline: LLM turns are slow, but bounded. */
const DEFAULT_TIMEOUT_MS = 120_000;

export interface DshAdapterOptions {
  /** `cfg.commands.dsh` — the dsh launcher path (a `.cmd` on Windows). */
  dsh: string;
  /** `cfg.commands.dshArgs` — appended right after `headless`. */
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
 * (`headless [dshArgs…] --json [--session-id <sid>] --approval-policy never -`):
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

  async deliver(
    member: Member,
    envelope: string,
    _mode: "queue" | "steer",
  ): Promise<void> {
    // `-` = task text comes from stdin (documented in `dsh headless --help`);
    // the envelope rides stdin below because cmd.exe would truncate a
    // multi-line argument at its first newline.
    const args = ["headless", ...this.dshArgs, "--json"];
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
