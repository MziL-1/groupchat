import { rememberBounded } from "./dedup.js";

/**
 * Accumulates one execution's text parts and flushes them as exactly one
 * reply, with two pieces of replay/round bookkeeping:
 *
 *  - `done` keeps flushed message ids bounded so replayed SSE frames after a
 *    reconnect never re-emit a reply.
 *  - `inboxRound` maps each queued prompt's inbox id to the round it carried;
 *    `session.inbox.delivered` promotes the exact item being consumed to the
 *    session's `activeRound`, so the reply can echo that round precisely.
 *
 * The class has no transport or callback knowledge — the adapter feeds parts
 * in and receives the assembled text out, which makes this logic testable
 * without a fake fetch/SSE.
 */
export class ReplyBuffer {
  /** sessionID → `messageId|ordinal` → text. */
  private readonly pending = new Map<string, Map<string, string>>();
  /** Completed messageIds — replay dedup. */
  private readonly done = new Set<string>();
  /** Queued inbox id → the round its envelope carried. */
  private readonly inboxRound = new Map<string, number>();
  /** The round a session is currently consuming (from inbox.delivered). */
  private readonly activeRound = new Map<string, number>();

  /** Replay dedup: this message id was already flushed. */
  isDone(messageId: string): boolean {
    return this.done.has(messageId);
  }

  /** Authoritative overwrite of one part (full text). */
  setPart(sid: string, key: string, text: string): void {
    this.parts(sid).set(key, text);
  }

  /** Append a streaming delta to one part. */
  appendPart(sid: string, key: string, text: string): void {
    const parts = this.parts(sid);
    parts.set(key, (parts.get(key) ?? "") + text);
  }

  /** Remember which round a queued prompt item carried. */
  tagDelivery(inboxId: string, round: number): void {
    this.inboxRound.set(inboxId, round);
  }

  /** The service started consuming `inboxId`: promote its round for `sid`. */
  consume(inboxId: string, sid: string): void {
    const round = this.inboxRound.get(inboxId);
    if (round === undefined) return;
    this.inboxRound.delete(inboxId);
    this.activeRound.set(sid, round);
  }

  /**
   * Join and clear one session's buffered parts, marking their message ids
   * done. Returns the text to emit, or null when nothing is buffered. The
   * exact round echo is prefixed unless the agent already wrote `[Rn]`.
   */
  flush(sid: string): string | null {
    const parts = this.pending.get(sid);
    if (!parts || parts.size === 0) return null;
    const text = [...parts.values()].join("");
    for (const key of parts.keys()) {
      rememberBounded(this.done, key.split("|")[0]!);
    }
    this.pending.delete(sid);
    const round = this.activeRound.get(sid);
    const echoed =
      round !== undefined && !/^(?:@\S+\s+)?\[R\d+\]/.test(text)
        ? `[R${round}] ${text}`
        : text;
    return echoed.length > 0 ? echoed : null;
  }

  /** Drop buffered text for one session (failed/interrupted execution). */
  clearPending(sid: string): void {
    this.pending.delete(sid);
  }

  /** Drop every buffered part (stream lost); keep inbox→round mappings. */
  clearPendingAll(): void {
    this.pending.clear();
  }

  /** The execution ended: stop applying its round to later replies. */
  forgetExecution(sid: string): void {
    this.activeRound.delete(sid);
  }

  /** Full reset on stop. */
  clear(): void {
    this.pending.clear();
    this.inboxRound.clear();
    this.activeRound.clear();
  }

  private parts(sid: string): Map<string, string> {
    let parts = this.pending.get(sid);
    if (!parts) {
      parts = new Map();
      this.pending.set(sid, parts);
    }
    return parts;
  }
}
