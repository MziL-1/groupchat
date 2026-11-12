import { Box, Text } from "ink";

/** One line of the message flow: a group message or a system line. */
export interface PanelRow {
  kind: "human" | "agent" | "system";
  from?: string;
  text: string;
}

/** human=青, agent=绿, system=黄. */
const COLORS = {
  human: "cyan",
  agent: "green",
  system: "yellow",
} as const;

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
 * Message flow. Rows addressing the human member (`@you …`) render with a
 * bold segment wrapping the whole line — a reminder that an agent is
 * talking to you — while keeping the existing kind palette untouched.
 */
export function MessageList({
  rows,
  human = "you",
}: {
  rows: PanelRow[];
  human?: string;
}) {
  return (
    <Box flexDirection="column">
      {rows.map((row, index) => {
        const line =
          row.from === undefined ? row.text : `${row.from}: ${row.text}`;
        const highlight = addressesHuman(row.text, human);
        return (
          <Text key={index} color={COLORS[row.kind]}>
            {highlight ? <Text bold>{line}</Text> : line}
          </Text>
        );
      })}
    </Box>
  );
}
