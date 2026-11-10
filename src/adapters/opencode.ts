import type { Member } from "../types.js";
import type { GroupAdapter } from "./adapter.js";

/** One SSE frame as handed to the adapter by the injected factory. */
export interface SseEvent {
  event: string;
  data: any;
}

/**
 * Injection point for the SSE transport: tests fake it; the default
 * implementation hand-parses a `fetch` event stream (no third-party lib).
 * Reconnection semantics belong to the factory — EventSource-style
 * factories replay buffered events through the same `onEvent` callback,
 * and the adapter's `Set<messageId>` makes those replays idempotent.
 */
export type SseFactory = (
  url: string,
  onEvent: (ev: SseEvent) => void,
  onError: () => void,
) => { close(): void };

export interface OpenCodeAdapterOptions {
  baseUrl: string;
  members: Member[];
  fetchFn: typeof fetch;
  /** Defaults to a hand-rolled `fetch` SSE stream parser. */
  sse?: SseFactory;
  onNotice: (t: string) => void;
}

/** `session.text.delta` payload: partial text of one assistant message. */
interface DeltaData {
  sessionId: string;
  messageId: string;
  text: string;
}

/** `session.execution.succeeded` payload: one execution finished. */
interface SucceededData {
  sessionId: string;
  messageId: string;
}

/**
 * OpenCode adapter — the first real `GroupAdapter`.
 *
 * Receiving side: one SSE subscription on `GET {baseUrl}/api/event`;
 * roster sessions' `session.text.delta` events accumulate into a
 * per-messageId buffer, and `session.execution.succeeded` flushes the
 * buffer into exactly one `onReply`. Two guards prevent double capture:
 * the buffer is cleared on flush, and completed ids live in a
 * `Set<messageId>` so replayed events after a reconnect never re-emit.
 *
 * Sending side: `deliver` POSTs the envelope to
 * `POST {baseUrl}/api/session/{sid}/prompt` as
 * `{text, delivery, metadata: {groupchat: true}}` so the server can
 * tell hub-driven traffic apart from ordinary user prompts.
 */
export class OpenCodeAdapter implements GroupAdapter {
  private readonly baseUrl: string;
  private readonly fetchFn: typeof fetch;
  private readonly sse: SseFactory;
  private readonly onNotice: (t: string) => void;
  /** Roster lookup: sessionId → member; non-roster events are ignored. */
  private readonly bySession = new Map<string, Member>();
  /** Completed messageIds — replay dedup (id idempotency). */
  private readonly done = new Set<string>();
  /** Pending reply text per messageId — flushed exactly once. */
  private readonly pending = new Map<string, string>();
  private conn: { close(): void } | null = null;
  private cb: ((memberName: string, text: string) => void) | null = null;
  private stopped = false;

  constructor(opts: OpenCodeAdapterOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, "");
    this.fetchFn = opts.fetchFn;
    this.sse =
      opts.sse ??
      ((url, onEvent, onError) =>
        openEventStream(url, onEvent, onError, this.fetchFn));
    this.onNotice = opts.onNotice;
    for (const member of opts.members) {
      if (member.sessionId) this.bySession.set(member.sessionId, member);
    }
  }

  onReply(cb: (memberName: string, text: string) => void): void {
    this.cb = cb;
  }

  /**
   * Subscribe to the event stream. The hub calls this exactly once per
   * attach; a repeated call is a no-op while a connection is live, and
   * a fresh connection after `stop()`.
   */
  async start(): Promise<void> {
    if (this.conn) return;
    this.stopped = false;
    this.conn = this.sse(
      `${this.baseUrl}/api/event`,
      (ev) => this.handleEvent(ev),
      () => {
        if (this.stopped) return;
        // 断连窗口：在途缓冲属于已丢失的流，清空它，让重连后从头
        // 重放的 deltas 独占累积——否则同一消息的文本会被拼两遍。
        this.pending.clear();
        this.onNotice("OpenCode SSE 连接异常");
      },
    );
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.conn?.close();
    this.conn = null;
  }

  async deliver(
    member: Member,
    envelope: string,
    mode: "queue" | "steer",
  ): Promise<void> {
    const sid = member.sessionId;
    if (!sid) {
      throw new Error(`成员 ${member.name} 缺少 sessionId，无法注入 prompt`);
    }
    const res = await this.fetchFn(
      `${this.baseUrl}/api/session/${sid}/prompt`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          text: envelope,
          delivery: mode,
          metadata: { groupchat: true },
        }),
      },
    );
    if (!res.ok) {
      throw new Error(`OpenCode prompt 注入失败: HTTP ${res.status}`);
    }
  }

  /** Route one SSE event: roster filter → replay dedup → buffer/flush. */
  private handleEvent(ev: SseEvent): void {
    if (this.stopped) return;
    if (
      ev.event !== "session.text.delta" &&
      ev.event !== "session.execution.succeeded"
    ) {
      return;
    }
    const data = ev.data as
      | (Partial<DeltaData> & Partial<SucceededData>)
      | null
      | undefined;
    if (
      !data ||
      typeof data.sessionId !== "string" ||
      typeof data.messageId !== "string"
    ) {
      return;
    }
    const member = this.bySession.get(data.sessionId);
    if (!member) return; // 非名册会话：忽略
    if (this.done.has(data.messageId)) return; // 重放的同一消息：幂等

    if (ev.event === "session.text.delta") {
      const text = typeof data.text === "string" ? data.text : "";
      this.pending.set(
        data.messageId,
        (this.pending.get(data.messageId) ?? "") + text,
      );
      return;
    }

    this.done.add(data.messageId);
    const text = this.pending.get(data.messageId) ?? "";
    this.pending.delete(data.messageId); // 防双捕获：成功即清空缓冲
    this.cb?.(member.name, text);
  }
}

/** Dispatch one `event:`/`data:` frame (SSE comment lines are skipped). */
function dispatchFrame(frame: string, onEvent: (ev: SseEvent) => void): void {
  let event = "message";
  const dataLines: string[] = [];
  for (const line of frame.split("\n")) {
    if (line.startsWith(":")) continue;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "event") event = value;
    else if (field === "data") dataLines.push(value);
  }
  if (dataLines.length === 0) return;
  let data: any = dataLines.join("\n");
  try {
    data = JSON.parse(data);
  } catch {
    // keep the raw string when the payload is not JSON
  }
  onEvent({ event, data });
}

/**
 * Default SSE transport: hand-rolled `fetch` stream parsing, no
 * third-party dependency. Aborting via `close()` silences `onError`;
 * a premature stream end counts as a dropped connection.
 */
function openEventStream(
  url: string,
  onEvent: (ev: SseEvent) => void,
  onError: () => void,
  fetchFn: typeof fetch,
): { close(): void } {
  const ac = new AbortController();
  void (async () => {
    try {
      const res = await fetchFn(url, {
        headers: { accept: "text/event-stream" },
        signal: ac.signal,
      });
      if (!res.ok || !res.body) {
        throw new Error(`SSE 握手失败: HTTP ${res.status}`);
      }
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");
        let end = buf.indexOf("\n\n");
        while (end !== -1) {
          dispatchFrame(buf.slice(0, end), onEvent);
          buf = buf.slice(end + 2);
          end = buf.indexOf("\n\n");
        }
      }
    } catch {
      // fall through: a transport error also ends the stream
    }
    if (!ac.signal.aborted) onError();
  })();
  return {
    close: () => {
      ac.abort();
    },
  };
}
