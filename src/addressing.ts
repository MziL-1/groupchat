import type { GroupMessage } from "./history.js";
import type { GroupConfig } from "./types.js";

/** Fenced code block (``` … ```); an unclosed fence runs to the end of the text. */
const CODE_BLOCK = /```[\s\S]*?(?:```|$)/g;

/** Characters that may continue a member name after an `@` mention. */
const NAME_CHAR = /[A-Za-z0-9_-]/;

const ALL = "all";

const RULES: readonly string[] = [
  "1. 你在多人 agent 群聊中，只有被点名（@你的名字）时才回应。",
  "2. 回应开头写清你要 @谁；没人点名你就不必回复。",
  "3. 需要改文件时小步提交，用 git 解决与他人的冲突。",
];

function isBoundary(text: string, index: number): boolean {
  if (index >= text.length) return true;
  return !NAME_CHAR.test(text[index]!);
}

/**
 * Parse `@name` mentions out of a message.
 *
 * Fenced code blocks are stripped first, `@all` expands to the full roster,
 * and roster names are matched exactly — tried longest-name-first so a name
 * can never be swallowed by one of its prefixes (e.g. `@opencode` never
 * matches the member `opencode-b`).
 *
 * Returns mentions in text order, deduplicated. The sender is not known here:
 * callers that broadcast (`@all`) must drop their own name from the result.
 */
export function parseMentions(text: string, roster: string[]): string[] {
  const visible = text.replace(CODE_BLOCK, "\n");
  const byLengthDesc = [...roster].sort((a, b) => b.length - a.length);
  const seen = new Set<string>();
  const mentions: string[] = [];

  const add = (name: string): void => {
    if (!seen.has(name)) {
      seen.add(name);
      mentions.push(name);
    }
  };

  for (let i = 0; i < visible.length; i++) {
    if (visible[i] !== "@") continue;

    if (visible.startsWith(`@${ALL}`, i) && isBoundary(visible, i + 1 + ALL.length)) {
      for (const name of roster) add(name);
      continue;
    }

    for (const name of byLengthDesc) {
      if (
        visible.startsWith(`@${name}`, i) &&
        isBoundary(visible, i + 1 + name.length)
      ) {
        add(name);
        break;
      }
    }
  }

  return mentions;
}

/**
 * Build the wrapped message delivered to one member: a `[GroupChat]` context
 * header with sender/recipient, the fixed three-line rules, and the most
 * recent `min(cfg.contextHistoryCount, history.length)` messages as
 * `name: text` lines.
 */
export function buildEnvelope(
  to: string,
  from: string,
  history: GroupMessage[],
  cfg: GroupConfig,
): string {
  const count = Math.max(0, Math.min(cfg.contextHistoryCount, history.length));
  const recent = history.slice(history.length - count);

  const lines = [
    `[GroupChat] from=${from} to=${to}`,
    "",
    "规则:",
    ...RULES,
    "",
    "最近消息:",
    ...recent.map((m) => `${m.from}: ${m.text}`),
  ];
  return lines.join("\n");
}
