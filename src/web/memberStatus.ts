/**
 * Shared shape and priority rules for the Web member status line
 * (right-hand member card, one main status per agent).
 *
 * The backend aggregator and the frontend renderer both use this module so
 * priority and wording cannot drift: `pickPrimaryStatus` resolves overlaps,
 * `formatMemberStatus` renders the single line.
 */

export type MemberStatusKind =
  | "stuck"
  | "awaiting_answer"
  | "awaiting_reply"
  | "running"
  | "idle";

/** Priority order from the agreed spec, highest first. */
export const STATUS_PRIORITY: readonly MemberStatusKind[] = [
  "stuck",
  "awaiting_answer",
  "awaiting_reply",
  "running",
  "idle",
];

export interface MemberStatus {
  kind: MemberStatusKind;
  /** Trailing detail, e.g. "45s 无进展" / "2m 前" / "已 1 轮" / "12s 前活动". */
  detail: string;
}

const LABELS: Record<MemberStatusKind, string> = {
  stuck: "🔴 卡住",
  awaiting_answer: "🟡 等你回答",
  awaiting_reply: "🟠 等回复",
  running: "🟢 执行中",
  idle: "⚪ 空闲",
};

/** One status line — `🔴 卡住 · 45s 无进展`. */
export function formatMemberStatus(status: MemberStatus): string {
  return status.detail === ""
    ? LABELS[status.kind]
    : `${LABELS[status.kind]} · ${status.detail}`;
}

/** Highest-priority status among overlapping signals; null when empty. */
export function pickPrimaryStatus(
  statuses: readonly MemberStatus[],
): MemberStatus | null {
  if (statuses.length === 0) return null;
  const rank = new Map(STATUS_PRIORITY.map((kind, i) => [kind, i]));
  return statuses.reduce((best, cur) =>
    (rank.get(cur.kind) ?? Infinity) < (rank.get(best.kind) ?? Infinity)
      ? cur
      : best,
  );
}
