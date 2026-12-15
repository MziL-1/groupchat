import { Box, Text } from "ink";
import { addressesHuman, roundLabel } from "../render/message.js";

/** One line of the message flow: a group message or a system line. */
export interface PanelRow {
  kind: "human" | "agent" | "system";
  from?: string;
  text: string;
  /** Round this message belongs to — absent for local system lines. */
  round?: number | null;
  /** True when this reply answers a round the group already left (M1). */
  late?: boolean;
}

/** human=青, agent=绿, system=黄. */
const COLORS = {
  human: "cyan",
  agent: "green",
  system: "yellow",
} as const;

/**
 * Message flow. Rows addressing the human member (`@you …`) render with a
 * bold segment wrapping the whole line — a reminder that an agent is
 * talking to you — while keeping the existing kind palette untouched.
 *
 * Every row also prints its round (`w[R3]: …`), so a reply that belongs
 * to an earlier round can be spotted next to thecurrent one instead of
 * reading as if it were answering today's topic.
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
        const label = roundLabel(row.round);
        // Trailing badge — `oc: text [R3]`: the round reads like a
        // timestamp andkeeps the sender line's `name: text` shape.
        const badge = `${label === null ? "" : ` [${label}]`}${row.late ? " [迟到]" : ""}`;
        const line =
          row.from === undefined
            ? `${row.text}${badge}`
            : `${row.from}: ${row.text}${badge}`;
        const highlight = addressesHuman(row.text, human);
        return (
          <Text key={index} color={COLORS[row.kind]}>
            {highlight ?<Text bold>{line}</Text> : line}
          </Text>
        );
      })}
    </Box>
  );
}
