import type { Member, ModelRef } from "../types.js";
import type { GroupMessage } from "../history.js";

/**
 * Unified attachment surface every member adapter implements:
 * start/stop manage the session, `deliver` injects one envelope, and
 * `onReply` registers the hub's callback for that member's answers.
 * `onHuman` (optional) surfaces a human typed directly into a member's
 * own window and names WHICH window — the hub needs it to tell a
 * one-to-one conversation there from group speech (see `Hub.humanSay`).
 * Adapters that cannot observe that (CLI spawners) simply never
 * implement it.
 */
/** 一个成员当前的会话执行状态（供右栏状态行渲染）。 */
export interface MemberStatus {
  /** 是否有正在进行的执行。 */
  executing: boolean;
  /** 最近一次会话活动时间戳（epoch ms）；从未活动为 null。 */
  lastActiveAt: number | null;
  /** 执行在途且超过无进展阈值（可能卡住）。 */
  stuck: boolean;
  /** 有等待人类回答的 question 表单。 */
  awaitingAnswer: boolean;
}

export interface GroupAdapter {
  start(): Promise<void>;
  stop(): Promise<void>;
  deliver(
    member: Member,
    envelope: string,
    mode: "queue" | "steer",
    /** Round the envelope belongs to; adapters may echo it on the reply. */
    round?: number | null,
    images?: GroupMessage["images"],
  ): Promise<void>;
  onReply(cb: (memberName: string, text: string) => void): void;
  /**
   * Human speech observed in a member's own window. Returning the round
   * number opened by the hub lets the adapter tag that inbox item so the
   * member's reply echoes the exact `[Rn]`.
   */
  onHuman?(cb: (memberName: string, text: string) => number | void): void;
  /**
   * The member's OpenCode session reverted a message (`/undo`). The hub
   * retracts the matching human message in the group history.
   */
  onRevert?(cb: (memberName: string) => void): void;
  /**
   * 该成员的 `question` 表单已结束（在它自己的窗口里被回答/关闭，或回投
   * 时确认已无待答表单）。hub 用它清掉"待回答"状态——否则人类在成员窗口
   * 里答完后，Web 会一直停在回答模式、后续发言被当成答案投递失败。
   */
  onQuestionResolved?(cb: (memberName: string) => void): void;
  /**
   * 运行时切换该成员下一条投递所用模型（可选能力：缺它的适配器
   * 由 hub 判为“不支持运行时切模型”，不改既有三方法签名）。
   * 只改适配器内部状态、不立即生效——实际钉模动作发生在下一条投递；
   * `model` 为 `null` 表示回到配置/工具默认模型。
   */
  setModel?(member: Member, model: ModelRef | null): void;
  /** 当前会话执行状态（可选能力：不支持的适配器视为无活动）。 */
  status?(member: Member): MemberStatus | null;
  /**
   * 把群里的回答回投给该成员正在等待的 `question` 工具提问。
   * 返回 false 表示当前没有待答提问；不支持的适配器（dsh/codex）不实现。
   */
  answerQuestion?(member: Member, answer: string): Promise<boolean>;
  /**
   * Abort the member's in-flight execution (long tool / runaway run).
   * Returns true when the service accepted the call; unsupported adapters
   * (dsh/codex) leave it undefined.
   */
  interrupt?(member: Member): Promise<boolean>;
}
