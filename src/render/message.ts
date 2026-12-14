/**
 * UI-free helpers shared by the ink panel and the browser message flow.
 *
 * They live here rather than inside either UI because bothrender the
 * SAME group history: `addressesHuman` was literally copy-pasted into
 * the two message lists, so any rule about how a message reads belongs
 * to one place — changeit once, both UIs follow.
 */

/**
 * Does this text address the human member? Spec
 * (`docs/specs/2026-11-09-groupchat-design.md:23`): "agent 写 `@you` →
 * 面板高亮提醒". Matches `@<name>` at a word boundary only, so `@yours`
 * or `@you2` never light up. The human's name comes from the roster
 * (resolved by the caller), never hardcoded here.
 */
export function addressesHuman(text: string, human: string): boolean {
  const token = "@" + human;
  let index = text.indexOf(token);
  while (index !== -1) {
    const after = text[index + token.length];
    if (after === undefined || !/[A-Za-z0-9_]/.test(after)) return true;
    index = text.indexOf(token, index + 1);
  }
  return false;
}

/**
 * `R3` — the round a message belongs to, or `null` when it has none
 * (system lines, or anything written before the first round opened).
 *
 * Showing it is what lets a reader tell a reply that belongs to the
 * current round from one that arrived after the group had already moved
 * on: the number is the message's "which topic am I answering" marker,
 * and it is the surface the late-reply rule (M1) will hang its
 * 迟到/过期 badge on.
 */
export function roundLabel(round: number | null | undefined): string | null {
  return typeof round === "number" && round > 0 ? `R${round}` : null;
}
