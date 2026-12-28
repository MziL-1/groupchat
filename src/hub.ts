import { randomUUID } from "node:crypto";
import { buildEnvelope, parseMentions } from "./addressing.js";
import type { GroupAdapter } from "./adapters/adapter.js";
import type { GroupMessage, History } from "./history.js";
import { detectLoop, WINDOW_CAP, type LoopEntry } from "./loopGuard.js";
import type { Memory } from "./memory.js";
import { RoundBudget } from "./rounds.js";
import type { GroupConfig, Member, ModelRef } from "./types.js";
import { pickPrimaryStatus, type MemberStatus } from "./web/memberStatus.js";

/** Notices are ephemeral — only the tail of this many entries is kept. */
const NOTICE_CAP = 500;

/** `12s 前活动` / `3m 前活动` / `2h 前活动`；从未活动为空串。 */
function formatAgo(ts: number | null, now: number): string {
  if (ts === null) return "";
  const sec = Math.max(0, Math.round((now - ts) / 1000));
  if (sec < 60) return `${sec}s 前活动`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m 前活动`;
  return `${Math.floor(min / 60)}h 前活动`;
}

/**
 * Leading round echo a reply may carry (B): `[R3] @b …` or `@b [R3] …`.
 * Only the `[Rn]` token is removed; an `@mention` before it stays intact.
 */
const ROUND_ECHO = /^((?:@\S+\s+)?)\[R(\d+)\]\s*/;

function splitRoundEcho(text: string): { text: string; round: number | null } {
  const match = ROUND_ECHO.exec(text);
  if (!match) return { text, round: null };
  return {
    text: `${match[1] ?? ""}${text.slice(match[0].length)}`,
    round: Number(match[2]),
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Hub — the routing core of the group chat.
 *
 * Routing pipeline: `parseMentions` → `history.append` → `budget.charge`
 * → target `adapter.deliver`. History is appended before delivery so the
 * envelope carries the very message being delivered; only addressed agent
 * replies charge the round budget.
 *
 * `notice` is a bounded tail buffer of `{level, text}` entries. Both UIs
 * read it through `noticesAfter(absoluteCursor)`; trimming advances
 * `noticeBase` so indices never shift under a reader's feet.
 */
export class Hub {
  /**
   * Round budget — **reassigned** by `reload` when `maxTurns` changes
   * (callers must read it through `hub.budget`, which every caller does).
   */
  budget: RoundBudget;
  notice: Array<{ level: "info" | "warn"; text: string }> = [];
  /** Absolute index of `notice[0]`; grows as the tail buffer trims. */
  noticeBase = 0;

  private readonly adapters: Record<string, GroupAdapter>;
  private readonly history: History;
  private readonly factory?: (member: Member) => GroupAdapter | null;
  /** This room's shared knowledge base; rendered into every envelope. */
  private readonly memory?: Memory;
  /**
   * 成员名 → 当前模型（模型状态的单一事实来源）：构造与 `/reload`
   * 回配置默认，`setModel`（`/model` 命令）写入运行时值；适配器侧
   * 只存自己生效的那份，由 hub 分派保持同步。
   */
  private readonly models = new Map<string, ModelRef>();
  private cfg_: GroupConfig;
  /** Round number opened by humanSay calls; 0 before any human speech. */
  private roundNo = 0;
  /** Per-member history index already delivered — feeds the incremental `since`. */
  private readonly delivered = new Map<string, number>();
    /** Per-member round of their last reply — fallback heuristic when `[Rn]` is missing. */
  private readonly lastReplyRound = new Map<string, number>();
  /**
   * Members already told "that did not go out" — D3, once per round.
   *
   * Delivery failures and late replies are silent to their author by
   * default: the panel sees a notice, the agent seesnothing and cannot
   * tell whether anyone heard it. The guard keeps a persistently broken
   * adapter from turning failure into an injection → reply → failure
   * loop, and it resets with every new round so a later, genuinely new
   * failure is reported again.
   */
  private readonly receipted = new Set<string>();
  /**
   * Members named with `@` in a round that has not heard back from them
   * yet — `name → round`. Broadcasts deliberately do NOT enter this map:
   * staying quiet after a broadcast is a normal answer, staying quiet
   * after being named is what leaves the group waiting. Fed by
   * `humanSay`/`agentReply`, cleared the moment the member speaks, and
   * reported once per round open by `reportLagging`.
   */
  private readonly awaiting = new Map<string, number>();
  /** Most recently surfaced OpenCode question; a human's next plain message answers it. */
  private pendingQuestionMember: string | null = null;
  /**
   *互认循环检测窗口（M4）：自上次人类发言以来的 agent→agent 消息，
   * 只收带投递目标的（不带目标的消息投不出去，喂不活循环）。
   * `humanSay` 清窗——人类话语是天然的复位点。
   */
  private readonly loopWindow: LoopEntry[] = [];
  /**
   * 循环熔断开关：触发后 agent→agent 投递暂停（历史照记、UI 照显、
   * 不计预算），直到人类发言或 `/resume` 复位。
   */
  private loopPaused = false;
  /**
   * Active `/task` mode: agents relay to their peers on every reply until a
   * hard step cap, with a progress notice every `reportEvery` steps.
   */
  private task: {
    goal: string;
    steps: number;
    maxSteps: number;
    reportEvery: number;
  } | null = null;

  constructor(
    cfg: GroupConfig,
    adapters: Record<string, GroupAdapter>,
    history: History,
    budget: RoundBudget,
    factory?: (member: Member) => GroupAdapter | null,
    memory?: Memory,
  ) {
    this.cfg_ = cfg;
    this.adapters = adapters;
    this.history = history;
    this.budget = budget;
    this.factory = factory;
    this.memory = memory;

    for (const member of cfg.members) {
      const adapter = adapters[member.name];
      if (adapter) {
        this.attach(member.name, adapter);
      } else {
        this.warnMissing(member);
      }
    }

    // 模型映射初始化：opencode 成员带回配置默认，其余成员无映射（null）
    for (const member of cfg.members) {
      const def = this.defaultModelFor(cfg, member);
      if (def) this.models.set(member.name, def);
    }
  }

  /** Current config; swapped in place by `reload`. */
  get cfg(): GroupConfig {
    return this.cfg_;
  }

  /** Member whose latest OpenCode question still awaits a human answer. */
  get pendingQuestion(): string | null {
    return this.pendingQuestionMember;
  }

  /**
   * 成员当前模型：配置默认或 `/model` 切换后的运行时值；
   * 无配置且未切换过（含人类与非 opencode 成员）返回 `null`。
   */
  modelOf(name: string): ModelRef | null {
    return this.models.get(name) ?? null;
  }

  /**
   * 运行时切换成员模型：先查名册成员与其适配器的 `setModel` 能力，
   * 任一不满足返回 `false` 且**不改映射**；通过则分派给适配器
   * （只改状态、下一条投递生效）并更新映射，返回 `true`。
   */
  setModel(name: string, model: ModelRef): boolean {
    const member = this.cfg_.members.find((m) => m.name === name);
    if (!member) return false;
    const adapter = this.adapters[name];
    if (!adapter || typeof adapter.setModel !== "function") return false;
    adapter.setModel(member, model);
    this.models.set(name, model);
    return true;
  }

  /** 该成员的配置默认：仅 opencode 成员且配置了 `opencode.model` 才有，否则 `null`。 */
  private defaultModelFor(cfg: GroupConfig, member: Member): ModelRef | null {
    return member.type === "opencode" ? (cfg.opencode.model ?? null) : null;
  }

  /**
   * Human speech: always opens a new round, then routes by @mention —
   * no `@` at all broadcasts to the whole roster (minus the sender).
   * Human deliveries never charge the budget.
   *
   * `source` names the member window the human typed this into (the
   * `onHuman` path); speech from the panel/web omits it. A window
   * message WITHOUT `@` is a one-to-one with that member: it still
   * counts as the human's group speech (history + panel, `to` records
   * the member it was said to) but is delivered to nobody — the source
   * window already carries the original text, so injecting an envelope
   * back would show the human their own message twice. An explicit `@`
   * keeps the normal addressing rules, source window included: an
   * addressed member is always told.
   */
  humanSay(
    text: string,
    source?: string,
    mode: "queue" | "steer" = "steer",
    images?: GroupMessage["images"],
  ): number {
    // 人类发言即复位循环熔断：清窗、恢复投递（若曾熔断，告知一声）。
    this.loopWindow.length = 0;
    if (this.loopPaused) {
      this.loopPaused = false;
      this.notice.push({
        level: "info",
        text: "▶ 已恢复 agent→agent 投递（人类发言复位循环熔断）",
      });
    }
    if (!source && !images?.length && this.pendingQuestionMember && !text.startsWith("/")) {
      const memberName = this.pendingQuestionMember;
      this.budget.openRound();
      this.roundNo++;
      this.receipted.clear();
      const from = this.humanName();
      this.append(from, [memberName], text, "human", this.roundNo);
      void this.answerQuestion(memberName, text).then((ok) => {
        if (ok) {
          if (this.pendingQuestionMember === memberName) {
            this.pendingQuestionMember = null;
          }
          this.notice.push({ level: "info", text: `已在群聊中回答 ${memberName} 的问题` });
          return;
        }
        // 待答状态已不在（多半问题已在成员窗口里答过）：不能把这句吞掉，
        // 清掉过期状态后按普通发言投递。
        if (this.pendingQuestionMember !== memberName) {
          this.notice.push({
            level: "info",
            text: `${memberName} 已没有待答提问——你这条按普通发言投递`,
          });
          const roster = this.roster();
          const mentions = parseMentions(text, roster);
          const targets = (mentions.length > 0 ? mentions : roster).filter(
            (name) => name !== from,
          );
          if (mentions.length > 0) {
            for (const name of targets) this.awaiting.set(name, this.roundNo);
          }
          this.deliver(from, targets, mode);
          return;
        }
        this.notice.push({
          level: "warn",
          text: `${memberName} 的问题回答失败；请重新发送答案`,
        });
      });
      return this.roundNo;
    }
this.budget.openRound();
    this.roundNo++;
    this.receipted.clear(); // one "did not go out" receipt per member per round
    const from = this.humanName();
    const roster = this.roster();
    const mentions = parseMentions(text, roster);
    const addressed = mentions.length > 0;
    // `to` = who this was said to; delivery targets derive from it.
    const to = (addressed ? mentions : source ? [source] : roster).filter(
      (name) => name !== from,
    );
    if (images?.length && !source) {
      to.splice(0, to.length, ...roster.filter((name) => name !== from));
    }
    // Unaddressed window speech goes back nowhere (see the doc above).
    const targets = addressed || source === undefined ? to : [];
    // 谁掉队：被点名的人进入等待表；广播不进入（沉默是正常回答）。
    if (addressed) {
      for (const name of to) this.awaiting.set(name, this.roundNo);
    }
    this.append(from, to, text, "human", this.roundNo, false, images);
    // Human speech preempts at the next step boundary: a late reply to an
    // already-advanced conversation is worse than dropping the old task.
    // `/queue @x …` opts into mode=queue for a task that must finish intact.
    this.deliver(from, targets, mode, images);
    this.reportLagging();
    return this.roundNo;
  }

  /**
   * Retract one human message (web "撤回" button or OpenCode `/undo`
   * revert). The row stays in history with `retracted: true` for the UI,
   * but is excluded from future envelopes. If the message opened the
   * current round, the round counter rolls back so a resend reuses the
   * same round number instead of becoming a brand-new round.
   */
  retract(messageId: string): boolean {
    const all = this.history.all();
    const target = all.find((m) => m.id === messageId);
    if (!target || target.kind !== "human" || target.retracted) return false;
    if (!this.history.retract(messageId)) return false;
    if (target.round !== null && target.round === this.roundNo) {
      this.roundNo -= 1;
      for (const [name, round] of this.awaiting) {
        if (round === target.round) this.awaiting.delete(name);
      }
    }
    this.notice.push({ level: "info", text: "↩ 已撤回一条消息" });
    return true;
  }

  /**
   * A member's OpenCode session reverted (via `/undo`): retract the most
   * recent human message that had been delivered to that member's window
   * (or typed there), so the group chat mirrors the revert.
   */
  private handleRevert(memberName: string): void {
    const all = this.history.all();
    for (let i = all.length - 1; i >= 0; i--) {
      const message = all[i]!;
      if (
        message.kind === "human" &&
        !message.retracted &&
        message.to.includes(memberName)
      ) {
        this.retract(message.id);
        return;
      }
    }
  }

  /**
   * Agent speech: always lands on screen; only mentioned members are
   * delivered to. (The round budget is advisory — delivery proceeds.)
   *
   * Late replies (M1): an agent may echo the round it is answering as
   * `[Rn]` (B, exact → late when `n < current`). Without the echo, a member
   * that was silent for ≥2 rounds and suddenly speaks falls back to the
   * lag heuristic (A). A late reply is recorded with `late: true` for the
   * UI, but never delivered, never charged, and excluded from later
   * envelopes (addressing filters it).
   *
   * Task mode (M2): while a `/task` is active, a reply with no `@` is
   * relayed to every other agent member so they can see each other's
   * output and continue; every reply bumps the step count, a progress
   * notice is pushed every `reportEvery` steps, and the task stops at the
   * hard cap. Saying "任务完成" ends it early.
   */
  agentReply(memberName: string, text: string): void {
    const parsed = splitRoundEcho(text);
    const body = parsed.text;
    if (body.includes("❓ 提问")) {
      this.pendingQuestionMember = memberName;
      this.notice.push({
        level: "info",
        text: `❓ ${memberName} 有待回答的问题：请直接在群聊中回复，或使用 /answer @${memberName} <答案>`,
      });
    }
    const round = this.currentRound();
    const last = this.lastReplyRound.get(memberName);
    const late =
      round !== null &&
      (parsed.round !== null
        ? parsed.round < round
        : last !== undefined && round - last >= 2);
    const replyRound = parsed.round ?? round;
    let targets = parseMentions(body, this.roster()).filter(
      (name) => name !== memberName,
    );
    const completed =
      this.task !== null &&
      !late &&
      (body.includes("任务完成") || body.includes("任务已完成"));
    // 谁掉队：显式点名进入等待表（任务模式的顺次转发不算"被点名"）。
    if (round !== null && targets.length > 0) {
      for (const name of targets) this.awaiting.set(name, round);
    }
    // Task mode: no explicit @ means "relay to the team" instead of
    // history-only; an explicit @ keeps normal addressing.
    if (this.task !== null && !late && !completed && targets.length === 0) {
      targets = this.cfg_.members
        .filter((m) => m.type !== "human" && m.name !== memberName)
        .map((m) => m.name);
    }
    this.append(memberName, targets, body, "agent", replyRound, late);
    this.awaiting.delete(memberName); // 它开口了，不再是"还在等"
    if (round !== null) {
      this.lastReplyRound.set(memberName, round);
    } else if (replyRound !== null) {
      this.lastReplyRound.set(memberName, replyRound);
    }

    if (late) {
      this.notice.push({
        level: "info",
        text: `⏰ ${memberName} 的回复属第 ${replyRound ?? "?"} 轮，判定迟到：不投递、不计预算、不进后续信封`,
      });
      // D3: the author used to learn nothing — it would sit waiting for a
      // reaction that can never come. Tell it once, so a genuine correction
      // can be re-sent instead of vanishing into the history.
      this.receipt(
        memberName,
        `[GroupChat] 你刚才那条被判迟到（第 ${replyRound ?? "?"} 轮 / 当前第 ${round ?? "?"} 轮）：` +
          `已记入群历史，但没有投递给其他成员、也不会出现在后续信封里。` +
          `若含关键更正，请重发一次并带上当前轮次 [R${round ?? "?"}]。`,
      );
      return;
    }

    if (completed) {
      this.stopTask("成员宣告任务完成");
      return;
    }
    if (this.task !== null) {
      const task = this.task;
      if (task.steps >= task.maxSteps) {
        this.stopTask(`达到硬上限 ${task.maxSteps} 步`);
        return;
      }
      task.steps++;
      if (task.steps % task.reportEvery === 0) {
        this.notice.push({
          level: "info",
          text: `📋 任务进度（第 ${task.steps}/${task.maxSteps} 步）：${task.goal}`,
        });
      }
    }

    if (targets.length === 0) return;

    // M4 循环熔断（loopGuard）：只在任务外检测——/task 有 12 步硬上限，
    // 且任务进度播报（数字剥掉后高度相似）会误判。命中后本条照常入历史
    // （上面已 append），但不投递、不计预算；熔断期间到达的"迟到一跳"
    // 同样只入历史——循环是投递喂出来的，掐断链路循环就停。
    if (this.task === null) {
      if (this.loopPaused) {
        this.suppressForLoop(memberName, targets, round);
        return;
      }
      this.loopWindow.push({ from: memberName, to: targets, text: body });
      if (this.loopWindow.length > WINDOW_CAP) this.loopWindow.shift();
      const verdict = detectLoop(this.loopWindow);
      if (verdict.triggered) {
        this.loopPaused = true;
        this.notice.push({
          level: "warn",
          text:
            `🛑 检测到疑似互认循环（末 5 条中 ≥4 条为确认类话语；最高相似度 ` +
            `${verdict.similarity.toFixed(2)}；涉及 ${verdict.members.join("、")}）：` +
            "本条已入历史未投递，agent→agent 投递已暂停；人类发言或 /resume 恢复",
        });
        this.suppressForLoop(memberName, targets, round);
        return;
      }
    }

    // Advisory cap only: delivery always proceeds (the old hard stop refused
    // until a human spoke, which froze autonomous runs).
    this.budget.charge();
    if (this.budget.consumedSoftCap()) {
      const { used, max } = this.budget.state();
      this.notice.push({
        level: "warn",
        text: `⚠ 本轮已用 ${used} 轮，超过参考上限 ${max}——继续放行（不再等你发言）`,
      });
    }
    this.deliver(memberName, targets, "queue");
  }

  /**
   * 熔断命中后的收尾：撤掉本条刚挂上的"掉队"标记——消息没投出去，
   * 不能让被点名者永远等一个到不了的问题——并给发言者回执说明原因
   * 与恢复方式（D3 同款：回执失败被吞，面板已有 notice）。
   */
  private suppressForLoop(
    memberName: string,
    targets: string[],
    round: number | null,
  ): void {
    if (round !== null) {
      for (const name of targets) {
        if (this.awaiting.get(name) === round) this.awaiting.delete(name);
      }
    }
    this.receipt(
      memberName,
      `[GroupChat] 互认循环熔断：你这条已记入群历史，但未投递给 ${targets.join("、")}。` +
        "后续 agent→agent 投递已暂停，等人类发言或 /resume 恢复。",
    );
  }

  /**
   * 手动复位循环熔断（`/resume`）：恢复 agent→agent 投递并清窗。
   * 返回 false 表示当前没有熔断（幂等，重复调用无副作用）。
   */
  resumeLoopGuard(): boolean {
    if (!this.loopPaused) return false;
    this.loopPaused = false;
    this.loopWindow.length = 0;
    this.notice.push({
      level: "info",
      text: "▶ 已恢复 agent→agent 投递（/resume 手动复位）",
    });
    return true;
  }

  /** 循环熔断是否正在拦投递（`/status`、测试用）。 */
  get loopGuardPaused(): boolean {
    return this.loopPaused;
  }

  /** 房间共享记忆实例（供 Web 扩展接口读写；测试可注入）。 */
  get memoryStore(): Memory | undefined {
    return this.memory;
  }

  /**
   * 每个 agent 成员的当前状态：与前端共用 `MemberStatus` 形状与优先级
   * （卡住 > 等你回答 > 等回复 > 执行中 > 空闲），人类成员不在结果里。
   */
  memberStatuses(): Record<string, MemberStatus> {
    const now = Date.now();
    const out: Record<string, MemberStatus> = {};
    for (const member of this.cfg_.members) {
      if (member.type === "human") continue;
      const adapterStatus = this.adapters[member.name]?.status?.(member) ?? null;
      const lastActiveAt = adapterStatus?.lastActiveAt ?? null;
      const ago = formatAgo(lastActiveAt, now);
      const waiting = this.awaiting.get(member.name);
      const candidates: MemberStatus[] = [];
      if (adapterStatus?.stuck) {
        const sec =
          lastActiveAt === null
            ? 0
            : Math.max(0, Math.round((now - lastActiveAt) / 1000));
        candidates.push({ kind: "stuck", detail: `${sec}s 无进展` });
      }
      if (
        adapterStatus?.awaitingAnswer ||
        this.pendingQuestionMember === member.name
      ) {
        candidates.push({ kind: "awaiting_answer", detail: ago });
      }
      if (waiting !== undefined) {
        candidates.push({
          kind: "awaiting_reply",
          detail: `已 ${Math.max(0, this.roundNo - waiting)} 轮`,
        });
      }
      if (adapterStatus?.executing) {
        candidates.push({ kind: "running", detail: ago });
      }
      candidates.push({ kind: "idle", detail: ago });
      const picked = pickPrimaryStatus(candidates);
      if (picked) out[member.name] = picked;
    }
    return out;
  }

  /**
   * Start `/task` mode: broadcast the goal to every agent, then relay each
   * reply to the team (unless it @s someone specific) up to `maxSteps`.
   */
  startTask(goal: string, maxSteps = 12, reportEvery = 5): void {
    this.task = { goal, steps: 0, maxSteps, reportEvery };
    this.notice.push({
      level: "info",
      text: `🚀 任务开始：${goal}（硬上限 ${maxSteps} 步，每 ${reportEvery} 步汇报）`,
    });
    this.humanSay(
      `@all 【任务】${goal}\n请协作推进，每人说明进展；完成时在回复里写「任务完成」。`,
    );
  }

  /** Stop the active task (no-op when none is running). */
  stopTask(reason?: string): void {
    if (this.task === null) return;
    const goal = this.task.goal;
    this.task = null;
    this.notice.push({
      level: "info",
      text: `⏹ 任务结束：${goal}${reason === undefined ? "" : `（${reason}）`}`,
    });
  }

  /** Current task snapshot for `/task` / `/status`; null when idle. */
  taskState(): {
    goal: string;
    steps: number;
    maxSteps: number;
    reportEvery: number;
  } | null {
    return this.task === null ? null : { ...this.task };
  }

  /**
   * Human interjection: delivers only to mentioned members with mode
   * `"steer"`, never opens (nor charges) the round — a live round keeps
   * its spend. Unaddressed steer warns instead of broadcasting.
   */
  steer(text: string): void {
    const from = this.humanName();
    const targets = parseMentions(text, this.roster()).filter(
      (name) => name !== from,
    );
    this.append(from, targets, text, "human", this.currentRound());

    if (targets.length === 0) {
      this.notice.push({
        level: "warn",
        text: "⚠ steer 未 @ 任何成员，未投递",
      });
      return;
    }
    this.deliver(from, targets, "steer");
  }

  /**
   * Reply to a member's pending `question` tool call from the group. Returns
   * false (with a warn notice) when the member has no adapter, no support,
   * or no question waiting — the command echoes that back to the human.
   */
  async answerQuestion(memberName: string, answer: string): Promise<boolean> {
    const member = this.cfg_.members.find((m) => m.name === memberName);
    const adapter = this.adapters[memberName];
    if (!member || !adapter?.answerQuestion) {
      this.warn(`${memberName} 不支持群里回答提问`);
      return false;
    }
    try {
      const ok = await adapter.answerQuestion(member, answer);
      if (ok && this.pendingQuestionMember === memberName) {
        this.pendingQuestionMember = null;
      }
      if (!ok) this.warn(`${memberName} 当前没有待答提问`);
      return ok;
    } catch (error) {
      this.warn(`回投答案给 ${memberName} 失败: ${errorMessage(error)}`);
      return false;
    }
  }

  /**
   * Stop a member's in-flight execution from the group (long tool / runaway
   * run). Returns false with a warn notice when the member has no adapter,
   * no interrupt capability, or the service reports nothing was running.
   */
  async interrupt(memberName: string): Promise<boolean> {
    const member = this.cfg_.members.find((m) => m.name === memberName);
    const adapter = this.adapters[memberName];
    if (!member || !adapter?.interrupt) {
      this.warn(`${memberName} 不支持中断执行`);
      return false;
    }
    try {
      const ok = await adapter.interrupt(member);
      if (!ok) this.warn(`${memberName} 当前没有正在执行的任务`);
      return ok;
    } catch (error) {
      this.warn(`中断 ${memberName} 失败: ${errorMessage(error)}`);
      return false;
    }
  }

  /**
   * Swap the config — four cross-cutting behaviors beyond add/remove:
   *  1. **Session continuity**: `sessionId`s are carried over by name for
   *     retained members of the same type (`loadConfig` yields fresh
   *     member objects with no id; README promises reuse "for the rest of
   *     this run"). A type change does NOT inherit the old id — it belongs
   *     to the previous adapter's world.
   *  2. **maxTurns is live**: when `maxTurns` changed the budget is
   *     rebuilt as a fresh `RoundBudget(maxTurns)` — the same usage-reset
   *     semantics as startup, so `/status` shows the new cap immediately.
   *     An unchanged `maxTurns` keeps the live round's spend.
   *  3. **Type change swaps the adapter**: a retained member whose `type`
   *     changed stops its old adapter and gets a new one through the same
   *     `factory` path used for added names (otherwise a dsh→opencode edit
   *     would keep talking through the stale adapter).
   *  4. **模型复位**: `/model` 的运行时选择不跨 reload 存活——映射按新
   *     cfg 重建回配置默认，并同步分派给带 `setModel` 能力的适配器。
   *
   * Plain removals stop the removed member's adapter; added members are
   * started via the `factory` constructor param. A factory that has no
   * adapter (or no factory at all) downgrades the member with a warn
   * notice — never a throw. The `human` type never warns: humans only
   * ever speak, they have no adapter by design.
   */
  reload(cfg: GroupConfig): void {
    const previous = this.cfg_;
    const prevByName = new Map(previous.members.map((m) => [m.name, m]));

    // (1) 会话连续性：按名带回 sessionId（类型相同才继承）
    for (const member of cfg.members) {
      const prev = prevByName.get(member.name);
      if (
        prev &&
        prev.type === member.type &&
        prev.sessionId &&
        !member.sessionId
      ) {
        member.sessionId = prev.sessionId;
      }
    }
    this.cfg_ = cfg;

    // (2) maxTurns 变了 → 按新上限重建预算（启动语义：清零重来）
    if (cfg.maxTurns !== previous.maxTurns) {
      this.budget = new RoundBudget(cfg.maxTurns);
    }

    const nextNames = new Set(cfg.members.map((m) => m.name));

    // (3) 移除的成员：停掉适配器
    for (const member of previous.members) {
      if (nextNames.has(member.name)) continue;
      const adapter = this.adapters[member.name];
      if (!adapter) continue;
      delete this.adapters[member.name];
      this.safeStop(member.name, adapter);
    }

    for (const member of cfg.members) {
      const prev = prevByName.get(member.name);
      // 类型没变的保留成员：适配器原样沿用
      if (prev && prev.type === member.type) continue;
      if (prev) {
        // (4) 类型变了：先停旧适配器，再走工厂重建
        const old = this.adapters[member.name];
        if (old) {
          delete this.adapters[member.name];
          this.safeStop(member.name, old);
        }
      }
      const adapter = this.factory?.(member) ?? null;
      if (adapter) {
        this.adapters[member.name] = adapter;
        this.attach(member.name, adapter);
      } else {
        this.warnMissing(member);
      }
    }

    // (5) 模型状态回配置默认——与适配器侧同步复位，两步：
    // ① 清空映射并按新 cfg 重建（运行时 /model 选择不跨 reload 存活）
    this.models.clear();
    for (const member of cfg.members) {
      const def = this.defaultModelFor(cfg, member);
      if (def) this.models.set(member.name, def);
    }
    // ② 把各自的默认分派给带 setModel 能力的适配器（含本轮工厂新建的）
    for (const member of cfg.members) {
      const adapter = this.adapters[member.name];
      if (adapter && typeof adapter.setModel === "function") {
        adapter.setModel(member, this.defaultModelFor(cfg, member));
      }
    }
  }

  /** Stop one adapter off-path: failures downgrade to a warn, never throw. */
  private safeStop(name: string, adapter: GroupAdapter): void {
    void adapter.stop().catch((error) => {
      this.warn(`${name} 适配器停止失败: ${errorMessage(error)}`);
    });
  }

  /** Wire an adapter into the loop (reply callback + lifecycle start). */
  private attach(name: string, adapter: GroupAdapter): void {
    adapter.onReply((memberName, text) => {
      this.agentReply(memberName, text);
    });
    // 人类直接在成员窗口打字 → 按设计计入群（开一轮、入历史）；带来源
    // 成员名，让 hub 能把"对该成员的单聊"与群发言区分开（无 @ 的窗口
    // 直发不回投，信封侧靠 metadata.groupchat 区分注入）。
    adapter.onHuman?.((memberName, text) => this.humanSay(text, memberName));
    // 问题表单在成员自己的窗口里被回答/关闭 → 清掉待回答状态，否则 Web
    // 会一直停在回答模式，后续发言全被当成答案投递失败。
    adapter.onQuestionResolved?.((memberName) => {
      if (this.pendingQuestionMember !== memberName) return;
      this.pendingQuestionMember = null;
      this.notice.push({
        level: "info",
        text: `✔ ${memberName} 的问题已解决，群聊回答状态已清除`,
      });
    });
    // OpenCode 窗口里 /undo 回退消息：把群聊里对应的那条人类消息也标为已撤回。
    adapter.onRevert?.((memberName) => this.handleRevert(memberName));
    void adapter.start().catch((error) => {
      this.warn(`${name} 适配器启动失败: ${errorMessage(error)}`);
    });
  }

  /** Memoized stop run — see `stopAll`. */
  private stopRun: Promise<void> | null = null;

  /**
   * Stop every attached adapter — the panel calls this on stdin EOF AND
   * on unmount (ink's Ctrl+C exit path unmounts without a process exit,
   * and raw mode swallows SIGINT), so long-lived handles (notably the
   * OpenCode SSE fetch stream) release the event loop and the process can
   * exit 0 on its own. Idempotent: the first call runs the loop, later
   * calls (EOF and unmount can each fire, in either order) await the same
   * run instead of re-stopping adapters. A failing stop downgrades to a
   * warn notice, never a throw, so one broken adapter can't strand the
   * shutdown of the rest.
   */
  async stopAll(): Promise<void> {
    if (this.stopRun) return this.stopRun;
    this.stopRun = (async () => {
      for (const [name, adapter] of Object.entries(this.adapters)) {
        try {
          await adapter.stop();
        } catch (error) {
          this.warn(`${name} 适配器停止失败: ${errorMessage(error)}`);
        }
      }
    })();
    return this.stopRun;
  }

  private warnMissing(member: Member): void {
    if (member.type === "human") return; // humans speak, they have no adapter
    this.warn(`${member.name}（${member.type}）适配器未就绪，已降级`);
  }

    private warn(text: string): void {
    this.notice.push({ level: "warn", text });
  }

  /**
   * Tell a member that something it authored did not go out — D3.
   *
   * Used for a failed delivery and for a reply judged late: both used
   * to be visible only in the panel, so the author kept waiting for a
   * reaction that could never arrive. The receipt is a plain prompt
   * (marked `metadata.groupchat` by the adapter, so it never reads as
   * human speech), sent with `steer` becauseit concerns the sender's
   * own next step. `receipted` caps it at one per member per round — a
   * persistently failing adapter must not turn into an injection →
* reply → failure loop — and a receipt whose own delivery fails is
   * swallowed: the panel already has the warning.
   */
  private receipt(to: string, text: string): void {
    if (this.roundNo === 0 || this.receipted.has(to)) return;
    const member = this.cfg_.members.find((m) => m.name === to);
    const adapter = this.adapters[to];
    if (!member || !adapter || member.type === "human") return;
    this.receipted.add(to);
    void adapter.deliver(member, text, "steer").catch(() => {});
  }

  /**
   * Push one "still waiting on …" notice per round open (D-C).
   *
   * Only members that were EXPLICITLY named and have not spoken since
   * appear: after a broadcast, silence is the expected answer, so it
   * must not read as someone lagging behind. The lag counts rounds
   * opened since the ping, so a merely slow member shows up once with
   * `1`, and a genuinely stuck one keeps appearing with a growing number
   * every round until it speaks or leaves the roster. Pushing it here
   * (rather than on a timer) means the reminder rides the same moment
   * the human advanced the conversation — exactly when "we moved on
   * without X" becomes observable.
   */
  private reportLagging(): void {
    const waiting = [...this.awaiting.entries()]
      .map(([name, since]) => ({ name, since, lag: this.roundNo - since }))
      .filter((entry) => entry.lag >= 1)
      .filter((entry) =>
        this.cfg_.members.some(
          (m) => m.name === entry.name && m.type !== "human",
        ),
      );
    if (waiting.length === 0) return;
    this.notice.push({
      level: "warn",
      text:
        "⏳ 还在等：" +
        waiting
          .map((e) => `${e.name}（第 ${e.since} 轮被点名，已 ${e.lag} 轮未回）`)
          .join("、"),
    });
  }

  /** Absolute index just past the last notice — store this as a cursor. */
  get noticeEnd(): number {
    return this.noticeBase + this.notice.length;
  }

  /**
   * Read notices newer than an absolute cursor, trimming the tail buffer
   * first. Trimming shifts array indices but never absolute positions, so
   * two independent readers (panel + web SSE) keep their own cursors
   * without either clearing the other's view or the buffer growing forever.
   */
  noticesAfter(absoluteCursor: number): Array<{
    level: "info" | "warn";
    text: string;
  }> {
    const excess = this.notice.length - NOTICE_CAP;
    if (excess > 0) {
      this.notice.splice(0, excess);
      this.noticeBase += excess;
    }
    const start = Math.max(
      0,
      Math.min(this.notice.length, absoluteCursor - this.noticeBase),
    );
    return this.notice.slice(start);
  }

  /** Build one envelope per target and hand it to that member's adapter. */
  private deliver(
    from: string,
    targets: string[],
    mode: "queue" | "steer",
    images?: GroupMessage["images"],
  ): void {
    if (targets.length === 0) return;
    // Read once for every target: the history only grows between the
    // envelopes of one delivery, so N targets used to mean N identical
    // full-file reads for one message.
    const history = this.history.all();
    const round = this.currentRound();
    // D2: who has answered this round (late replies excluded).
    const replied =
      round === null
        ? undefined
        : [
            ...new Set(
              history
                .filter(
                  (m) => m.kind === "agent" && m.round === round && !m.late,
                )
                .map((m) => m.from),
            ),
          ];
    // M1 "只标不删":late replies stay out of the recent window but ride
    // along in their own section, so an important correction still reaches
    // the group instead of vanishing for everyone but the human. Capped at
    // the last five so a long stall cannot bloat every envelope.
    const lateReplies =
      round === null
        ? []
        : history
            .filter(
              (m) =>
                m.kind === "agent" &&
                m.late === true &&
                (m.round ?? 0) < round,
            )
            .slice(-5);
    for (const name of targets) {
      const member = this.cfg_.members.find((m) => m.name === name);
      if (!member) continue; // parseMentions only yields roster names
      if (images?.length && member.type !== "opencode") {
        this.receipt(from, `[GroupChat] ${name} 的适配器目前不支持图片输入；文字已记录，但图片未投递给该成员。`);
        continue;
      }
      const adapter = this.adapters[name];
      if (!adapter) {
        if (member.type !=="human") {
          this.warn(`${name} 无适配器，消息未投递`);
        }
        this.receipt(
          from,
          `[GroupChat] ${name} 没有适配器，你这条没有投递给它——它在群里不会看到。`,
        );
        continue;
      }
      // D1: first delivery falls back to the context window; after that
      // each member only gets what landed since their last delivery.
      const since = this.delivered.get(name);
      const envelope = buildEnvelope(name, from, history, this.cfg_, {
        since,
        round,
        replied,
        memory: this.memory?.render(),
        late: lateReplies,
      });
      // Advance synchronously so two deliveries in the same tick stay
      // incremental; the catch below rolls it back when delivery fails.
      this.delivered.set(name, history.length);
      void adapter.deliver(member, envelope, mode, round, images).catch((error) => {
        // Roll the cursor back sothe messages this delivery never
        // carried are picked up by the next envelope instead of being
        // skipped forever. Advancing synchronously (ratherthan in a
        // `.then`) keeps two deliveries in the same tick incremental.
        if (since === undefined) this.delivered.delete(name);
        else this.delivered.set(name, since);
        this.warn(`投递给 ${name} 失败: ${errorMessage(error)}`);
        this.receipt(
          from,
          `[GroupChat] 你上一条没有投递给 ${name}：${errorMessage(error)}。` +
            `它已记入群历史，但对方不会自动收到——确认它可用后请重发一次。`,
        );
      });
    }
  }

  private append(
    from: string,
    to: string[],
    text: string,
    kind: "human" | "agent",
    round: number | null,
    late = false,
    images?: GroupMessage["images"],
  ): void {
    const message: GroupMessage = {
      id: randomUUID(),
      ts: Date.now(),
      from,
      to,
      text,
      ...(images && images.length > 0 ? { images } : {}),
      kind,
      round,
      ...(late ? { late: true } : {}),
    };
    this.history.append(message);
  }

  private roster(): string[] {
    return this.cfg_.members.map((m) => m.name);
  }

  private humanName(): string {
    return this.cfg_.members.find((m) => m.type === "human")?.name ?? "you";
  }

  /** The round currently open, or null before any human speech. */
  private currentRound(): number | null {
    return this.roundNo > 0 ? this.roundNo : null;
  }
}
