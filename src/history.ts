import {
  appendFileSync,
  closeSync,
  fstatSync,
  openSync,
  readSync,
  writeFileSync,
} from "node:fs";
import { DEFAULT_ROOM_ID } from "./types.js";

export interface GroupMessage {
  id: string;
  ts: number;
  from: string;
  to: string[];
  text: string;
  images?: Array<{ name: string; mimeType: string; data: string }>;
  kind: "human" | "agent";
  round: number | null;
  /**
   * Set on an agent reply that answers a round the group has already left
   * (M1). Kept in history for the human UI, but excluded from later
   * envelopes so it cannot drag other agents back to an old topic.
   */
  late?: boolean;
  /**
   * Retracted by the human (web retract button or an OpenCode `/undo`
   * revert). Stays in history for the UI's "已撤回" placeholder, but is
   * excluded from envelopes so nobody answers a retracted message.
   */
  retracted?: boolean;
}

/**
 * Append-only JSONL conversation log with an incremental reader.
 *
 * `all()` used to re-read and re-parse the WHOLE file on every call, and
 * three hot paths call it: the panel and the web server each poll every
 * 100ms, and `Hub.deliver` called it once per target — so the cost grew
 * with both history size and audience. The instance now remembers the
 * messages it has already parsed plus the byte offset they cover; each
 * `all()` opens the file, reads only the bytes appended since the last
 * call and parses only their complete lines. A file that shrank
 * (truncated or replaced) resets the cache and is read from the top
 * again, so a stale line can never be served; a missing file still
 * yields `[]`.
 */
export class History {
  /** Parsed messages, in file order. */
  private messages: GroupMessage[] = [];
  /** Byte offset in the file that `messages` fully covers. */
  private offset = 0;

  constructor(private readonly file: string) {}

  append(m: GroupMessage): void {
    const line = `${JSON.stringify(m)}\n`;
    appendFileSync(this.file, line, "utf8");
    this.messages.push(m);
    this.offset += Buffer.byteLength(line, "utf8");
  }

  last(n: number): GroupMessage[] {
    const all = this.all();
    if (n >= all.length) {
      return all;
    }
    return all.slice(all.length - n);
  }

  /**
   * Mark one message retracted and persist the change by rewriting the
   * JSONL file (the only mutation besides append). Returns false when the
   * id is unknown or already retracted. The reader cache is reset so the
   * next `all()` sees the rewritten file.
   */
  retract(id: string): boolean {
    this.pull();
    const index = this.messages.findIndex((m) => m.id === id);
    if (index === -1) return false;
    const current = this.messages[index]!;
    if (current.retracted) return false;
    this.messages[index] = { ...current, retracted: true };
    const content = `${this.messages.map((m) => JSON.stringify(m)).join("\n")}\n`;
    writeFileSync(this.file, content, "utf8");
    this.offset = Buffer.byteLength(content, "utf8");
    return true;
  }

  all(): GroupMessage[] {
    this.pull();
    // A copy: callers may keep or reorder it without touching the cache.
    return [...this.messages];
  }

  /** Read and parse only the bytes appended since the previous call. */
  private pull(): void {
    let fd: number;
    try {
      fd = openSync(this.file, "r");
    } catch {
      // Missing (or unreadable) file: nothing to serve, cache included.
      this.messages = [];
      this.offset = 0;
      return;
    }
    try {
      const size = fstatSync(fd).size;
      if (size < this.offset) {
        // Truncated or replaced: everything parsed so far is stale.
        this.messages = [];
        this.offset = 0;
      }
      if (size === this.offset) return;

      const length = size - this.offset;
      const buffer = Buffer.allocUnsafe(length);
      const read = readSync(fd, buffer, 0, length, this.offset);
      // Consume only through the last newline: a trailing partial line
      // (a write cut short) waits for the next read instead of being
      // parsed as garbage — and re-merging it with a later append can
      // at worst drop that one damaged line, never a healthy one.
      const complete = buffer.subarray(0, read).toString("utf8");
      const end = complete.lastIndexOf("\n");
      if (end === -1) return;
      const chunk = complete.slice(0, end + 1);
      this.offset += Buffer.byteLength(chunk, "utf8");
      for (const line of chunk.split(/\r?\n/)) {
        if (line.trim() === "") continue;
        try {
          this.messages.push(JSON.parse(line) as GroupMessage);
        } catch {
          // skip corrupted line
        }
      }
    } finally {
      closeSync(fd);
    }
  }
}

/** Original single-room history path — kept for `DEFAULT_ROOM_ID`. */
export const HISTORY_FILE = "group-history.jsonl";

/**
 * The JSONL file one room's conversation lives in.
 *
 * Each room gets its own file, which is what makes the rooms' *context*
 * independent: `buildEnvelope` reads only its own `History`, so a message
 * said in one room can never leak into another room's envelope. The
 * default room keeps the pre-split path so existing conversations survive
 * the upgrade.
 */
export function historyFileFor(roomId: string): string {
  return roomId === DEFAULT_ROOM_ID
    ? HISTORY_FILE
    : `group-history.${roomId}.jsonl`;
}
