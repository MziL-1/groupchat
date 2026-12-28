import { initial, memberColor } from "./palette.js";
import { TypewriterText } from "./typewriter.js";
import { addressesHuman, roundLabel } from "../render/message.js";

/** One line of the message flow — a group message or a system line. */
export interface Row {
  id?: string;
  kind: "human"| "agent" | "system";
  from?: string;
  text: string;
  /** Epoch ms from the history record; absent for local system lines. */
  ts?: number;
  /** Round this message belongs to; absent for local system lines. */
  round?: number | null;
  /** True when this reply answers a round the group already left (M1). */
  late?: boolean;
  /** Retracted by the human — shown as a placeholder, excluded from envelopes. */
  retracted?: boolean;
  /** True for agent rows delivered live by SSE — reveal with a typewriter. */
  animate?: boolean;
  images?: Array<{ name: string; mimeType: string; data: string }>;
}

/** `14:32` — the clock part of a timestamp, locale-independent. */
export function formatTime(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/**
 * Does this row start a new visual group?
 *
 * Consecutive messages from the same author collapse — only the first
 * shows avatar, name and time — the way Slack and Discord thread a
 * reply burst. A new author, a kind change, or a gap over five minutes
 * opens a new group.
 */
export function startsGroup(row: Row, prev: Row | undefined): boolean {
  if (prev === undefined) return true;
  if (row.kind === "system" || prev.kind === "system") return true;
  if (row.from !== prev.from || row.kind !== prev.kind) return true;
  if (row.ts === undefined || prev.ts === undefined) return false;
  return row.ts - prev.ts > 5 * 60_000;
}

function systemRow(row: Row, index: number): React.ReactNode {
  return (
    <div key={row.id ?? `local-${index}`} className="msg msg--system">
      {row.text}
</div>
  );
}

/**
 * The message flow.
 *
 * Two shapes, one rule: your messages are indigo bubbles on the right
 * (WeChat), agent messages are flat full-width blocks on the left with
 * an avatar, a rainbow name and a timestamp (Slack) — flat because
 * agent replies are long Markdown documents that a bubble would
 * strangle. System lines sit centred between them.
 *
 * Each row carries its round (`R3`), printed next to the author/time:
 * it is how a reply that belongs to an earlier round reads as late
 * instead of as an answer to whatever the group is discussing now.
 */
export function MessageList({
  rows,
  human,
  onRetract,
  onTypingTick,
}: {
  rows: Row[];
  human: string;
  onRetract?: (id: string) => void;
  onTypingTick?: () => void;
}) {
    if (rows.length === 0) {
    return <p className="messages__empty">还没有消息，说点什么吧</p>;
  }

  return (
    <>
      {rows.map((row, index) => {
                if (row.kind === "system") return systemRow(row, index);

        const prev = index > 0 ? rows[index - 1] : undefined;
        const grouped = !startsGroup(row, prev);
        const color = memberColor(row.from ?? "?");
        const at =
          row.from !== undefined && addressesHuman(row.text, human);
        const time = row.ts !== undefined ? formatTime(row.ts) : null;
        const round = roundLabel(row.round);
        const key = row.id ?? `local-${index}`;

                if (row.kind === "human") {
          return (
            <div
              key={key}
              className={`msg msg--human${grouped ? " msg--grouped" : ""}`}
            >
              <div className="msg__bubble">
                                {round !== null && (
                  <span className="msg__round msg__round--bubble">{round}</span>
                )}
                {row.retracted ? (
                  <span className="msg__retracted">已撤回</span>
                ) : (
                  <>
                    {row.text}
                    {row.images?.map((image, index) => <img key={`${image.name}-${index}`} className="msg__image" src={image.data} alt={image.name} />)}
                    {row.id !== undefined && onRetract !== undefined && (
                      <button
                        type="button"
                        className="msg__retract"
                        title="撤回这条消息"
                        onClick={() => onRetract(row.id!)}
                      >
                        撤回
                      </button>
                    )}
                  </>
                )}
                {time !== null && (
                  <span className="msg__time msg__time--bubble">{time}</span>
                )}
              </div>
            </div>
          );
        }

        return (
          <div
            key={key}
            className={`msg msg--agent${grouped ?" msg--grouped" : ""}${
              at ? " msg--at" : ""
            }`}
          >
            <div
              className="msg__avatar"
              style={{ background: color.bg, color: color.fg }}
              aria-hidden
            >
              {grouped ? "" : initial(row.from ?? "?")}
            </div>
            <div className="msg__main">
              {!grouped && (
                <div className="msg__head">
                  <span className="msg__from" style={{ color: color.fg }}>
                    {row.from}
                  </span>
                  {round !== null && (
                    <span className="msg__round">{round}</span>
                  )}
                  {row.late && (
                    <span className="msg__late">迟到</span>
                  )}
                  {time !== null && (
                    <time
                      className="msg__time"
                      dateTime={new Date(row.ts!).toISOString()}
                    >
                      {time}
                    </time>
                  )}
                </div>
              )}
              <div className="msg__body">
                {row.retracted ? (
                  <span className="msg__retracted">已撤回</span>
                ) : (
                  <>
                    <TypewriterText
                      text={row.text}
                      animate={row.animate}
                      onTick={onTypingTick}
                    />
                    {row.images?.map((image, index) => <img key={`${image.name}-${index}`} className="msg__image" src={image.data} alt={image.name} />)}
                  </>
                )}
              </div>
            </div>
          </div>
        );
      })}
    </>
  );
}
