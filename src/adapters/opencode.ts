import type { Member, ModelRef } from "../types.js";
import type { GroupAdapter } from "./adapter.js";

/** One SSE frame as handed to the adapter by the injected factory. */
export interface SseEvent {
  event: string;
  data: any;
}

/**
 * Injection point for the SSE transport: tests fake it; the default
 * implementation hand-parses a `fetch` event stream (no third-party lib).
 * `onError` means "this stream is gone": the adapter drops it and reopens
 * the stream itself with backoff (see `scheduleReconnect`), so a factory
 * must report an error only when it will NOT reconnect on its own.
 * Replayed events arrive through the same `onEvent` callback, and the
 * adapter's `Set<messageId>` makes those replays idempotent.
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
  /**
   * Event-stream reconnect backoff base in ms (default 500): the first
   * retry fires after the base, doubling per consecutive failure up to a
   * 10s cap; the counter (and the once-per-episode reconnect notice)
   * resets on the first frame received after a reopen. Retries continue
   * while the adapter is not stopped — one blip can never deafen the
   * member permanently. `stop()` aborts and never reconnects.
   */
  reconnectBaseMs?: number;
  onNotice: (t: string) => void;
}

/** True for a non-null, non-array object. */
function isRecord(value: unknown): value is Record<string, unknown>{
  return typeof value === "object" && value !==null && !Array.isArray(value);
}

/**
 * HTTP Basic headervalue for an OpenCode service credential, or
 * `undefined` when none is configured. The empty object (`{}`) countsas
 * unconfigured — otherwise it would encode a bare `Basic opencode:` with
 * an empty password. Shared by the adapter (prompt/event routes) and the
 * session lister (`GET /api/session`), so both sides can never disagree
 * about what "configured" means.
 */
export function basicAuthHeader(
  auth?: { username?: string; password?: string },
): string | undefined {
  const configured =
    auth !== undefined &&
    (auth.username !== undefined || auth.password !== undefined);
  if (!configured) return undefined;
  return (
    "Basic " +
    Buffer.from(`${auth.username ??"opencode"}:${auth.password ?? ""}`).toString(
      "base64",
    )
  );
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
  /** 当前钉模目标（可空 = 回到配置/工具默认；`setModel` 可变改写）。 */
  private model?: ModelRef;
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
  /** Generation guard: callbacks from a replaced/stopped stream are void. */
  private gen = 0;
  /** Pending reconnect timer (null while a stream is expected to be live). */
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  /** Consecutive failed reopen attempts — drives the exponential backoff. */
  private attempts = 0;
  /** True once the current outage episode has been noticed (one per episode). */
  private episodeNoticed = false;
  private readonly reconnectBaseMs: number;
  private static readonly RECONNECT_MAX_MS = 10_000;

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
    // 空对象（无 username 也无 password）必须与“未配置”一致：不发头，
    // 否则 Basic 编码出 `opencode:` 空口令发给服务。
    this.authHeader = basicAuthHeader(opts.auth);
    this.directory = opts.directory ?? process.cwd();
    this.model = opts.model;
    this.reconnectBaseMs = opts.reconnectBaseMs ?? 500;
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
   * 运行时切换该成员下一条投递所用模型：改写钉模目标并撤销该成员
   * 的“已钉”标记，使下一次 `prepare` 用新目标重新 POST `/model`
   * （`model` 为 `null` 时回到配置/工具默认，此后不再发起钉模请求）。
   * 只改内部状态、不立即生效——实际重钉发生在下一条投递。
   *
   * 清空到“无默认”时的回退告警：oc 服务没有会话级模型重置接口，
   * 已钉会话在保留的 session 里会一直跑切换后的模型——配置里没有
   * `opencode.model` 可供重钉回退（`/help` 却渲染“默认”），属静默
   * 分叉，故在“此前有模型在效 + 至少一个会话已钉”的清空时刻推
   * `onNotice` 告警，提示重启 oc 会话才能恢复工具默认。有配置默认
   * 时 hub 分派的是非空模型、走正常重钉路径，不触发此告警。
   */
  setModel(member: Member, model: ModelRef | null): void {
    if (
      model === null &&
      this.model !== undefined &&
      this.modelApplied.size > 0
    ) {
      const names = [...this.modelApplied]
        .map((sid) => this.bySession.get(sid)?.name ?? sid)
        .join("、");
      this.onNotice(
        `oc 会话已钉模型，但无配置默认可回退（${names}）——重启 oc 会话后恢复工具默认`,
      );
    }
    this.model = model ?? undefined;
    if (member.sessionId) this.modelApplied.delete(member.sessionId);
  }

  /**
   * Subscribe to the event stream. The hub calls this exactly once per
   * attach; a repeated call is a no-op while a connection is live (or a
   * scheduled reconnect is pending), and a fresh connection after
   * `stop()`. Missing member sessions are created first (failure only
   * warns — `deliver()` retries lazily).
   */
  async start(): Promise<void> {
    if (this.conn || this.reconnectTimer) return;
    this.stopped = false;
    this.attempts = 0;
    this.episodeNoticed = false;
    await this.bootstrapSessions();
    if (this.stopped) return;
    this.openStream();
  }

  /**
   * Abort the stream and disable reconnection — explicit shutdown must
   * never be followed by a reopen (the panel calls this on exit).
   */
  async stop(): Promise<void> {
    this.stopped = true;
    this.gen++; // 在途回调（含迟到的 onError）随之失效
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.conn?.close();
    this.conn = null;
  }

  /**
   * Open one stream generation: every frame/error callback is stamped
   * with it, so callbacks from a replaced or stopped stream are ignored.
   */
  private openStream(): void {
    if (this.stopped) return;
    const gen = ++this.gen;
    this.conn = this.sse(
      `${this.baseUrl}/api/event`,
      (ev) => {
        if (this.stopped || gen !== this.gen) return;
        // 收到帧 = 流是活的：退避计数与“断连窗口”通知标记复位
        this.attempts = 0;
        this.episodeNoticed = false;
        this.handleEvent(ev);
      },
      () => {
        if (this.stopped || gen !== this.gen) return;
        this.streamGone();
      },
    );
  }

  /** The stream ended/errorred without an explicit stop: drop and retry. */
  private streamGone(): void {
    this.conn = null;
    // 断连窗口：在途缓冲属于已丢失的流，清空它，让重连后从头
    // 重放的 deltas 独占累积——否则同一消息的文本会被拼两遍。
    this.pending.clear();
    this.scheduleReconnect();
  }

  /**
   * Exponential backoff retry: base×2^attempts (capped at 10s), one
   * reconnect notice per outage episode — not per attempt. The timer is
   * unref'd so a pending retry can never hold the process open.
   */
  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer !== null) return;
    if (!this.episodeNoticed) {
      this.episodeNoticed = true;
      this.onNotice("OpenCode SSE 连接异常，自动重连中");
    }
    const delay = Math.min(
      this.reconnectBaseMs * 2 ** this.attempts,
      OpenCodeAdapter.RECONNECT_MAX_MS,
    );
    this.attempts++;
    const timer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.stopped) return;
      this.openStream();
    }, delay);
    timer.unref?.();
    this.reconnectTimer = timer;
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
