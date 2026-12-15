import { useEffect, useState } from "react";
import { Box, Text, useInput, useStdin } from "ink";

/** Blink period of the blockcursor, in ms — the usual terminal cadence. */
const CURSOR_BLINK_MS = 530;

/**
 * Single-line prompt `> `. ink 8 ships no TextInput, so the value is kept
 * here and updated via `useInput`: printable input appends, backspace
 * deletes, and a newline (Enter, or a `\r`/`\n` embedded in a piped chunk)
 * submits every complete line and keeps the trailingpartial text.
 *
 * The cursor is an inverse-video block glued to the end of the value. The
 * editor is append-only (no arrow keys), so "end oftext" is always the
 * true caret position — there is nothing else to render. It blinks only
 * while raw mode is live: a piped stdin never types, so a steady block
 * there would just be noise in captured frames.
 */
export function PanelInput({
  onSubmit,
}: {
  onSubmit: (line: string) => void;
}) {
const [value, setValue] = useState("");
  const [cursorOn, setCursorOn] = useState(true);
  // Without raw mode (piped stdin) ink's setRawMode would throw — App feeds
  // those lines straight to thesubmit handler itself instead.
  const { isRawModeSupported } = useStdin();

  useEffect(() => {
    if (!isRawModeSupported) return;
    const timer = setInterval(
      () => setCursorOn((on) => !on),
      CURSOR_BLINK_MS,
    );
    return () => clearInterval(timer);
  }, [isRawModeSupported]);

  useInput(
    (input, key) => {
      const chunk = key.return ? "\r" : input;

      if (chunk.includes("\r") || chunk.includes("\n")) {
        const lines = chunk.split(/\r\n|\r|\n/);
        const trailing = lines.pop() ?? "";
        let current = value;
        for (const line of lines) {
          onSubmit(current + line);
          current ="";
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
      <Text>
        {value}
        <Text inverse={cursorOn}> </Text>
      </Text>
</Box>
  );
}
