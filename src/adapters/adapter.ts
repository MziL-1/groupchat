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
  onHuman?(cb: (memberName: string, text: string) => void): void;
  /**
   * 运行时切换该成员下一条投递所用模型（可选能力：缺它的适配器
   * 由 hub 判为“不支持运行时切模型”，不改既有三方法签名）。
   * 只改适配器内部状态、不立即生效——实际钉模动作发生在下一条投递；
   * `model` 为 `null` 表示回到配置/工具默认模型。
   */
  setModel?(member: Member, model: ModelRef | null): void;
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
