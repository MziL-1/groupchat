import type { Member } from "../types.js";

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
}
