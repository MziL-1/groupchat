import type { Member, ModelRef } from "../types.js";

/**
 * Unified attachment surface every member adapter implements:
 * start/stop manage the session, `deliver` injects one envelope, and
 * `onReply` registers the hub's callback for that member's answers.
 * `onHuman` (optional) surfaces a human typed directly into a member's
 * own window — adapters that cannot observe that (CLI spawners) simply
 * never implement it.
 */
export interface GroupAdapter {
  start(): Promise<void>;
  stop(): Promise<void>;
  deliver(
    member: Member,
    envelope: string,
    mode: "queue" | "steer",
  ): Promise<void>;
  onReply(cb: (memberName: string, text: string) => void): void;
  onHuman?(cb: (text: string) => void): void;
  /**
   * 运行时切换该成员下一条投递所用模型（可选能力：缺它的适配器
   * 由 hub 判为“不支持运行时切模型”，不改既有三方法签名）。
   * 只改适配器内部状态、不立即生效——实际钉模动作发生在下一条投递；
   * `model` 为 `null` 表示回到配置/工具默认模型。
   */
  setModel?(member: Member, model: ModelRef | null): void;
}
