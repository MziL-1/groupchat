import type { Member } from "../types.js";

/**
 * Unified attachment surface every member adapter implements:
 * start/stop manage the session, `deliver` injects one envelope, and
 * `onReply` registers the hub's callback for that member's answers.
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
}
