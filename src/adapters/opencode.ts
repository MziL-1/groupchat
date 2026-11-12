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
  /**
   * HTTP Basic credential for the service (all real deployments auth the
   * event stream AND the prompt/session routes). Username defaults to
   * `opencode`; omitted entirely when `auth` is absent.
   */
  auth?: { username?: string; password?: string };
  /**
   * Project directory for hub-created member sessions
   * (`POST /api/session {location:{directory}}`); defaults to `cwd`.
   */
  directory?: string;
  /**
   * Model pinned on member sessions: POSTed to `POST
   * /api/session/{sid}/model` right after a created session (and retried
   * lazily before delivery until it sticks), so a machine whose OpenCode
   * default model is unreachable can still answer.
   */
  model?: { providerID: string; modelID: string };
  onNotice: (t: string) => void;
}

/** True for a non-null, non-array object. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Non-empty string extractor for loosely-typed event payloads. */
function str(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/**
 * OpenCode adapter — the first real `GroupAdapter`.
 *
 * Receiving side: one SSE subscription on `GET {baseUrl}/api/event`.
 * The live server puts the event type INSIDE the frame payload
 * (`data.type`) with no `event:` line; per-event fields ride an inner
 * `data` object (`data.data.sessionID`, `data.data.assistantMessageID`,
 * streaming `data.data.delta`, with `session.text.ended` carrying the
 * full part text). Older `event:`-line frames with top-level
 * `sessionId`/`messageId` payloads are still accepted, so both shapes
 * route identically.
 *
 * One reply = all text parts of one execution: deltas accumulate
 * per `(messageId, ordinal)`, `session.execution.succeeded` flushes the
 * session's buffer into exactly one `onReply`, and completed messageIds
 * live in a `Set<messageId>` so replayed events after a reconnect never
 * re-emit. `session.execution.failed|interrupted` drops the buffer so
 * stale text can never bleed into the next turn.
 *
 * Human interjection: `session.inbox.enqueued` user items WITHOUT the
 * `metadata.groupchat` marker are messages the human typed directly into
 * the member's own window — they surface through `onHuman` and the hub
 * records them as the human's group speech. Injected prompts always carry
 * `metadata.groupchat: true` and are filtered out here (the marker is the
 * attribution rule, so `deliver` must keep sending it).
 *
 * Sending side: `deliver` POSTs the envelope to
 * `POST {baseUrl}/api/session/{sid}/prompt` as
 * `{text, delivery, metadata: {groupchat: true}}`. A roster member
 * without a `sessionId` gets its dedicated session created first
 * (`start()` bootstraps eagerly, `deliver()` lazily) and the id is
 * written back into the roster record, matching the design's
 * "hub 创建/复用成员专用会话" rule.
 */
export class OpenCodeAdapter implements GroupAdapter {
  private readonly baseUrl: string;
  private readonly fetchFn: typeof fetch;
  private readonly sse: SseFactory;
  private readonly onNotice: (t: string) => void;
  private readonly authHeader?: string;
  private readonly directory: string;
  private readonly model?: { providerID: string; modelID: string };
  /** Sessions whose model pin already succeeded — never repeated. */
  private readonly modelApplied = new Set<string>();
  /** Roster members (shared references — session ids write back in place). */
  private readonly roster: Member[];
  /** Roster lookup: sessionId → member; non-roster events are ignored. */
  private readonly bySession = new Map<string, Member>();
  /** Completed messageIds — replay dedup (id idempotency). */
  private readonly done = new Set<string>();
  /** Seen inbox ids — replay dedup for human-window messages. */
  private readonly seenInbox = new Set<string>();
  /**
   * Pending reply text: sessionID → `messageId|ordinal` → text.
   * Flushed wholesale on execution success, dropped on failure.
   */
  private readonly pending = new Map<string, Map<string, string>>();
  private conn: { close(): void } | null = null;
  private cb: ((memberName: string, text: string) => void) | null = null;
  private humanCb: ((text: string) => void) | null = null;
  private stopped = false;

  constructor(opts: OpenCodeAdapterOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, "");
    this.fetchFn = opts.fetchFn;
    this.sse =
      opts.sse ??
      ((url, onEvent, onError) =>
        openEventStream(url, onEvent, onError, this.fetchFn, {
          accept: "text/event-stream",
          ...(this.authHeader ? { authorization: this.authHeader } : {}),
        }));
    this.onNotice = opts.onNotice;
    this.authHeader = opts.auth
      ? "Basic " +
        Buffer.from(
          `${opts.auth.username ?? "opencode"}:${opts.auth.password ?? ""}`,
        ).toString("base64")
      : undefined;
    this.directory = opts.directory ?? process.cwd();
    this.model = opts.model;
    this.roster = opts.members;
    for (const member of opts.members) {
      if (member.sessionId) this.bySession.set(member.sessionId, member);
    }
  }

  onReply(cb: (memberName: string, text: string) => void): void {
    this.cb = cb;
  }

  /** Human typed directly into a member window (no `metadata.groupchat`). */
  onHuman(cb: (text: string) => void): void {
    this.humanCb = cb;
  }

  /**
   * Subscribe to the event stream. The hub calls this exactly once per
   * attach; a repeated call is a no-op while a connection is live, and a
   * fresh connection after `stop()`. Missing member sessions are created
   * first (failure only warns — `deliver()` retries lazily).
   */
  async start(): Promise<void> {
    if (this.conn) return;
    this.stopped = false;
    await this.bootstrapSessions();
    if (this.stopped) return;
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
    await this.prepare(member);
    const sid = member.sessionId!;
    const res = await this.fetchFn(`${this.baseUrl}/api/session/${sid}/prompt`, {
      method: "POST",
      headers: this.headers(true),
      body: JSON.stringify({
        text: envelope,
        delivery: mode,
        metadata: { groupchat: true },
      }),
    });
    if (!res.ok) {
      throw new Error(`OpenCode prompt 注入失败: HTTP ${res.status}`);
    }
  }

  /** Request headers for one call; `json` adds the content type. */
  private headers(json: boolean): Record<string, string> {
    const headers: Record<string, string> = json
      ? { "content-type": "application/json" }
      : {};
    if (this.authHeader) headers.authorization = this.authHeader;
    return headers;
  }

  /**
   * Create the member's dedicated session when the roster has none.
   * `POST /api/session {location:{directory}}` → `{data:{id}}`; the id is
   * written back into `member.sessionId` and registered in `bySession`
   * so its SSE events route into the group immediately.
   */
  private async ensureSession(member: Member): Promise<string> {
    if (member.sessionId) return member.sessionId;
    const res = await this.fetchFn(`${this.baseUrl}/api/session`, {
      method: "POST",
      headers: this.headers(true),
      body: JSON.stringify({ location: { directory: this.directory } }),
    });
    if (!res.ok) {
      throw new Error(`OpenCode 会话创建失败: HTTP ${res.status}`);
    }
    const body: unknown = await res.json().catch(() => null);
    const id = isRecord(body) ? str((body.data as Record<string, unknown>)?.id) : undefined;
    if (!id) {
      throw new Error("OpenCode 会话创建响应缺少 data.id");
    }
    member.sessionId = id;
    this.bySession.set(id, member);
    return id;
  }

  /**
   * Get the member session ready for traffic: create it when the roster
   * has none, then pin the configured model (retried on every call until
   * it sticks — a failed pin leaves `modelApplied` unset).
   */
  private async prepare(member: Member): Promise<void> {
    if (!member.sessionId) await this.ensureSession(member);
    if (this.model && !this.modelApplied.has(member.sessionId!)) {
      await this.applyModel(member);
    }
  }

  /**
   * `POST /api/session/{id}/model {model:{id, providerID}}` — pin the
   * session's model. The live service rejects any other shape: a bare
   * `{model:{id}}` body is `400 Missing key at ["model"]["providerID"]`,
   * and `PATCH /api/session/{id}` returns 204 but never persists.
   */
  private async applyModel(member: Member): Promise<void> {
    const sid = member.sessionId!;
    const res = await this.fetchFn(`${this.baseUrl}/api/session/${sid}/model`, {
      method: "POST",
      headers: this.headers(true),
      body: JSON.stringify({
        model: { id: this.model!.modelID, providerID: this.model!.providerID },
      }),
    });
    if (!res.ok) {
      throw new Error(`OpenCode 会话模型设置失败: HTTP ${res.status}`);
    }
    this.modelApplied.add(sid);
  }

  /** Eager bootstrap of every roster opencode member without a session. */
  private async bootstrapSessions(): Promise<void> {
    for (const member of this.roster) {
      if (member.type !== "opencode") continue;
      if (member.sessionId && (!this.model || this.modelApplied.has(member.sessionId))) {
        continue; // 会话与模型都就绪：无事可做
      }
      try {
        await this.prepare(member);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.onNotice(`OpenCode 会话创建失败（${member.name}）: ${message}`);
      }
    }
  }

  /**
   * Route one SSE event: roster filter → replay dedup → buffer/flush.
   * The event type is the SSE `event:` line when present, otherwise the
   * payload's own root `data.type` (the live server only sends that).
   *
   * Live v2 frames nest every per-event field (`sessionID`,
   * `assistantMessageID`, `delta`, `text`, `inboxID`, `item`) inside an
   * inner `data` object — reading them off the root yields `undefined`
   * and silently drops every frame. Older flat payloads keep the fields
   * at the root, so both shapes are read through `body`.
   */
  private handleEvent(ev: SseEvent): void {
    if (this.stopped) return;
    if (!isRecord(ev.data)) return;
    const data = ev.data;
    const type =
      ev.event && ev.event !== "message"
        ? ev.event
        : typeof data.type === "string"
          ? data.type
          : ev.event;

    // 真机 v2：字段嵌在内层 data；旧格式（event: 行）字段在根级。
    const body: Record<string, unknown> = isRecord(data.data) ? data.data : data;
    const sid =
      str(body.sessionID) ?? str(body.sessionId) ??
      str(data.sessionID) ?? str(data.sessionId);
    if (!sid) return;
    const member = this.bySession.get(sid);
    if (!member) return; // 非名册会话：忽略

    switch (type) {
      case "session.text.delta": {
        const messageId =
          str(body.assistantMessageID) ?? str(body.messageId) ??
          str(data.assistantMessageID) ?? str(data.messageId);
        if (!messageId || this.done.has(messageId)) return;
        const text = str(body.delta) ?? str(body.text) ??
          str(data.delta) ?? str(data.text) ?? "";
        const ord = String(body.ordinal ?? data.ordinal ?? 0);
        const key = `${messageId}|${ord}`;
        const parts = this.buffer(sid);
        parts.set(key, (parts.get(key) ?? "") + text);
        return;
      }
      case "session.text.ended": {
        // Full part text — authoritative overwrite of the delta stream.
        const messageId =
          str(body.assistantMessageID) ?? str(body.messageId) ??
          str(data.assistantMessageID) ?? str(data.messageId);
        if (!messageId || this.done.has(messageId)) return;
        const text = str(body.text) ?? str(data.text);
        if (text === undefined) return;
        const ord = String(body.ordinal ?? data.ordinal ?? 0);
        this.buffer(sid).set(`${messageId}|${ord}`, text);
        return;
      }
      case "session.execution.succeeded": {
        const parts = this.pending.get(sid);
        if (!parts || parts.size === 0) return; // 重放：缓冲已冲销
        const text = [...parts.values()].join("");
        for (const key of parts.keys()) {
          this.done.add(key.split("|")[0]!);
        }
        this.pending.delete(sid);
        if (text.length > 0) this.cb?.(member.name, text);
        return;
      }
      case "session.execution.failed":
      case "session.execution.interrupted":
        this.pending.delete(sid); // 失败的在途文本不许流入下一轮
        return;
      case "session.inbox.enqueued": {
        const item = body.item ?? data.item;
        if (!isRecord(item) || item.type !== "user") return;
        const payload = item.payload;
        if (!isRecord(payload)) return;
        // 注入的信封带 metadata.groupchat —— 只有人类直接在成员
        // 窗口打字的消息没有它，才算群发言（消息归属规则）。
        if (isRecord(payload.metadata) && payload.metadata.groupchat) return;
        const text = str(payload.text);
        if (text === undefined || text === "") return;
        const inboxId = str(body.inboxID) ?? str(data.inboxID);
        if (inboxId) {
          if (this.seenInbox.has(inboxId)) return;
          this.seenInbox.add(inboxId);
        }
        this.humanCb?.(text);
        return;
      }
      default:
        return;
    }
  }

  /** Per-session buffer, created on first use. */
  private buffer(sid: string): Map<string, string> {
    let parts = this.pending.get(sid);
    if (!parts) {
      parts = new Map();
      this.pending.set(sid, parts);
    }
    return parts;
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
  headers: Record<string, string> = { accept: "text/event-stream" },
): { close(): void } {
  const ac = new AbortController();
  void (async () => {
    try {
      const res = await fetchFn(url, {
        headers,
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
