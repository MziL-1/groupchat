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

export function MessageList({ rows }: { rows: PanelRow[] }) {
  return (
    <Box flexDirection="column">
      {rows.map((row, index) => (
        <Text key={index} color={COLORS[row.kind]}>
          {row.from === undefined ? row.text : `${row.from}: ${row.text}`}
        </Text>
      ))}
    </Box>
  );
}
