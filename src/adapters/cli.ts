import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";

export interface SpawnCliOptions {
  /** Kill deadline for the subprocess; expiry resolves `{timedOut: true}`. */
  timeoutMs: number;
  /** Called once per complete output line (stdout and stderr both feed it). */
  onLine: (l: string) => void;
  /**
   * Written verbatim to the child's stdin, then stdin is closed. The
   * transport for any payload with embedded newlines: `cmd.exe` truncates
   * an argument at the first `\n`, so multi-line text must never ride argv.
   */
  stdin?: string;
  /**
   * Tree-kill seam used on the win32 timeout path (tests inject a fake;
   * production defaults to `systemKillTree`). See `KillTreeFn`.
   */
  killTree?: KillTreeFn;
}

export interface SpawnCliResult {
  code: number;
  timedOut: boolean;
}

/**
 * Spawn seam: tests inject a fake, production uses `systemSpawn`.
 * Keeps the documented `spawnCli(cmd, args, opts)` call shape intact —
 * the fourth parameter is optional.
 */
export type SpawnFn = (file: string, args: string[]) => ChildProcess;

/**
 * Kill an entire process tree rooted at `pid`. On Windows `child.kill()`
 * only terminates the direct child — here `cmd.exe`, which merely wraps
 * the real process (a `.cmd` launcher spawns its payload as a *child* of
 * cmd.exe and waits on it). Without a tree kill the timed-out grandchild
 * is orphaned forever, holding the inherited stdout pipe so `close` never
 * fires. Implementations must be non-blocking and must not throw.
 */
export type KillTreeFn = (pid: number) => void;

/**
 * Production tree kill: `taskkill /pid <pid> /T /F` — `/T` walks the child
 * tree, `/F` force-terminates. Spawned detached from our stdio with an
 * `error` listener and `unref()`, so it can never write to the pipes we
 * read, never crash on a missing binary, and never keep the event loop (or
 * the settle) alive. Any synchronous `spawn` failure is swallowed here.
 */
const systemKillTree: KillTreeFn = (pid) => {
  try {
    const killer = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
      stdio: "ignore",
    });
    killer.on("error", () => {}); // taskkill absent/failed — nothing to do
    killer.unref();
  } catch {
    // spawn itself threw (e.g. bad pid) — the kill path must never throw
  }
};

/**
 * Format one argument for the `cmd.exe` command line. Flag/path/id-like
 * tokens (`headless`, `--json`, `E:\repo`) stay bare; anything else is
 * quoted and escaped per MSVCRT (CommandLineToArgvW) rules: embedded
 * quotes get a backslash after doubling the backslashes preceding them,
 * trailing backslashes are doubled so they cannot eat the closing quote.
 */
const BARE_SAFE = /^[A-Za-z0-9._:\\/-]+$/;

function cmdArg(arg: string): string {
  if (arg.length > 0 && BARE_SAFE.test(arg)) return arg;
  const escaped = arg
    .replace(/(\\*)"/g, (_m, backslashes: string) => backslashes + backslashes + '\\"')
    .replace(/(\\+)$/, (backslashes) => backslashes + backslashes);
  return `"${escaped}"`;
}

/**
 * Does `file` need the `cmd.exe` shim on `platform`?
 *
 * - `.cmd`/`.bat` launchers can never be spawned directly (Node refuses
 *   since the CVE-2024-27980 fix) → always shimmed.
 * - An explicit `.exe`/`.com`, a caller-quoted path, or an absolute path
 *   keeps the current behavior (CreateProcess resolves it itself).
 * - Everything else — a bare name (`codex`) or a relative path without an
 *   executable suffix — is routed through `cmd.exe`, which searches PATH
 *   and applies PATHEXT, so npm's `codex.cmd` is found. Without this,
 *   `spawn("codex")` appends `.exe` only → ENOENT, misreported later as
 *   a missing agent message (exit code -1). One mechanism in `cli.ts`
 *   covers codex, dsh, and any other bare command on Windows.
 */
function needsCmdShim(file: string, platform: NodeJS.Platform): boolean {
  if (platform !== "win32") return false;
  if (/\.(cmd|bat)$/i.test(file)) return true;
  if (file.length >= 2 && file.startsWith('"') && file.endsWith('"')) {
    return false; // the caller owns this quoting
  }
  if (/\.(exe|com)$/i.test(file)) return false;
  if (/^[A-Za-z]:[\\/]/.test(file) || /^[\\/]{2}/.test(file)) return false;
  return true;
}

/**
 * Build the real spawn invocation for `cmd`. On Windows everything that
 * `cmd.exe` should resolve (batch files, bare PATH names, relative
 * suffix-less paths — see `needsCmdShim`) runs through
 * `cmd.exe /d /s /c` with the whole command line as one outer-quoted
 * operand — file and every argument individually quoted. Verified against
 * the real `dsh.cmd` on this machine; everything else passes untouched.
 *
 * Arguments must stay single-line: `cmd.exe` truncates an `/c` command at
 * the first embedded newline. Multi-line payloads travel on stdin instead
 * (`SpawnCliOptions.stdin`) — see `DshAdapter`'s `-` task argument.
 *
 * `platform` defaults to the real one; tests inject it to cover non-win32
 * behavior on any host.
 */
export function cmdInvocation(
  file: string,
  args: string[],
  platform: NodeJS.Platform = process.platform,
): { file: string; args: string[]; options: SpawnOptions } {
  if (!needsCmdShim(file, platform)) {
    return { file, args, options: {} };
  }
  const command = [cmdArg(file), ...args.map(cmdArg)].join(" ");
  return {
    file: process.env.ComSpec ?? "cmd.exe",
    args: ["/d", "/s", "/c", `"${command}"`],
    options: { windowsVerbatimArguments: true },
  };
}

const systemSpawn: SpawnFn = (file, args) => {
  const inv = cmdInvocation(file, args);
  return spawn(inv.file, inv.args, inv.options);
};

/**
 * Generic subprocess wrapper: spawn `cmd` with `args`, stream stdout and
 * stderr to `opts.onLine` one line at a time (chunks are stitched across
 * `data` events, `\r` stripped, a trailing partial line flushed on close),
 * and resolve once the process exits. When `opts.stdin` is given it is
 * written verbatim and the child's stdin closed.
 *
 * A `timeoutMs` expiry kills the child and resolves
 * `{code: -1, timedOut: true}` immediately — it does not wait for a
 * `close` that may never come, so callers can never deadlock.
 */
export async function spawnCli(
  cmd: string,
  args: string[],
  opts: SpawnCliOptions,
  spawnFn: SpawnFn = systemSpawn,
): Promise<SpawnCliResult> {
  return new Promise<SpawnCliResult>((resolve) => {
    let settled = false;
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const streams = { stdout: "", stderr: "" };
    const killTree: KillTreeFn = opts.killTree ?? systemKillTree;

    const finish = (code: number): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      resolve({ code, timedOut });
    };

    /** Append a chunk and hand over every complete line it completes. */
    const feed = (stream: "stdout" | "stderr") => (chunk: Buffer | string) => {
      if (settled) return;
      streams[stream] += chunk.toString();
      let end = streams[stream].indexOf("\n");
      while (end !== -1) {
        const line = streams[stream].slice(0, end).replace(/\r$/, "");
        streams[stream] = streams[stream].slice(end + 1);
        if (line.length > 0) opts.onLine(line);
        end = streams[stream].indexOf("\n");
      }
    };

    let child: ChildProcess;
    try {
      child = spawnFn(cmd, args);
    } catch {
      finish(-1);
      return;
    }

    child.stdout?.on("data", feed("stdout"));
    child.stderr?.on("data", feed("stderr"));
    child.on("error", () => finish(-1));
    child.on("close", (code) => {
      if (!settled) {
        // flush the final unterminated line of each stream
        const tail = streams.stdout.replace(/\r$/, "");
        if (tail.length > 0) opts.onLine(tail);
        const tailErr = streams.stderr.replace(/\r$/, "");
        if (tailErr.length > 0) opts.onLine(tailErr);
      }
      finish(code ?? -1);
    });

    if (opts.stdin !== undefined && child.stdin) {
      // A child that already exited (or is killed by the timeout racing
      // this write) rejects the write with EPIPE — once synchronously,
      // once as an async 'error' event. Both are swallowed: the delivery
      // outcome comes from `close`/timeout either way, and an unhandled
      // 'error' would take the whole process down.
      child.stdin.on("error", () => {});
      try {
        child.stdin.write(opts.stdin);
        child.stdin.end();
      } catch {
        // process already gone
      }
    }

    timer = setTimeout(() => {
      timedOut = true;
      try {
        if (process.platform === "win32" && typeof child.pid === "number") {
          // The direct child is only the cmd.exe wrapper; kill the whole
          // tree so the real dsh grandchild cannot outlive the timeout
          // (it would hold the inherited stdout pipe and leak forever).
          killTree(child.pid);
        } else {
          child.kill();
        }
      } catch {
        // already gone / kill seam threw — never block or fail the settle
      }
      finish(-1);
    }, opts.timeoutMs);
  });
}
