import type { Member, ModelRef } from "../types.js";
import type { GroupMessage } from "../history.js";
import type {GroupAdapter, MemberStatus } from "./adapter.js";
import { rememberBounded } from "./dedup.js";
import {
  formReplyBody,
  questionFormFromEvent,
  type PendingQuestion,
} from "./questionForm.js";
import { ReplyBuffer } from "./replyBuffer.js";
import {
  openEventStream,
  type SseEvent,
  type SseFactory,
} from "./sseStream.js";

export { DEDUP_CAP, rememberBounded } from "./dedup.js";
export type { SseEvent, SseFactory } from "./sseStream.js";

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
  /**
   * Emit a notice when a live execution has had no SSE activity for this
   * many ms (stuck tool / hung model call). Default 90_000; tests pass a
   * small value. Waiting on a `question` form is exempt (that is a human
   * answer, not a stuck agent).
   */
  stuckMs?: number;
  onNotice: (t: string) => void;
}

/** True for a non-null, non-array object. */
function isRecord(value: unknown): value is Record<string, unknown>{
  return typeof value === "object" && value !== null && !Array.isArray(value);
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
 * Render a `question` tool call as plain chat text, or null when the
 * payload is not one.
 *
 * The panel the OpenCode TUI draws interactively is, on the wire, just
 * `input.questions`: prompts with numbered options. GroupChat cannot
 * draw it — the human answers in themember's own window — so it is
 * flattened into the reply instead. Without this the whole turn reads
 * as silence: a question tool blocks the execution, so
 * `session.execution.succeeded` (the old flush point) never arrives
 * while the question sits unanswered.
 */
export function renderQuestions(
  input: unknown,
  memberName = "该成员",
): string | null {
  if (!isRecord(input)) return null;
  const questions = input.questions;
  if (!Array.isArray(questions) || questions.length === 0) return null;

  const blocks: string[] = [];
  for (const raw of questions) {
    if (!isRecord(raw)) continue;
    const question = str(raw.question) ?? str(raw.header) ?? "";
    const header = str(raw.header);
    const lines: string[] = [];
    if (header !== undefined && header !== question) lines.push(`【${header}】`);
    if (question !== "") lines.push(question);

    const options = Array.isArray(raw.options) ? raw.options : [];
    options.forEach((option, index) => {
      if (!isRecord(option)) return;
      const label = str(option.label) ?? `选项 ${index + 1}`;
      const description = str(option.description);
      lines.push(`${index + 1}. ${label}`);
      if (description !== undefined) lines.push(`   ${description}`);
    });
    if (lines.length > 0) blocks.push(lines.join("\n"));
  }
  if (blocks.length === 0) return null;
  // The question is answerable from the group: OpenCode exposes the pending
  // `question` tool call as a `frm_…` form, and `/answer @member <text>` posts
  // straight to its reply endpoint. Say that plainly so nobody hunts for the
  // member's own window — the entire point of the group chat.
  return `❓ 提问——请直接在群聊中回复，或使用 /answer @${memberName} <你的答案>：\n\n${blocks.join("\n\n")}`;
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
 * the member's own window — they surface through `onHuman` together with
 * THAT member's name (one stream carries every roster session, so the hub
 * must know which window spoke), and the hub records them as the human's
 * group speech. Injected prompts always carry `metadata.groupchat: true`
 * and are filtered out here (the marker is the attribution rule, so
 * `deliver` must keep sending it).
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
  /** Model capability cache keyed by provider/model (true = accepts image parts). */
  private readonly imageSupport = new Map<string, boolean>();
  /** Sessions whose model pin already succeeded — never repeated. */
  private readonly modelApplied = new Set<string>();
  /** Roster members (shared references — session ids write back in place). */
  private readonly roster: Member[];
  /** Roster lookup: sessionId → member; non-roster events are ignored. */
  private readonly bySession = new Map<string, Member>();
  /** Seen inbox ids — replay dedup for human-window messages. */
  private readonly seenInbox = new Set<string>();
  /** Reply text assembly, replay dedup and exact-round echo. */
  private readonly replies = new ReplyBuffer();
  /** Pending `question` forms keyed by session id, answerable from the group. */
  private readonly questionForms = new Map<string, PendingQuestion>();
  private readonly answeredForms = new Set<string>();
  /** Live executions: sid → last SSE activity ms (drives the stuck watchdog). */
  private readonly lastActivity = new Map<string, number>();
  /** Last SSE activity per roster session, kept after execution ends (for UI status). */
  private readonly lastSeen = new Map<string, number>();
  /** Sessions already warned as stuck in the current execution episode. */
  private readonly stuckWarned = new Set<string>();
  private watchdogTimer: ReturnType<typeof setInterval> | null = null;
  private readonly stuckMs: number;
  private conn: { close(): void } | null = null;
  private cb: ((memberName: string, text: string) => void) | null = null;
  private humanCb: ((memberName: string, text: string) => number | void) | null = null;
  /** Fired when a member's question form ends (answered/closed elsewhere). */
  private questionResolvedCb: ((memberName: string) => void) | null = null;
  /** Fired when the session reverted a message (`/undo`). */
  private revertCb: ((memberName: string) => void) | null = null;
  /** Last handled revert boundary per session — dedupes staged+committed. */
  private readonly lastRevertId = new Map<string, string>();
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
    this.stuckMs = opts.stuckMs ?? 90_000;
    this.roster = opts.members;
    for (const member of opts.members) {
      if (member.sessionId) this.bySession.set(member.sessionId, member);
    }
  }

  /**
   * Expose this member's session execution state for the room's status line.
   * `lastActivity` is present only while an execution is live, so `stuck` is
   * derived from it (exempt while a question form waits on the human).
   */
  status(member: Member): MemberStatus {
    const sid = member.sessionId;
    if (!sid) {
      return { executing: false, lastActiveAt: null, stuck: false, awaitingAnswer: false };
    }
    const active = this.lastActivity.get(sid);
    const awaitingAnswer = this.questionForms.has(sid);
    return {
      executing: active !== undefined,
      lastActiveAt: this.lastSeen.get(sid) ?? active ?? null,
      stuck:
        active !== undefined &&
        !awaitingAnswer &&
        Date.now() - active >= this.stuckMs,
      awaitingAnswer,
    };
  }

  onReply(cb: (memberName: string, text: string) => void): void {
    this.cb = cb;
  }

  /** Human typed directly into a member window (no `metadata.groupchat`). */
  onHuman(cb: (memberName: string, text: string) => number | void): void {
    this.humanCb = cb;
  }

  /** The session reverted a message (`/undo`) — hub retracts the group row. */
  onRevert(cb: (memberName: string) => void): void {
    this.revertCb = cb;
  }

  /**
   * The member's `question` form ended — answered in its own window
   * (`form.replied`/`form.deleted`) or found already gone when the group
   * tried to answer. The hub clears its pending-question state so the Web
   * stops routing every plain message as an answer.
   */
  onQuestionResolved(cb: (memberName: string) => void): void {
    this.questionResolvedCb = cb;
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
    this.startWatchdog();
  }

  /** Run the stuck check on an unref'd interval; cleared by `stop()`. */
  private startWatchdog(): void {
    if (this.watchdogTimer !== null) return;
    const every = Math.max(20, Math.min(Math.floor(this.stuckMs / 4), 5_000));
    this.watchdogTimer = setInterval(() => this.checkStuck(), every);
    this.watchdogTimer.unref?.();
  }

  /**
   * Warn once per execution when a live session has had no SSE activity for
   * `stuckMs`. Public so tests can drive it deterministically with a `now`.
   * A session waiting on a `question` form is exempt (the human is being
   * asked, not the agent being stuck).
   */
  checkStuck(now: number = Date.now()): void {
    for (const [sid, last] of this.lastActivity) {
      if (this.questionForms.has(sid)) {
        this.lastActivity.set(sid, now);
        continue;
      }
      if (this.stuckWarned.has(sid)) continue;
      if (now - last < this.stuckMs) continue;
      this.stuckWarned.add(sid);
      const member = this.bySession.get(sid);
      const seconds = Math.round((now - last) / 1000);
      this.onNotice(
        `⏳ ${member?.name ?? sid} 已 ${seconds}s 无进展（可能卡住或长工具在途）`,
      );
    }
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
    if (this.watchdogTimer !== null) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
    this.lastActivity.clear();
    this.lastSeen.clear();
    this.stuckWarned.clear();
    this.replies.clear();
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
    this.replies.clearPendingAll();
    // The outage already has its own reconnect notice; don't misreport
    // every in-flight session as a stuck agent while nobody is listening.
    this.lastActivity.clear();
    this.stuckWarned.clear();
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
    round?: number | null,
    images?: GroupMessage["images"],
  ): Promise<void> {
    await this.prepare(member);
    const sid = member.sessionId!;
    let attached = images;
    let envelopeText = envelope;
    if (images?.length && this.model && !(await this.supportsImage(this.model))) {
      const ref = `${this.model.providerID}/${this.model.modelID}`;
      attached = undefined;
      this.onNotice(
        `${member.name} 当前模型 ${ref} 不支持图片输入，图片未投递（仅发送文字）`,
      );
      envelopeText +=
        `\n\n[系统提示：用户附带了 ${images.length} 张图片，但当前模型 ${ref} 不支持图片输入，图片未随消息附带。请告知用户切换支持图片的模型后再发。]`;
    }
    const res = await this.fetchFn(`${this.baseUrl}/api/session/${sid}/prompt`, {
      method: "POST",
      headers: this.headers(true),
      body: JSON.stringify({
        ...(attached?.length
          ? {
              parts: [
                { type: "text", text: envelopeText },
                ...attached.map((image) => ({
                  type: "image",
                  mime: image.mimeType,
                  url: image.data,
                })),
              ],
            }
          : { text: envelopeText }),
        delivery: mode,
        metadata: { groupchat: true },
      }),
    });
    if (!res.ok) {
      throw new Error(`OpenCode prompt 注入失败: HTTP ${res.status}`);
    }
    // Remember which round this queued item carries. `session.inbox.delivered`
    // later names the exact item the agent starts consuming, which is a
    // precise round signal — far better than guessing from arrival order.
    if (round !== undefined && round !== null) {
      const body: unknown = await res.json().catch(() => null);
      const item = isRecord(body) && isRecord(body.data) ? body.data : body;
      const inboxId = isRecord(item)
        ? str(item.id) ?? str(item.inboxID)
        : undefined;
      if (inboxId !== undefined && inboxId !== "") {
        this.replies.tagDelivery(inboxId, round);
      }
    }
  }

  /**
   * Ask OpenCode's model catalogue whether the pinned model accepts image
   * input (`capabilities.input` includes `"image"`). Unknown/missing
   * catalogue information defaults to true so older services keep working.
   */
  private async supportsImage(model: ModelRef): Promise<boolean> {
    const key = `${model.providerID}/${model.modelID}`;
    const cached = this.imageSupport.get(key);
    if (cached !== undefined) return cached;
    try {
      const res = await this.fetchFn(`${this.baseUrl}/api/model`, {
        headers: this.headers(false),
      });
      if (!res.ok) return true;
      const body: unknown = await res.json().catch(() => null);
      const rows = isRecord(body) && Array.isArray(body.data)
        ? body.data
        : Array.isArray(body)
          ? body
          : [];
      const row = rows.find(
        (item) =>
          isRecord(item) &&
          item.providerID === model.providerID &&
          (str(item.modelID) ?? str(item.id)) === model.modelID,
      );
      const input =
        isRecord(row) &&
        isRecord(row.capabilities) &&
        Array.isArray(row.capabilities.input)
          ? row.capabilities.input
          : null;
      if (input === null) return true;
      const supported = input.includes("image");
      this.imageSupport.set(key, supported);
      return supported;
    } catch {
      return true;
    }
  }

  /**
   * Answer a member's pending `question` form from the group. The form id
   * comes from `form.created`; if this process never saw it (attach after
   * the question was asked) we fall back to listing the session's forms.
   * Returns false when there is nothing pending, so the hub can tell the
   * human "no question waiting" instead of silently dropping the answer.
   */
  async answerQuestion(member: Member, answer: string): Promise<boolean> {
    const sid = member.sessionId;
    if (!sid) return false;
    let pending = this.questionForms.get(sid);
    if (!pending) {
      const res = await this.fetchFn(
        `${this.baseUrl}/api/session/${sid}/form`,
        { headers: this.headers(false) },
      );
      if (!res.ok) return false;
      const listing: unknown = await res.json().catch(() => null);
      const rows =
        isRecord(listing) && Array.isArray(listing.data) ? listing.data : [];
      for (const row of rows) {
        const found = questionFormFromEvent(row);
        if (found && found.sessionID === sid) {
          pending = found;
          break;
        }
      }
       if (!pending) {
        // The form is gone — answered (or closed) somewhere other than
        // the group. Tell the hub so it stops treating plain messages as
        // answers to a question that no longer exists.
        this.questionResolvedCb?.(member.name);
        return false;
      }
    }
    const res = await this.fetchFn(
      `${this.baseUrl}/api/session/${sid}/form/${pending.id}/reply`,
      {
        method: "POST",
        headers: this.headers(true),
        body: JSON.stringify(formReplyBody(pending, answer)),
      },
    );
    if (!res.ok) {
      if (res.status === 404 || res.status === 409) {
        this.questionForms.delete(sid);
        this.questionResolvedCb?.(member.name);
        return false;
      }
      return false;
    }
    this.questionForms.delete(sid);
    this.answeredForms.add(pending.id);
    return true;
  }

  /**
   * Interrupt the member's in-flight execution. `steer` only preempts at a
   * step boundary, so a long tool can keep the agent busy for minutes; this
   * calls the service's interrupt endpoint (`resume=false` so queued work
   * does not immediately restart). Returns true when the service accepted
   * the call (or was running something); false when nothing was running.
   */
  async interrupt(member: Member): Promise<boolean> {
    const sid = member.sessionId;
    if (!sid) return false;
    const res = await this.fetchFn(
      `${this.baseUrl}/api/session/${sid}/interrupt?resume=false`,
      { method: "POST", headers: this.headers(false) },
    );
    if (!res.ok) return false;
    // Stop the stuck timer right away; the interrupt event normally lands
    // on the stream a moment later and clears the rest.
    this.lastActivity.delete(sid);
    this.stuckWarned.delete(sid);
    this.replies.forgetExecution(sid);
    const body: unknown = await res.json().catch(() => null);
    if (isRecord(body)) {
      const inner = isRecord(body.data) ? body.data : body;
      if (inner.interrupted === false) return false;
    }
    return true;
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

    // `form.created` carries its sessionID INSIDE the form, so it must be
    // read before the sid guard below (which looks at the event root).
    if (type === "form.created") {
      const pending = questionFormFromEvent(body);
      if (pending && !this.answeredForms.has(pending.id)) this.questionForms.set(pending.sessionID, pending);
      return;
    }
    if (
      type === "form.replied" ||
      type === "form.deleted" ||
      type === "form.cancelled"
    ) {
      // v2 payload: {id, sessionID, answer?} — no nested `form` object.
      const formId = str(isRecord(body.form) ? body.form.id : body.id);
      const sidFromEvent = str(body.sessionID) ?? str(body.sessionId);
      let member = sidFromEvent ? this.bySession.get(sidFromEvent) : undefined;
      if (formId) {
        for (const [key, form] of this.questionForms) {
          if (form.id === formId) {
            this.questionForms.delete(key);
            // Answered/closed in the member's own window: the hub must
            // drop its pending-question state or the Web keeps routing
            // every plain human message as an answer to this form.
            member = member ?? this.bySession.get(key);
          }
        }
      }
      // Even if form.created was missed (e.g. adapter restarted while the
      // form was pending), a form reply on a roster session means the
      // question is no longer waiting — clear the hub state via sessionID.
      if (member) this.questionResolvedCb?.(member.name);
      return;
    }

    const sid =
      str(body.sessionID) ?? str(body.sessionId) ??
      str(data.sessionID) ?? str(data.sessionId);
    if (!sid) return;
    const member = this.bySession.get(sid);
    if (!member) return; // 非名册会话：忽略

    // Keep the last-seen timestamp even after the execution ends, so the
    // status line can show how long the member has been idle.
    this.lastSeen.set(sid, Date.now());

    // Stuck watchdog bookkeeping: track only while an execution is live.
    if (type === "session.execution.started" || type === "session.step.started") {
      this.lastActivity.set(sid, Date.now());
      this.stuckWarned.delete(sid);
    } else if (
      type === "session.execution.succeeded" ||
      type === "session.execution.failed" ||
      type === "session.execution.interrupted"
    ) {
      this.lastActivity.delete(sid);
      this.stuckWarned.delete(sid);
      this.replies.forgetExecution(sid);
    } else if (this.lastActivity.has(sid)) {
      this.lastActivity.set(sid, Date.now());
      this.stuckWarned.delete(sid);
    }

    switch (type) {
      case "session.inbox.delivered": {
        // The service just started consuming one queued item: look up the
        // round we tagged that item with and make it the session's active
        // round, so its replies can echo the exact [Rn].
        const inboxId = str(body.inboxID) ?? str(data.inboxID);
        if (inboxId !== undefined) {
          this.replies.consume(inboxId, sid);
        }
        return;
      }
      case "session.text.delta": {
        const messageId =
          str(body.assistantMessageID) ?? str(body.messageId) ??
          str(data.assistantMessageID) ?? str(data.messageId);
        if (!messageId || this.replies.isDone(messageId)) return;
        const text = str(body.delta) ?? str(body.text) ??
          str(data.delta) ?? str(data.text) ?? "";
        const ord = String(body.ordinal ?? data.ordinal ?? 0);
        this.replies.appendPart(sid, `${messageId}|${ord}`, text);
        return;
      }
      case "session.text.ended": {
        // Full part text — authoritative overwrite of the delta stream.
        const messageId =
          str(body.assistantMessageID) ?? str(body.messageId) ??
          str(data.assistantMessageID) ?? str(data.messageId);
        if (!messageId || this.replies.isDone(messageId)) return;
        const text = str(body.text) ?? str(data.text);
        if (text === undefined) return;
        const ord = String(body.ordinal ?? data.ordinal ?? 0);
        this.replies.setPart(sid, `${messageId}|${ord}`, text);
        return;
      }
      case "session.tool.called": {
        // A `question` call carries the panel the human must answer.
        // Surface it NOW: the tool blocks until answered, so neither
        // `step.ended` nor `execution.succeeded` fires while it waits —
        // which is why the whole turn (text included)used to vanish.
        const rendered = renderQuestions(body.input, member.name);
        if (rendered !== null) {
          const mid =
            str(body.assistantMessageID) ?? str(body.messageId) ?? sid;
          if (!this.replies.isDone(mid)) {
            this.replies.setPart(sid, `${mid}|question`, rendered);
          }
          this.flush(sid, member);
        }
        return;
      }
      case "session.step.ended":
        // This assistantmessage is complete: flush it as its own reply
        // instead of hoarding every step of a long run until
        // `execution.succeeded` — minutes away for a tool-heavy turn,
        // and never while a question blocks. An empty buffer is a no-op,
        // so overlapping flushes cannot double-post.
        this.flush(sid, member);
        return;
      case "session.execution.succeeded":
        this.flush(sid, member); // final sweep; usually already empty
        return;
      case "session.execution.failed":
      case "session.execution.interrupted":
        this.replies.clearPending(sid); // 失败的在途文本不许流入下一轮
        return;
      case "session.revert.staged":
      case "session.revert.committed": {
        // OpenCode `/undo` reverted the session. Dedupe the staged→committed
        // pair by the boundary message id, then let the hub retract the
        // matching group message.
        const revert = isRecord(body.revert) ? body.revert : null;
        const revertId = str(revert?.messageID) ?? str(body.to);
        if (revertId !== undefined && this.lastRevertId.get(sid) === revertId) {
          return;
        }
        if (revertId !== undefined) this.lastRevertId.set(sid, revertId);
        this.revertCb?.(member.name);
        return;
      }
      case "session.revert.cleared":
        this.lastRevertId.delete(sid);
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
          rememberBounded(this.seenInbox, inboxId);
        }
        const round = this.humanCb?.(member.name, text);
        // Window-typed speech opens a round too: tag its inbox item so the
        // reply echoes the exact [Rn] instead of falling back to the heuristic.
        if (inboxId && typeof round === "number") {
          this.replies.tagDelivery(inboxId, round);
        }
        return;
      }
      default:
        return;
    }
  }

  /**
   * Emit everything buffered for one session as a single reply, then clear
   * it. `ReplyBuffer.flush` is idempotent by construction: an empty buffer
   * emits nothing, so `step.ended`, a `question` call and
   * `execution.succeeded` can all fire for the same turn without
   * double-posting — each just sweeps whatever the previous one left.
   */
  private flush(sid: string, member: Member): void {
    const text = this.replies.flush(sid);
    if (text !== null) this.cb?.(member.name, text);
  }
}
