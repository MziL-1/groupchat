import { Box, Text } from "ink";
import type { Hub } from "../hub.js";

/** Round-budget strip: `轮次 used/max`. */
export function StatusBar({ hub }: { hub: Hub }) {
  const { used, max } = hub.budget.state();
  return (
    <Box>
      <Text color="magenta">{`轮次 ${used}/${max}`}</Text>
    </Box>
  );
}
