import { useState } from "react";
import type { QuestionBlock } from "./question.js";

/**
 * Clickable question panel shown above the composer while a member's
 * `question` tool call waits for a human answer.
 *
 * Every question supports the preset options AND a custom text answer
 * (like OpenCode's "Other" option). Single question: clicking an option
 * answers immediately; typing a custom answer submits via the button /
 * Enter. Multiple questions: answer each block (option or custom), then
 * submit — `1;2;1` or `自定义;2;自定义` goes to the adapter's
 * `formReplyBody`, which maps digits to option values and passes custom
 * text through as-is.
 */
export function QuestionPanel({
  member,
  blocks,
  onAnswer,
}: {
  member: string;
  blocks: QuestionBlock[];
  onAnswer: (answer: string) => void;
}) {
  const [picked, setPicked] = useState<Array<number | null>>(() =>
    blocks.map(() => null),
  );
  const [custom, setCustom] = useState<string[]>(() => blocks.map(() => ""));
  const single = blocks.length === 1;
  const answered = blocks.map(
    (_, i) => picked[i] !== null || custom[i]!.trim() !== "",
  );
  const complete = answered.every(Boolean);

  const choose = (blockIndex: number, optionIndex: number): void => {
    if (single) {
      onAnswer(String(optionIndex));
      return;
    }
    setPicked((prev) => {
      const next = [...prev];
      next[blockIndex] = optionIndex;
      return next;
    });
    setCustom((prev) => {
      const next = [...prev];
      next[blockIndex] = "";
      return next;
    });
  };

  const writeCustom = (blockIndex: number, value: string): void => {
    setCustom((prev) => {
      const next = [...prev];
      next[blockIndex] = value;
      return next;
    });
    if (value.trim() !== "") {
      setPicked((prev) => {
        const next = [...prev];
        next[blockIndex] = null;
        return next;
      });
    }
  };

  const answerFor = (blockIndex: number): string => {
    const text = custom[blockIndex]!.trim();
    return text !== "" ? text : String(picked[blockIndex]);
  };

  const submitSingleCustom = (): void => {
    const text = custom[0]!.trim();
    if (text === "") return;
    onAnswer(text);
  };

  const submitAll = (): void => {
    if (!complete) return;
    onAnswer(blocks.map((_, i) => answerFor(i)).join(";"));
  };

  return (
    <div className="qpanel" role="group" aria-label={`回答 ${member} 的提问`}>
      <div className="qpanel__title">❓ {member} 的提问 — 点击选项或填写自定义答案</div>
      {blocks.map((block, bi) => (
        <div className="qpanel__block" key={bi}>
          {block.header !== undefined && (
            <div className="qpanel__header">【{block.header}】</div>
          )}
          {block.question !== "" && (
            <div className="qpanel__question">{block.question}</div>
          )}
          <div className="qpanel__options">
            {block.options.map((opt) => (
              <button
                type="button"
                key={opt.index}
                className={
                  picked[bi] === opt.index
                    ? "qpanel__option qpanel__option--on"
                    : "qpanel__option"
                }
                aria-pressed={picked[bi] === opt.index}
                onClick={() => choose(bi, opt.index)}
              >
                <span className="qpanel__num">{opt.index}.</span>
                <span className="qpanel__label">{opt.label}</span>
                {opt.description !== undefined && (
                  <span className="qpanel__desc">{opt.description}</span>
                )}
              </button>
            ))}
            <div className="qpanel__custom">
              <input
                type="text"
                className="qpanel__custom-input"
                value={custom[bi]}
                placeholder="其他：输入自定义答案…"
                aria-label="自定义答案"
                onChange={(event) => writeCustom(bi, event.target.value)}
                onKeyDown={(event) => {
                  if (event.key !== "Enter") return;
                  event.preventDefault();
                  if (single) submitSingleCustom();
                }}
              />
              {single && (
                <button
                  type="button"
                  className="qpanel__custom-send"
                  disabled={custom[0]!.trim() === ""}
                  onClick={submitSingleCustom}
                >
                  发送
                </button>
              )}
            </div>
          </div>
        </div>
      ))}
      {!single && (
        <div className="qpanel__foot">
          <button
            type="button"
            className="qpanel__submit"
            disabled={!complete}
            onClick={submitAll}
          >
            {complete
              ? "发送答案"
              : `还有 ${answered.filter((ok) => !ok).length} 题未答`}
          </button>
        </div>
      )}
    </div>
  );
}
