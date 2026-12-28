import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { Markdown } from "./markdown.js";

/** Characters per second while a newly arrived agent reply types itself out. */
export const TYPEWRITER_CPS = 220;
/** Hard ceiling so a long Markdown report never drags on for minutes. */
export const TYPEWRITER_MAX_MS = 2600;

/** Total reveal time for `text`, capped at `TYPEWRITER_MAX_MS`. */
export function typewriterDuration(text: string): number {
  if (text.length === 0) return 0;
  return Math.min(TYPEWRITER_MAX_MS, (text.length / TYPEWRITER_CPS) * 1000);
}

/** Leading slice of `text` visible after `elapsedMs` of typing. */
export function typewriterSlice(text: string, elapsedMs: number): string {
  const duration = typewriterDuration(text);
  if (elapsedMs >= duration) return text;
  const fraction = duration === 0 ? 1 : Math.max(0, elapsedMs) / duration;
  return text.slice(0, Math.ceil(text.length * fraction));
}

/**
 * Progressive reveal for a newly arrived agent message.
 *
 * The engine buffers OpenCode `session.text.delta` and appends one complete
 * `GroupMessage` to history on step end, so there is no partial row to render.
 * This component animates that complete text on arrival (history loaded on
 * room open is shown instantly, `animate` unset), with a blinking caret while
 * it runs. `onTick` lets the chat keep following the bottom as height grows.
 */
export function TypewriterText({
  text,
  animate,
  onTick,
}: {
  text: string;
  animate?: boolean;
  onTick?: () => void;
}): ReactNode {
  const [visible, setVisible] = useState(() => (animate ? "" : text));
  const [typing, setTyping] = useState(false);
  const tickRef = useRef(onTick);
  tickRef.current = onTick;

  useEffect(() => {
    if (!animate || text.length === 0) {
      setVisible(text);
      setTyping(false);
      return;
    }
    let raf = 0;
    const start = performance.now();
    setVisible("");
    setTyping(true);
    const step = (now: number): void => {
      const next = typewriterSlice(text, now - start);
      setVisible(next);
      tickRef.current?.();
      if (next.length < text.length) {
        raf = requestAnimationFrame(step);
      } else {
        setTyping(false);
      }
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [text, animate]);

  return (
    <>
      <Markdown text={visible} />
      {typing && (
        <span className="msg__caret" aria-hidden>
          ▍
        </span>
      )}
    </>
  );
}
