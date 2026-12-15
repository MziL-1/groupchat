import { Box, Text } from "ink";
import type { Hub } from "../hub.js";

/**
 * Identity strip: the visible groupchat plus its round budget.
 *
 * The room name comes first because with more than one chat the budget
 * alone(`轮次 0/5`) is identical everywhere — you need to know *which*
 * room's budget you are looking at.
 */
export function StatusBar({ hub, room }: { hub: Hub; room?: string }) {
  const { used, max } = hub.budget.state();
  const budget = `轮次 ${used}/${max}`;
  return (
    <Box>
<Text color="magenta">{room ? `${room} · ${budget}` : budget}</Text>
    </Box>
  );
}
