import type { GroupMessage } from "./history.js";
import type { GroupConfig } from"./types.js";

/** Fenced code block (``` … ```); an unclosed fence runs to the end of the text. */
const CODE_BLOCK = /```[\s\S]*?(?:```|$)/g;

/** Characters that may continue a member name after an `@` mention. */
const NAME_CHAR = /[A-Za-z0-9_-]/;

const ALL = "all";

const RULES: readonly string[] = [
  "1. 你在多人 agent 群聊中，只有被点名（@你的名字）时才回应。",
  "2. 回应开头写清你要 @谁；没人点名你就不必回复。",
"3. 需要改文件时小步提交，用 git 解决与他人的冲突。",
  // 互认循环（互相@确认完成态停不下来）的提示层防线：模型不必依赖它，
  // hub 另有程序化的相似度熔断，但先让绝大多数循环根本不会开始。
  "4. 回复前自查：若只是确认对方上一条（收到/已完成/一致）且没有新信息，就不要再回——确认最多一来一回。",
  "5. 开动前先和群里成员沟通好、做好分工：任务重就分工协作，任务轻就交给一个人做。",
];

function isBoundary(text: string, index: number): boolean {
  if (index>= text.length) return true;
  return !NAME_CHAR.test(text[index]!);
}

/**
 * Parse `@name` mentions out of a message.
 *
 * Fenced code blocks are stripped first, `@all` expands to the full roster,
 * and roster names are matched exactly — tried longest-name-first so a name
 * can never be swallowedby one of its prefixes (e.g. `@opencode` never
 * matches the member `opencode-b`).
 *
 * Returns mentions in text order, deduplicated. The sender is not known here:
 * callers that broadcast (`@all`)must drop their own name from the result.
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

  for (let i =0; i < visible.length; i++) {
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
 * How one envelope should be tailored to its recipient.
 *
 * Every field is optional: a caller that passes none gets exactly the
 * original full-window envelope, so the hub can adopt them one line at
 * a time as its own bookkeeping (per-member read cursor, round state)
 * comes online.
 */
export interface EnvelopeOptions {
  /**
   * Index into `history` of the first message this member has NOT been
   * shown — "everything after this is new to you".
   *
   * Replaying the whole conversation on every delivery (D1) buries the
   * one new line under the old ones and re-bills them as tokens. The
   * window stays clamped to `contextHistoryCount` messages counted from
   * the END, so a huge gap (a fresh session, a member that was away)
   * falls back to the familiar tail instead of a runaway slice.
   */
  since?: number;
  /** Round this delivery belongs to (D2: "which round am I in"). */
  round?: number | null;
  /** Members that already replied in that round (D2: "who answered"). */
  replied?: readonly string[];
  /**
   * Pre-rendered room shared memory (`Memory.render()`), already trimmed to
   * the last N notes. Empty/undefined omits the section entirely.
   */
  memory?: string;
  /**
   * Late replies (M1) that must be SEEN but not read as current: they go
   * to their own "⚠ 迟到消息" section instead ofthe recent window, so a
   * correction still reaches the group while nobody mistakes it for this
   * round's answer. The hub filters and trims the list; undefined or an
   * empty array omits the section.
   */
  late?: readonly GroupMessage[];
}

/**
 * Build the wrapped message delivered to one member: a `[GroupChat]`
 * context header with sender/recipient (plus the round and who already
 * answered it, when the caller knows), the fixed rules, and the history
 * window — by default the most recent
 * `min(cfg.contextHistoryCount, history.length)` messages as
 * `name: text` lines, or only the ones after `opts.since` when the
 * caller knows what the recipient has already seen.
 */
export function buildEnvelope(
  to: string,
  from: string,
  history: GroupMessage[],
  cfg: GroupConfig,
  opts: EnvelopeOptions = {},
): string {
  const count = Math.max(0, Math.min(cfg.contextHistoryCount, history.length));
  const windowStart = history.length - count;
  const start =
    opts.since === undefined
      ? windowStart
      : Math.max(windowStart, Math.min(opts.since, history.length));
  // Late replies stay in history for the human UI but never re-enter an
  // agent's fresh context: they answer a round the group already left.
  // Retracted messages are excluded too — nobody should answer them.
  const recent = history.slice(start).filter((m) => !m.late && !m.retracted);

  const header =
    opts.round === undefined || opts.round === null
      ? `[GroupChat] from=${from} to=${to}`
      : `[GroupChat] from=${from} to=${to} round=R${opts.round}`;
  const replied =
    opts.replied === undefined || opts.replied.length === 0
      ? null
      : `本轮已回: ${opts.replied.join("、")}`;
  const echo =
    opts.round === undefined || opts.round === null
      ? null
      : `回复开头请带 [R${opts.round}]（回显本轮轮次，便于识别迟到）`;
  const memory =
    opts.memory !== undefined && opts.memory.trim() !== "" ? opts.memory : null;
  const late = opts.late ?? [];

  const lines = [
    header,
    ...(replied === null ? [] : [replied]),
    // Without this line a freshly attached window doesn't know it is `to`
    // and answers "nobody @'d me" — it fired on /add'ed sessions in E2E.
    `你是群成员 ${to}。`,
    ...(echo === null ? [] : [echo]),
    "",
    "规则:",
    ...RULES,
    "",
    ...(memory === null
      ? []
      : ["房间共享记忆（/memory add 文本 可沉淀）：", memory, ""]),
    recent.length === 0 ? "最近消息:（自上次投递后无新增）" : "最近消息:",
    ...recent.map((m) => `${m.from}: ${m.text}`),
    ...(late.length === 0
      ? []
      : [
          "",
          "⚠ 迟到消息（可能已过时，仅供更正参考）:",
          ...late.map(
            (m) => `${m.from}（第 ${m.round ?? "?"} 轮）: ${m.text}`,
          ),
        ]),
  ];
return lines.join("\n");
}
