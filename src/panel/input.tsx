import { useState } from "react";
import { Box, Text, useInput, useStdin } from "ink";

/**
 * Single-line prompt `> `. ink 8 ships no TextInput, so the value is kept
 * here and updated via `useInput`: printable input appends, backspace
 * deletes, and a newline (Enter, or a `\r`/`\n` embedded in a piped chunk)
 * submits every complete line and keeps the trailing partial text.
 */
export function PanelInput({
  onSubmit,
}: {
  onSubmit: (line: string) => void;
}) {
  const [value, setValue] = useState("");
  // Without raw mode (piped stdin) ink's setRawMode would throw — App feeds
  // those lines straight to the submit handler itself instead.
  const { isRawModeSupported } = useStdin();

  useInput(
    (input, key) => {
      const chunk = key.return ? "\r" : input;

      if (chunk.includes("\r") || chunk.includes("\n")) {
        const lines = chunk.split(/\r\n|\r|\n/);
        const trailing = lines.pop() ?? "";
        let current = value;
        for (const line of lines) {
          onSubmit(current + line);
          current = "";
        }
        setValue(current + trailing);
        return;
      }

      if (key.backspace) {
        setValue((prev) => prev.slice(0, -1));
        return;
      }

      if (chunk === "" || key.ctrl || key.meta) return;
      setValue((prev) => prev + chunk);
    },
    { isActive: isRawModeSupported },
  );

  return (
    <Box>
      <Text color="cyan">{"> "}</Text>
      <Text>{value}</Text>
    </Box>
  );
}
