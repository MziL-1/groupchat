import { randomUUID } from "node:crypto";
import { buildEnvelope, parseMentions } from "./addressing.js";
import type { GroupAdapter } from "./adapters/adapter.js";
import type { GroupMessage, History } from "./history.js";
import type { RoundBudget } from "./rounds.js";
import type { GroupConfig, Member } from "./types.js";

/** Exact notice pushed when the round budget refuses a delivery. */
const EXHAUSTED_NOTICE = "⏸ 轮次用完，等你发言";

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
 * `notice` is an append-only array of `{level, text}` entries the panel
 * drains — the hub never clears it.
 */
export class Hub {
  readonly budget: RoundBudget;
  notice: Array<{ level: "info" | "warn"; text: string }> = [];

  private readonly adapters: Record<string, GroupAdapter>;
  private readonly history: History;
  private readonly factory?: (member: Member) => GroupAdapter | null;
  private cfg_: GroupConfig;
  /** Round number opened by humanSay calls; 0 before any human speech. */
  private roundNo = 0;

  constructor(
    cfg: GroupConfig,
    adapters: Record<string, GroupAdapter>,
    history: History,
    budget: RoundBudget,
    factory?: (member: Member) => GroupAdapter | null,
  ) {
    this.cfg_ = cfg;
    this.adapters = adapters;
    this.history = history;
    this.budget = budget;
    this.factory = factory;

    for (const member of cfg.members) {
      const adapter = adapters[member.name];
      if (adapter) {
        this.attach(member.name, adapter);
      } else {
        this.warnMissing(member);
      }
    }
  }

  /** Current config; swapped in place by `reload`. */
  get cfg(): GroupConfig {
    return this.cfg_;
  }

  /**
   * Human speech: always opens a new round, then routes by @mention —
   * no `@` at all broadcasts to the whole roster (minus the sender).
   * Human deliveries never charge the budget.
   */
  humanSay(text: string): void {
    this.budget.openRound();
    this.roundNo++;
    const from = this.humanName();
    const roster = this.roster();
    const mentions = parseMentions(text, roster);
    const targets = (mentions.length === 0 ? roster : mentions).filter(
      (name) => name !== from,
    );
    this.append(from, targets, text, "human", this.roundNo);
    this.deliver(from, targets, "queue");
  }

  /**
   * Agent speech: always lands on screen; only mentioned members are
   * delivered to, and each addressed reply costs one budget charge.
   * Exhaustion pushes the ⏸ notice and refuses delivery.
   */
  agentReply(memberName: string, text: string): void {
    const targets = parseMentions(text, this.roster()).filter(
      (name) => name !== memberName,
    );
    this.append(memberName, targets, text, "agent", this.currentRound());

    if (targets.length === 0) return;
    if (!this.budget.charge()) {
      this.notice.push({ level: "warn", text: EXHAUSTED_NOTICE });
      return;
    }
    this.deliver(memberName, targets, "queue");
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
   * Swap the config: stop adapters of removed members, start adapters for
   * added members via the `factory` constructor param. A factory that has
   * no adapter (or no factory at all) downgrades the member with a warn
   * notice — never a throw. The `human` type never warns: humans only
   * ever speak, they have no adapter by design.
   */
  reload(cfg: GroupConfig): void {
    const previous = this.cfg_;
    this.cfg_ = cfg;
    const nextNames = new Set(cfg.members.map((m) => m.name));
    const prevNames = new Set(previous.members.map((m) => m.name));

    for (const member of previous.members) {
      if (nextNames.has(member.name)) continue;
      const adapter = this.adapters[member.name];
      if (!adapter) continue;
      delete this.adapters[member.name];
      void adapter.stop().catch((error) => {
        this.warn(
          `${member.name} 适配器停止失败: ${errorMessage(error)}`,
        );
      });
    }

    for (const member of cfg.members) {
      if (prevNames.has(member.name)) continue;
      const adapter = this.factory?.(member) ?? null;
      if (adapter) {
        this.adapters[member.name] = adapter;
        this.attach(member.name, adapter);
      } else {
        this.warnMissing(member);
      }
    }
  }

  /** Wire an adapter into the loop (reply callback + lifecycle start). */
  private attach(name: string, adapter: GroupAdapter): void {
    adapter.onReply((memberName, text) => {
      this.agentReply(memberName, text);
    });
    // 人类直接在成员窗口打字 → 按设计计入群：等同面板里的 you 发言
    // （开一轮、按 @寻址广播；信封侧靠 metadata.groupchat 区分注入）。
    adapter.onHuman?.((text) => this.humanSay(text));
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

  /** Build one envelope per target and hand it to that member's adapter. */
  private deliver(
    from: string,
    targets: string[],
    mode: "queue" | "steer",
  ): void {
    for (const name of targets) {
      const member = this.cfg_.members.find((m) => m.name === name);
      if (!member) continue; // parseMentions only yields roster names
      const adapter = this.adapters[name];
      if (!adapter) {
        if (member.type !== "human") {
          this.warn(`${name} 无适配器，消息未投递`);
        }
        continue;
      }
      const envelope = buildEnvelope(
        name,
        from,
        this.history.all(),
        this.cfg_,
      );
      void adapter.deliver(member, envelope, mode).catch((error) => {
        this.warn(`投递给 ${name} 失败: ${errorMessage(error)}`);
      });
    }
  }

  private append(
    from: string,
    to: string[],
    text: string,
    kind: "human" | "agent",
    round: number | null,
  ): void {
    const message: GroupMessage = {
      id: randomUUID(),
      ts: Date.now(),
      from,
      to,
      text,
      kind,
      round,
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
